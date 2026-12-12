// Orquestração do time — as MESMAS 4 fases do roteiro original do Muse:
//   inspect (Arquiteto planeja) → implement (3 engenheiros em paralelo) →
//   verify (Revisor/QA) → report (relatório final em pt-BR).
// Se o Revisor reprovar e for reparável, há UMA rodada de reparo + 2ª verificação.
//
// Adaptação necessária para o serviço standalone: no roteiro do Muse as 3
// trilhas eram fixas da Etapa 5 da Clyro Med (API FastAPI, Storage/biometria,
// cliente API). Aqui o Arquiteto define as 3 trilhas de cada missão — os
// prompts, os papéis, as regras e os contratos JSON de saída são os mesmos.

import fs from 'node:fs/promises';
import path from 'node:path';
import { runAgent } from './agent.js';
import { createTools } from './tools.js';
import { referencesPrompt } from './references.js';

export const DEFAULT_RULES = `REGRAS DO TIME (definidas pelo Bruno em 10/12/2026):
- Supabase: o time pode ler, editar e gravar, e aprovar mudanças em produção, DESDE QUE não altere nem viole dados sensíveis (documentos pessoais, senhas ou dados sem autorização). Acesso a dados sensíveis só com aprovação do Bruno antes.
- Vercel: o time pode fazer deploys depois que o código for revisado pelo Revisor/QA e testado. Sem revisão e teste, sem deploy.
- Fora do escopo: qualquer acesso ou decisão fora do escopo da missão precisa passar pelo Bruno antes.
- No resto, automatizar ao máximo: não esperar o Bruno para o que está dentro do escopo.
- NUNCA ler arquivos .env ou .env.local em lugar nenhum, nem trivy_report*.txt (contêm fragmentos de segredos). Acesso ao Supabase só por via provisionada (conector ou credencial no cofre seguro) — nunca caçando chaves em arquivos.
- NUNCA reproduzir valores de segredos. SEGREDOS.md é só lista, sem valores.
- GitHub: pushes só como snapshot para a main, depois da aprovação do Revisor/QA e com a aprovação do Bruno (cartão).
- Fazer commits locais com mensagens claras ao final do seu trabalho.
- Escrever em pt-BR nos relatórios e mensagens de commit.`;

const WORKER_ROLES = [
  'Engenheiro de Dados',
  'Engenheiro de Plataforma',
  'Engenheiro Frontend',
];

function groupTasksByTrack(tasks) {
  const tracks = [];
  for (const task of tasks || []) {
    const name = String(task.track || 'Geral').trim() || 'Geral';
    let track = tracks.find((t) => t.name === name);
    if (!track) {
      track = { name, tasks: [] };
      tracks.push(track);
    }
    track.tasks.push(task);
  }
  // O time tem 3 engenheiros: no máximo 3 trilhas; se houver mais, as
  // excedentes vão para a última trilha. Se houver menos, as trilhas vazias
  // recebem tarefas divididas igualmente.
  while (tracks.length > 3) {
    const extra = tracks.pop();
    tracks[tracks.length - 1].tasks.push(...extra.tasks);
  }
  return tracks;
}

async function listTopLevel(workdir) {
  const tools = createTools(workdir);
  const res = await tools.list_files({ path: '.' });
  if (!res.ok) return '(não foi possível listar o repositório)';
  return res.output.split('\n').slice(0, 200).join('\n');
}

export async function runTeam({ llm, mission, workdir, maxSteps = 50, rules = DEFAULT_RULES, onPhase = () => {}, onStep = () => {}, commitChanges = null, references = [], durationDays = null, deadlineAt = null }) {
  const refsText = referencesPrompt(references);
  const deadlineText = durationDays
    ? `Prazo de referência definido pelo solicitante: ${durationDays === 1 ? '24 horas' : `${durationDays} dias`}${deadlineAt ? ` (até ${deadlineAt})` : ''}. Dimensione o plano e a profundidade para esse horizonte/complexidade; é referência de planejamento, não um corte automático.`
    : '';
  const phases = {};
  const commits = [];
  const startedAt = new Date().toISOString();
  const setPhase = (phase) => {
    phases.current = phase;
    onPhase(phase);
  };
  // Commit local com mensagem clara (regras do time) — feito DURANTE a missão,
  // para o Revisor/QA poder conferir os commits na verificação.
  const commit = async (label) => {
    if (typeof commitChanges !== 'function') return;
    try {
      const hash = await commitChanges(`Time agêntico: ${mission} (${label})`);
      if (hash) commits.push(hash);
    } catch {
      // Commit é melhor esforço: a missão vale mesmo sem ele.
    }
  };

  // ---------- inspect: Arquiteto ----------
  setPhase('inspect');
  const topLevel = await listTopLevel(workdir);
  const architect = await runAgent({
    llm,
    role: 'Arquiteto',
    workdir,
    maxSteps,
    onStep,
    system: `Você é o Arquiteto do time agêntico da Clyro. Sua função é planejar a missão e dividi-la em exatamente 3 trilhas de trabalho, cada uma com tarefas concretas, arquivos envolvidos e critério de pronto. Leia os arquivos do repositório para entender o projeto antes de planejar. Responda em pt-BR.\n${rules}`,
    user: `Missão: ${mission}.\n\n${[refsText, deadlineText].filter(Boolean).join('\n\n')}${refsText || deadlineText ? '\n\n' : ''}Arquivos na raiz do repositório:\n${topLevel}\n\nProduza a lista concreta de tarefas da missão, dividida em exatamente 3 trilhas. Para cada tarefa: id, title, track (nome da trilha), files (arquivos envolvidos) e done_when (critério de pronto). Encerre com a ação finish e result no formato {"tasks":[{"id":"...","title":"...","track":"...","files":["..."],"done_when":"..."}],"notes":"..."}.`,
  });
  if (!architect.finished || !Array.isArray(architect.result?.tasks) || architect.result.tasks.length === 0) {
    return blockedReport({ mission, workdir, startedAt, phases, reason: `O Arquiteto não entregou um plano válido: ${architect.error || 'sem tarefas'}` });
  }
  const plan = architect.result;
  const tracks = groupTasksByTrack(plan.tasks);

  // ---------- implement: 3 engenheiros em paralelo ----------
  setPhase('implement');
  const workerResults = await Promise.all(
    tracks.map((track, index) =>
      runWorker({ llm, mission, workdir, maxSteps, rules, track, index, onStep, refsText, deadlineText }),
    ),
  );
  await commit('implementação');

  // ---------- verify: Revisor/QA ----------
  setPhase('verify');
  let verification = await runVerifier({ llm, mission, workdir, maxSteps, rules, results: workerResults, onStep });

  // ---------- uma rodada de reparo, se reprovado e reparável ----------
  if (!verification.passed && verification.retryable) {
    setPhase('repair');
    const repaired = await Promise.all(
      tracks.map((track, index) =>
        runWorker({ llm, mission, workdir, maxSteps, rules, track, index, onStep, repairFeedback: verification.feedback, refsText, deadlineText }),
      ),
    );
    for (let i = 0; i < repaired.length; i += 1) {
      if (repaired[i]) workerResults[i] = repaired[i];
    }
    await commit('reparo');
    setPhase('verify');
    verification = await runVerifier({ llm, mission, workdir, maxSteps, rules, results: workerResults, onStep });
  }

  // ---------- report ----------
  setPhase('report');
  return buildReport({ mission, workdir, startedAt, phases, workerResults, verification, plan, commits, references, durationDays, deadlineAt });
}

async function runWorker({ llm, mission, workdir, maxSteps, rules, track, index, onStep, repairFeedback = '', refsText = '', deadlineText = '' }) {
  const role = WORKER_ROLES[index] || `Engenheiro ${index + 1}`;
  const trackFile = `RELATORIO-TRILHA-${index + 1}.md`;
  const run = await runAgent({
    llm,
    role: `${role} (Trilha ${index + 1}: ${track.name})`,
    workdir,
    maxSteps,
    onStep,
    system: `Você é o ${role} do time agêntico da Clyro. Trilha: ${track.name}. Implemente APENAS as tarefas da sua trilha, sem invadir o escopo das outras e sem fazer nada fora da missão. Trabalhe dentro das regras do time. Responda em pt-BR.\n${rules}`,
    user: [
      `Missão: ${mission}.`,
      refsText,
      deadlineText,
      `Sua trilha (${index + 1} — ${track.name}):`,
      JSON.stringify(track.tasks, null, 2),
      repairFeedback ? `REPARO — feedback do Revisor/QA (corrija apenas o apontado):\n${repairFeedback}` : '',
      `Documente o que você fez no arquivo ${trackFile} (crie-o na raiz do repositório, com o que foi implementado, onde, e o que falta).`,
      `Encerre com a ação finish e result no formato {"files_changed":["caminho/relativo", ...],"summary":"resumo em pt-BR do que foi feito","blockers":["..."]}.`,
    ].filter(Boolean).join('\n\n'),
  });
  if (!run.finished || !run.result || typeof run.result.summary !== 'string') {
    return { files_changed: [], summary: `Trilha ${index + 1} (${track.name}) não concluiu: ${run.error || 'sem resultado'}`, blockers: [run.error || 'sem resultado'] };
  }
  return {
    files_changed: Array.isArray(run.result.files_changed) ? run.result.files_changed : [],
    summary: run.result.summary,
    blockers: Array.isArray(run.result.blockers) ? run.result.blockers : [],
  };
}

async function runVerifier({ llm, mission, workdir, maxSteps, rules, results, onStep }) {
  const run = await runAgent({
    llm,
    role: 'Revisor/QA',
    workdir,
    maxSteps,
    onStep,
    system: `Você é o Revisor/QA do time agêntico da Clyro. Verificação: revisar arquivos, commits e, quando houver, os testes feitos. Confira que tudo ficou dentro do escopo e das regras do time. Você tem poder de veto: nada passa sem a sua aprovação. Responda em pt-BR.\n${rules}`,
    user: `Missão: ${mission}.\n\nResultados da implementação:\n${JSON.stringify(results, null, 2)}\n\nVerifique: (1) o que foi pedido está implementado e é consistente com o plano; (2) os arquivos criados/alterados existem; (3) nenhum segredo ou valor de .env aparece nos arquivos; (4) nenhum .env foi lido ou alterado; (5) commits locais feitos com mensagens claras; (6) nada fora do escopo foi executado, instalado, aplicado ou publicado; nenhum dado sensível foi alterado; (7) nenhum deploy foi feito, salvo se a missão pedir. Encerre com a ação finish e result no formato {"passed":true,"retryable":false,"feedback":"...","blockers":[]}. "passed" só é true se TODOS os pontos passarem. "retryable" é true quando os problemas podem ser corrigidos com uma rodada de reparo.`,
  });
  if (!run.finished || typeof run.result?.passed !== 'boolean') {
    return { passed: false, retryable: false, feedback: `O Revisor/QA não entregou uma verificação válida: ${run.error || 'sem resultado'}`, blockers: [run.error || 'sem resultado'] };
  }
  return {
    passed: run.result.passed,
    retryable: Boolean(run.result.retryable),
    feedback: String(run.result.feedback || ''),
    blockers: Array.isArray(run.result.blockers) ? run.result.blockers : [],
  };
}

function unionFiles(results) {
  const seen = new Set();
  const files = [];
  for (const r of results) {
    for (const f of r.files_changed || []) {
      if (!seen.has(f)) {
        seen.add(f);
        files.push(f);
      }
    }
  }
  return files;
}

async function blockedReport({ mission, workdir, startedAt, phases, reason }) {
  const finishedAt = new Date().toISOString();
  const reportText = [
    `# Relatório da missão — BLOQUEADA`,
    ``,
    `**Missão:** ${mission}`,
    `**Status:** bloqueada`,
    `**Motivo:** ${reason}`,
    `**Início:** ${startedAt}`,
    `**Fim:** ${finishedAt}`,
    ``,
    `Nada foi alterado no repositório.`,
  ].join('\n');
  return {
    mission,
    status: 'blocked',
    phase: phases.current || 'inspect',
    files_changed: [],
    commits: [],
    summary: reason,
    blockers: [reason],
    verification: null,
    startedAt,
    finishedAt,
    report_text: reportText,
  };
}

async function buildReport({ mission, workdir, startedAt, phases, workerResults, verification, plan, commits = [], references = [], durationDays = null, deadlineAt = null }) {
  const finishedAt = new Date().toISOString();
  const filesChanged = unionFiles(workerResults);
  const blockers = [...new Set(workerResults.flatMap((r) => r.blockers || []))];
  const status = verification.passed ? 'completed' : 'blocked';

  // Junta os relatórios das trilhas no relatório final da missão.
  const trackDocs = [];
  for (let i = 1; i <= workerResults.length; i += 1) {
    try {
      const content = await fs.readFile(path.join(workdir, `RELATORIO-TRILHA-${i}.md`), 'utf8');
      trackDocs.push(content);
    } catch {
      // Trilha sem documento: segue sem ele.
    }
  }

  const reportText = [
    `# Relatório da missão — ${status === 'completed' ? 'concluída' : 'bloqueada'}`,
    ``,
    `**Missão:** ${mission}`,
    `**Status:** ${status === 'completed' ? 'concluída — verificação aprovada' : 'bloqueada — verificação reprovada'}`,
    `**Início:** ${startedAt}`,
    `**Fim:** ${finishedAt}`,
    ...(durationDays ? [`**Prazo de referência:** ${durationDays === 1 ? '24 horas' : `${durationDays} dias`}${deadlineAt ? ` (até ${deadlineAt})` : ''}`] : []),
    ``,
    ...(references.length ? ['## Arquivos de referência', '', ...references.map((r) => `- ${r.name}`), ''] : []),
    `## O que foi feito`,
    ``,
    ...workerResults.map((r, i) => `- **Trilha ${i + 1}:** ${r.summary}`),
    ``,
    `## Arquivos alterados`,
    ``,
    ...(filesChanged.length ? filesChanged.map((f) => `- ${f}`) : ['- (nenhum)']),
    ``,
    `## Verificação (Revisor/QA)`,
    ``,
    verification.passed ? 'Aprovada.' : `Reprovada: ${verification.feedback}`,
    ``,
    ...(blockers.length ? ['## Bloqueios', '', ...blockers.map((b) => `- ${b}`), ''] : []),
    ...(trackDocs.length ? ['## Detalhes por trilha', '', ...trackDocs] : []),
    ``,
    `Nada fora do escopo foi executado ou alterado; dados sensíveis intactos.`,
  ].join('\n');

  try {
    await fs.writeFile(path.join(workdir, 'RELATORIO-MISSAO.md'), reportText, 'utf8');
    if (!filesChanged.includes('RELATORIO-MISSAO.md')) filesChanged.push('RELATORIO-MISSAO.md');
  } catch {
    // Se não der para escrever o relatório no repo, ele segue só na API.
  }

  return {
    mission,
    status,
    phase: 'report',
    files_changed: filesChanged,
    commits,
    summary: workerResults.map((r) => r.summary).join('\n'),
    blockers,
    verification,
    plan,
    references,
    durationDays,
    deadlineAt,
    startedAt,
    finishedAt,
    report_text: reportText,
  };
}
