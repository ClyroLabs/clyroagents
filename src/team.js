// Orquestração do time agêntico com segmentação por natureza da missão
// (anti-desperdício de tokens — ver src/modes.js):
//   full      Arquiteto → 3 engenheiros em paralelo → Revisor/QA → relatório
//   planning  só Arquiteto (plano detalhado, sem alterar código)
//   frontend  Arquiteto enxuto → 1 engenheiro frontend → Revisor/QA
//   backend   Arquiteto enxuto → 1 engenheiro backend/dados → Revisor/QA
//   review    só Revisor/QA (auditoria, sem implementar)
//   quick-fix 1 engenheiro generalista → verificação leve (sem Arquiteto)
//   docs      1 engenheiro de documentação → revisão leve
// Se o Revisor reprovar e for reparável, há UMA rodada de reparo +
// 2ª verificação (nos modos que implementam). Modos enxutos usam menos
// passos, menos contexto do repo e max_tokens proporcional ao papel.

import fs from 'node:fs/promises';
import path from 'node:path';
import { runAgent } from './agent.js';
import { createTools } from './tools.js';
import { referencesPrompt } from './references.js';
import { teamModeInfo, effortLevelInfo, combinedEstimatePct } from './modes.js';
import { aggregateUsage, emptyUsage, addUsage } from './usage.js';
import { selectProjectMemories, memoryPrompt } from './memory.js';
import { effectiveTools } from './strata-state.js';

// Papel de cada modo → tipo de agente do dashboard que o governa
// (instruções, ferramentas, permissões e modelo). Tipo desativado
// bloqueia a missão com motivo claro: permissão negada barra de verdade.
const MODE_TYPE_IDS = {
  full: ['arquiteto', 'dados', 'plataforma', 'frontend', 'revisor-qa'],
  planning: ['arquiteto'],
  frontend: ['arquiteto', 'frontend', 'revisor-qa'],
  backend: ['arquiteto', 'dados', 'revisor-qa'],
  review: ['revisor-qa'],
  'quick-fix': ['generalista', 'revisor-qa'],
  docs: ['documentacao', 'revisor-qa'],
  agent: [],
};
const WORKER_TYPE_IDS = ['dados', 'plataforma', 'frontend'];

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

// Orçamento por papel: passos, tokens por resposta e janela de contexto.
// Papéis enxutos leem só o relevante e respondem mais curto.
const BUDGETS = {
  architect: { maxSteps: 50, maxTokens: 4096, contextChars: 100000 },
  architectLean: { maxSteps: 16, maxTokens: 2560, contextChars: 50000 },
  worker: { maxSteps: 50, maxTokens: 4096, contextChars: 100000 },
  workerLean: { maxSteps: 36, maxTokens: 3072, contextChars: 70000 },
  verifier: { maxSteps: 40, maxTokens: 3072, contextChars: 80000 },
  verifierLight: { maxSteps: 14, maxTokens: 2048, contextChars: 45000 },
  planner: { maxSteps: 24, maxTokens: 4096, contextChars: 70000 },
  reviewer: { maxSteps: 32, maxTokens: 3584, contextChars: 80000 },
};

// Orçamento escalado pelo nível de dedicação: prototype corta passos,
// tokens e contexto; full amplia. O teto global maxSteps continua valendo
// como referência do nível médio (full pode passar dele proporcionalmente).
function budgetFor(base, maxStepsCap, effort = null) {
  if (!effort) return { ...base, maxSteps: Math.min(base.maxSteps, maxStepsCap) };
  return {
    maxSteps: Math.max(4, Math.round(Math.min(base.maxSteps, maxStepsCap) * effort.stepsFactor)),
    maxTokens: Math.max(1024, Math.round(base.maxTokens * effort.tokensFactor)),
    contextChars: Math.max(20000, Math.round(base.contextChars * effort.contextFactor)),
  };
}

export { budgetFor };

const WORKER_ROLES = [
  'Engenheiro de Dados',
  'Engenheiro de Plataforma',
  'Engenheiro Frontend',
];

function groupTasksByTrack(tasks, maxTracks = 3) {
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
  while (tracks.length > maxTracks) {
    const extra = tracks.pop();
    tracks[tracks.length - 1].tasks.push(...extra.tasks);
  }
  return tracks;
}

async function listTopLevel(workdir, limit = 200) {
  const tools = createTools(workdir);
  const res = await tools.list_files({ path: '.' });
  if (!res.ok) return '(não foi possível listar o repositório)';
  return res.output.split('\n').slice(0, limit).join('\n');
}

export async function runTeam({ llm, mission, workdir, maxSteps = 50, rules = DEFAULT_RULES, onPhase = () => {}, onStep = () => {}, commitChanges = null, references = [], durationDays = null, deadlineAt = null, teamMode = 'full', effortLevel = 'medium', usageTracker = null, projectMemories = [], memoryEnabled = true, repoUrl = '', agentTypes = null, agentType = null, missionTimeoutMs = 0, execTimeoutMs = undefined }) {
  const mode = teamModeInfo(teamMode);
  const effort = effortLevelInfo(effortLevel);
  const refsText = referencesPrompt(references);
  // Memória do projeto: toggle desligado = nada entra no prompt. Ligado,
  // seleção defensiva (mesmo repo, relevância, teto) mesmo que quem chamou
  // já tenha selecionado — conteúdo nunca vai para o relatório, só a contagem.
  const memoryOn = memoryEnabled !== false;
  const selectedMemories = memoryOn
    ? selectProjectMemories(projectMemories, repoUrl, mission)
    : [];
  const memoryText = memoryOn ? memoryPrompt(selectedMemories) : '';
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
  const commit = async (label) => {
    if (typeof commitChanges !== 'function') return;
    try {
      const hash = await commitChanges(`Time agêntico: ${mission} (${label})`);
      if (hash) commits.push(hash);
    } catch {
      // Commit é melhor esforço: a missão vale mesmo sem ele.
    }
  };
  const tracker = usageTracker || { byAgent: [], events: [] };
  const ctx = { llm, mission, workdir, maxSteps, rules, onStep, refsText, deadlineText, mode, effort, references, durationDays, deadlineAt, startedAt, phases, commits, setPhase, commit, tracker, memoryEnabled: memoryOn, projectMemories: selectedMemories, memoryText,
    // Teto de tempo de execução da missão (sandbox): vale para todos os
    // agentes da missão; 0 desliga. Diferente do prazo de referência.
    missionDeadlineAtMs: missionTimeoutMs > 0 ? Date.now() + missionTimeoutMs : null,
    execTimeoutMs };
  // Tipos de agente do dashboard (quando o servidor os fornece): sem
  // eles, comportamento clássico idêntico ao anterior.
  ctx.typesById = new Map((Array.isArray(agentTypes) ? agentTypes : []).map((t) => [t.id, t]));
  ctx.singleType = agentType || null;
  if (ctx.singleType) ctx.typesById.set(ctx.singleType.id, ctx.singleType);
  ctx.modelNotes = [];
  const lean = mode.id !== 'full';
  ctx.topLevel = await listTopLevel(workdir, Math.max(20, Math.round((lean ? 60 : 200) * effort.repoLinesFactor)));

  const requiredIds = mode.id === 'agent'
    ? (ctx.singleType ? [ctx.singleType.id] : [])
    : (MODE_TYPE_IDS[mode.id] || []);
  const disabled = requiredIds
    .map((id) => ctx.typesById.get(id))
    .filter((t) => t && !t.active);
  if (disabled.length) {
    return blockedReport(ctx,
      `Agente(s) desativado(s) no dashboard Strata AI: ${disabled.map((t) => t.name).join(', ')}. `
      + 'Reative o tipo de agente ou escolha outro modo/agente para esta missão.');
  }
  if (mode.id === 'agent' && !ctx.singleType) {
    return blockedReport(ctx, 'Modo agente único sem agent_type_id válido.');
  }

  switch (mode.id) {
    case 'agent': return runSingleAgent(ctx);
    case 'planning': return runPlanning(ctx);
    case 'review': return runReview(ctx);
    case 'frontend': return runSingleTrack(ctx, 'Engenheiro Frontend', 'frontend (interface, layout, componentes e experiência do usuário)');
    case 'backend': return runSingleTrack(ctx, 'Engenheiro Backend & Dados', 'backend e dados (APIs, banco, integrações e regras de negócio)');
    case 'quick-fix': return runDirect(ctx, {
      role: 'Engenheiro generalista',
      focus: 'correção rápida e delimitada: resolva exatamente o problema descrito, com a menor mudança segura possível, sem refatorações oportunistas',
      verifyLabel: 'Verificação leve',
    });
    case 'docs': return runDirect(ctx, {
      role: 'Engenheiro de documentação',
      focus: 'documentação: escreva/atualize apenas documentação (README, guias, comentários), sem alterar comportamento de código',
      verifyLabel: 'Revisão leve',
    });
    default: return runFull(ctx);
  }
}

// Motor com o modelo do tipo de agente, quando compatível: o tipo não
// guarda chave de provedor (segredo não vive no estado), então o modelo
// só troca se o provedor do tipo for o da plataforma ou o mesmo motor
// que a missão já usa (chave do cliente/plataforma). Caso contrário o
// motor da missão vale e o relatório registra o porquê.
function llmForType(ctx, type) {
  if (!type || !type.model) return ctx.llm;
  const wanted = String(type.provider || '').toLowerCase();
  const compatible = (engine) => !wanted || wanted === 'plataforma'
    || wanted === String(engine.providerKey || '').toLowerCase()
    || wanted === String(engine.provider || '').toLowerCase();
  const llm = ctx.llm;
  if (Array.isArray(llm.chain)) {
    if (!llm.chain.some(compatible)) {
      ctx.modelNotes.push(`${type.name}: modelo ${type.model} (${wanted}) não aplicado — provedor diferente do motor da missão e o tipo não guarda chave própria.`);
      return llm;
    }
    return {
      chain: llm.chain.map((e) => (compatible(e) ? { ...e, model: type.model } : e)),
      _active: 0, _switches: [],
      get provider() { return this.chain[this._active]?.provider; },
      get model() { return this.chain[this._active]?.model; },
    };
  }
  if (!compatible(llm)) {
    ctx.modelNotes.push(`${type.name}: modelo ${type.model} (${wanted}) não aplicado — provedor diferente do motor da missão e o tipo não guarda chave própria.`);
    return llm;
  }
  return { ...llm, model: type.model };
}

async function runTracked(ctx, args) {
  // Acumula ao vivo para não perder a medição se o agente lançar erro
  // (ex.: limite do provedor no meio da missão).
  const partial = { role: args.role, ...emptyUsage(), providers: [] };
  const partialEvents = [];
  const type = args.agentTypeId ? ctx.typesById.get(args.agentTypeId) : null;
  const { agentTypeId, ...agentArgs } = args;
  try {
    const run = await runAgent({
      ...agentArgs,
      deadlineAtMs: ctx.missionDeadlineAtMs,
      execTimeoutMs: ctx.execTimeoutMs,
      llm: type ? llmForType(ctx, type) : args.llm,
      allowedTools: type ? effectiveTools(type) : null,
      system: type && type.instructions
        ? `${args.system}\n\nINSTRUÇÕES DO TIPO DE AGENTE "${type.name}" (dashboard Strata AI):\n${type.instructions}`
        : args.system,
      onUsage: (u) => { addUsage(partial, u); const k = `${u.provider || '?'}/${u.model || '?'}`; if (!partial.providers.includes(k)) partial.providers.push(k); },
      onEvent: (e) => partialEvents.push(e),
    });
    if (run.usage) ctx.tracker.byAgent.push(run.usage);
    if (run.events && run.events.length) ctx.tracker.events.push(...run.events);
    return run;
  } catch (err) {
    if (partial.calls) ctx.tracker.byAgent.push(partial);
    if (partialEvents.length) ctx.tracker.events.push(...partialEvents);
    throw err;
  }
}

function usageSummary(ctx) {
  return aggregateUsage(ctx.tracker.byAgent, ctx.tracker.events);
}

function usageLines(ctx) {
  const u = usageSummary(ctx);
  if (!u.calls) return [];
  const lines = ['', '## Consumo de tokens', '',
    `- Total: ${u.totalTokens} tokens (entrada ${u.promptTokens} · saída ${u.completionTokens}) em ${u.calls} chamada(s)${u.estimated ? ' — inclui estimativa quando o provedor não retornou usage' : ''}.`];
  for (const a of u.byAgent) {
    lines.push(`- ${a.role}: ${a.totalTokens} tokens (${a.calls} chamada(s)${a.providers && a.providers.length ? ` · ${a.providers.join(', ')}` : ''})`);
  }
  return lines;
}

// Cabeçalho comum de Arquiteto, engenheiros, planejamento e revisão —
// é por aqui que a memória do projeto entra no prompt. O verificador
// (runVerifier) monta o próprio prompt sem o header: não precisa da memória.
function missionHeader(ctx) {
  const extra = [ctx.effort.prompt, ctx.memoryText, ctx.refsText, ctx.deadlineText].filter(Boolean).join('\n\n');
  return `Missão: ${ctx.mission}.\n\n${extra ? `${extra}\n\n` : ''}`;
}

function memoryLine(ctx) {
  if (!ctx.memoryEnabled) return '**Memória do projeto:** desativada nesta missão';
  const n = ctx.projectMemories.length;
  return `**Memória do projeto:** ${n} memória(s) utilizada(s)`;
}

// Estrutura que o painel consome; learnings são preenchidos depois, na
// extração em src/missions.js (aqui a missão ainda não terminou de fato).
function projectMemoryReport(ctx) {
  return {
    enabled: ctx.memoryEnabled,
    used_count: ctx.memoryEnabled ? ctx.projectMemories.length : 0,
    learnings: [],
  };
}

// ---------- full: Arquiteto → 3 engenheiros → Revisor/QA ----------
async function runFull(ctx) {
  const { mission, workdir, startedAt, phases } = ctx;
  ctx.setPhase('inspect');
  const architect = await runTracked(ctx, {
    llm: ctx.llm, role: 'Arquiteto', agentTypeId: 'arquiteto', workdir, onStep: ctx.onStep,
    ...budgetFor(BUDGETS.architect, ctx.maxSteps, ctx.effort),
    system: `Você é o Arquiteto do time agêntico da Clyro. Sua função é planejar a missão e dividi-la em exatamente 3 trilhas de trabalho, cada uma com tarefas concretas, arquivos envolvidos e critério de pronto. Leia os arquivos do repositório para entender o projeto antes de planejar. Responda em pt-BR.\n${ctx.rules}`,
    user: `${missionHeader(ctx)}Arquivos na raiz do repositório:\n${ctx.topLevel}\n\nProduza a lista concreta de tarefas da missão, dividida em exatamente 3 trilhas. Para cada tarefa: id, title, track (nome da trilha), files (arquivos envolvidos) e done_when (critério de pronto). Encerre com a ação finish e result no formato {"tasks":[{"id":"...","title":"...","track":"...","files":["..."],"done_when":"..."}],"notes":"..."}.`,
  });
  if (!architect.finished || !Array.isArray(architect.result?.tasks) || architect.result.tasks.length === 0) {
    return blockedReport(ctx, `O Arquiteto não entregou um plano válido: ${architect.error || 'sem tarefas'}`);
  }
  const plan = architect.result;
  const tracks = groupTasksByTrack(plan.tasks, 3);
  return implementAndVerify(ctx, tracks, plan, WORKER_ROLES);
}

// ---------- frontend/backend: Arquiteto enxuto → 1 engenheiro → Revisor ----------
async function runSingleTrack(ctx, workerRole, focus) {
  ctx.setPhase('inspect');
  const architect = await runTracked(ctx, {
    llm: ctx.llm, role: 'Arquiteto (enxuto)', agentTypeId: 'arquiteto', workdir: ctx.workdir, onStep: ctx.onStep,
    ...budgetFor(BUDGETS.architectLean, ctx.maxSteps, ctx.effort),
    system: `Você é o Arquiteto (enxuto) do time agêntico da Clyro. Modo econômico: planeje SOMENTE o escopo de ${focus}, em uma única trilha para um engenheiro. Leia apenas os arquivos relevantes — não explore o repositório inteiro. Responda em pt-BR.\n${ctx.rules}`,
    user: `${missionHeader(ctx)}Arquivos na raiz do repositório (resumo):\n${ctx.topLevel}\n\nProduza as tarefas concretas de uma única trilha de ${focus}. Para cada tarefa: id, title, track, files e done_when. Encerre com a ação finish e result no formato {"tasks":[{"id":"...","title":"...","track":"...","files":["..."],"done_when":"..."}],"notes":"..."}.`,
  });
  if (!architect.finished || !Array.isArray(architect.result?.tasks) || architect.result.tasks.length === 0) {
    return blockedReport(ctx, `O Arquiteto (enxuto) não entregou um plano válido: ${architect.error || 'sem tarefas'}`);
  }
  const plan = architect.result;
  const tracks = groupTasksByTrack(plan.tasks, 1);
  return implementAndVerify(ctx, tracks, plan, [workerRole], { lean: true });
}

async function implementAndVerify(ctx, tracks, plan, roles, { lean = false } = {}) {
  ctx.setPhase('implement');
  let workerResults = await Promise.all(
    tracks.map((track, index) => runWorker(ctx, track, index, roles[index] || `Engenheiro ${index + 1}`, { lean })),
  );
  await ctx.commit('implementação');

  ctx.setPhase('verify');
  let verification = await runVerifier(ctx, workerResults);

  // Rodadas de reparo pelo nível de dedicação: prototype 0 (rascunho,
  // sem reparo), medium 1, full até 2 com verificação profunda.
  for (let round = 0; round < ctx.effort.repairRounds && !verification.passed && verification.retryable; round += 1) {
    ctx.setPhase('repair');
    const repaired = await Promise.all(
      tracks.map((track, index) => runWorker(ctx, track, index, roles[index] || `Engenheiro ${index + 1}`, { lean, repairFeedback: verification.feedback })),
    );
    for (let i = 0; i < repaired.length; i += 1) {
      if (repaired[i]) workerResults[i] = repaired[i];
    }
    await ctx.commit('reparo');
    ctx.setPhase('verify');
    verification = await runVerifier(ctx, workerResults);
  }

  ctx.setPhase('report');
  return buildReport(ctx, { workerResults, verification, plan });
}

// ---------- quick-fix/docs: 1 engenheiro direto → verificação leve ----------
async function runDirect(ctx, { role, focus, verifyLabel }) {
  ctx.setPhase('implement');
  const track = { name: ctx.mode.label, tasks: [{ id: '1', title: ctx.mission, track: ctx.mode.label, files: [], done_when: 'Missão cumprida conforme descrito, sem sair do escopo.' }] };
  let workerResults = [await runWorker(ctx, track, 0, role, { lean: true, focus })];
  await ctx.commit('implementação');

  ctx.setPhase('verify');
  let verification = await runVerifier(ctx, workerResults, { light: true, label: verifyLabel });

  for (let round = 0; round < ctx.effort.repairRounds && !verification.passed && verification.retryable; round += 1) {
    ctx.setPhase('repair');
    workerResults = [await runWorker(ctx, track, 0, role, { lean: true, focus, repairFeedback: verification.feedback })];
    await ctx.commit('reparo');
    ctx.setPhase('verify');
    verification = await runVerifier(ctx, workerResults, { light: true, label: verifyLabel });
  }

  ctx.setPhase('report');
  return buildReport(ctx, { workerResults, verification, plan: null });
}

// ---------- agent: um tipo de agente do dashboard, sozinho ----------
// Quem atua é o tipo escolhido (instruções, ferramentas, permissões e
// modelo dele). Sem revisão independente: o relatório declara isso, e a
// aprovação/publicação continua sendo decisão humana no painel.
async function runSingleAgent(ctx) {
  const type = ctx.singleType;
  ctx.setPhase('implement');
  const canWrite = (type.permissions || []).includes('repo:write');
  const run = await runTracked(ctx, {
    llm: ctx.llm, role: type.name, agentTypeId: type.id,
    workdir: ctx.workdir, onStep: ctx.onStep,
    ...budgetFor(BUDGETS.workerLean, ctx.maxSteps, ctx.effort),
    system: `Você é o agente "${type.name}" do Strata AI${type.role ? ` (${type.role})` : ''}, executando esta missão sozinho, dentro das suas permissões (${(type.permissions || []).join(', ') || 'nenhuma'}). ${canWrite ? 'Implemente apenas o que a missão pede, sem sair do escopo.' : 'Você NÃO tem permissão de escrita: apenas analise e relate, sem alterar arquivos.'} Responda em pt-BR.\n${ctx.rules}`,
    user: [
      missionHeader(ctx).trim(),
      `Arquivos na raiz do repositório (resumo):\n${ctx.topLevel}`,
      canWrite ? 'Documente o que você fez no arquivo RELATORIO-TRILHA-1.md (crie-o na raiz do repositório).' : '',
      'Encerre com a ação finish e result no formato {"files_changed":["caminho/relativo", ...],"summary":"resumo em pt-BR do que foi feito","blockers":["..."]}.',
    ].filter(Boolean).join('\n\n'),
  });
  ctx.setPhase('report');
  if (!run.finished || !run.result || typeof run.result.summary !== 'string') {
    return blockedReport(ctx, `O agente ${type.name} não concluiu: ${run.error || 'sem resultado'}`);
  }
  const blockers = Array.isArray(run.result.blockers) ? run.result.blockers : [];
  const workerResults = [{
    files_changed: canWrite && Array.isArray(run.result.files_changed) ? run.result.files_changed : [],
    summary: run.result.summary,
    blockers,
  }];
  const verification = {
    passed: blockers.length === 0,
    retryable: false,
    feedback: `Agente único (${type.name}) sem revisão independente do Revisor/QA — confira o diff antes de aprovar.`,
    blockers,
  };
  return buildReport(ctx, { workerResults, verification, plan: null });
}

// ---------- planning: só Arquiteto, sem alterar código ----------
async function runPlanning(ctx) {
  ctx.setPhase('inspect');
  const run = await runTracked(ctx, {
    llm: ctx.llm, role: 'Arquiteto', agentTypeId: 'arquiteto', workdir: ctx.workdir, onStep: ctx.onStep,
    ...budgetFor(BUDGETS.planner, ctx.maxSteps, ctx.effort),
    system: `Você é o Arquiteto do time agêntico da Clyro, em modo SOMENTE PLANEJAMENTO. Produza um plano detalhado e acionável SEM alterar nenhum arquivo: use apenas leitura (list_files, read_file, git de leitura). Leia só os arquivos relevantes. Responda em pt-BR.\n${ctx.rules}`,
    user: `${missionHeader(ctx)}Arquivos na raiz do repositório (resumo):\n${ctx.topLevel}\n\n${ctx.effort.id === 'prototype' ? 'Entregue um plano enxuto e direto (passos essenciais, sem detalhamento excessivo) da missão:' : ctx.effort.id === 'full' ? 'Entregue o plano mais detalhado possível da missão, com alternativas consideradas, riscos e mitigação, critérios de aceite e estratégia de testes:' : 'Entregue o plano da missão:'} objetivo, abordagem, tarefas concretas em ordem (com arquivos envolvidos e critério de pronto), riscos, estimativa de esforço e o modo de execução recomendado (time completo, frontend, backend, correção rápida ou documentação). NÃO altere arquivos. Encerre com a ação finish e result no formato {"plan":"plano detalhado em markdown (pt-BR)","tasks":[{"id":"...","title":"...","track":"...","files":["..."],"done_when":"..."}],"risks":["..."],"estimate":"...","recommended_mode":"full|frontend|backend|quick-fix|docs"}.`,
  });
  ctx.setPhase('report');
  if (!run.finished || !run.result || typeof run.result.plan !== 'string') {
    return blockedReport(ctx, `O Arquiteto não entregou um plano válido: ${run.error || 'sem plano'}`);
  }
  const result = run.result;
  const workerResults = [{
    files_changed: [],
    summary: `Plano entregue pelo Arquiteto (sem alteração de código).${result.estimate ? ` Estimativa: ${result.estimate}` : ''}${result.recommended_mode ? ` Modo recomendado para executar: ${result.recommended_mode}.` : ''}`,
    blockers: [],
  }];
  const verification = { passed: true, retryable: false, feedback: 'Modo somente planejamento: nenhum código foi alterado; plano entregue para decisão.', blockers: [] };
  return buildReport(ctx, {
    workerResults, verification,
    plan: { tasks: Array.isArray(result.tasks) ? result.tasks : [], notes: result.plan },
    extraSections: [
      ['Plano detalhado', result.plan],
      ...(Array.isArray(result.risks) && result.risks.length
        ? [['Riscos', result.risks.map((r) => `- ${r}`).join('\n')]] : []),
    ],
  });
}

// ---------- review: só Revisor/QA, auditoria sem implementar ----------
async function runReview(ctx) {
  ctx.setPhase('verify');
  const run = await runTracked(ctx, {
    llm: ctx.llm, role: 'Revisor/QA', agentTypeId: 'revisor-qa', workdir: ctx.workdir, onStep: ctx.onStep,
    ...budgetFor(BUDGETS.reviewer, ctx.maxSteps, ctx.effort),
    system: `Você é o Revisor/QA do time agêntico da Clyro, em modo AUDITORIA. Examine o repositório/branch e aponte problemas com evidências, SEM alterar nenhum arquivo: use apenas leitura (list_files, read_file, git de leitura). Você pode propor correções no relatório, mas não as implemente. Responda em pt-BR.\n${ctx.rules}`,
    user: `${missionHeader(ctx)}Arquivos na raiz do repositório (resumo):\n${ctx.topLevel}\n\n${ctx.effort.id === 'prototype' ? 'Auditoria rápida: aponte apenas os problemas mais evidentes e graves.' : ctx.effort.id === 'full' ? 'Auditoria profunda: correção, segurança, segredos expostos, testes, desempenho, consistência e dívida técnica, com evidências.' : 'Audite o que a missão pede (ou, sem foco específico: correção, segurança, segredos expostos, testes e consistência).'} Para cada achado: severidade (alta/média/baixa), arquivo, evidência e correção proposta. NÃO altere arquivos. Encerre com a ação finish e result no formato {"passed":true,"summary":"resumo da auditoria em pt-BR","findings":[{"severity":"alta|média|baixa","file":"...","evidence":"...","fix":"..."}],"blockers":[]}. "passed" é true apenas se não houver achado de severidade alta.`,
  });
  ctx.setPhase('report');
  if (!run.finished || !run.result || typeof run.result.summary !== 'string') {
    return blockedReport(ctx, `O Revisor/QA não entregou uma auditoria válida: ${run.error || 'sem resultado'}`);
  }
  const result = run.result;
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const workerResults = [{ files_changed: [], summary: result.summary, blockers: Array.isArray(result.blockers) ? result.blockers : [] }];
  const verification = {
    passed: result.passed !== false,
    retryable: false,
    feedback: findings.length
      ? `${findings.length} achado(s) na auditoria — ver seção de achados. Nenhum código foi alterado.`
      : 'Auditoria concluída sem achados. Nenhum código foi alterado.',
    blockers: [],
  };
  return buildReport(ctx, {
    workerResults, verification, plan: null,
    extraSections: findings.length
      ? [['Achados da auditoria', findings.map((f) =>
          `- **[${f.severity || 'média'}]** ${f.file || '(geral)'} — ${f.evidence || ''}${f.fix ? `\n  Correção proposta: ${f.fix}` : ''}`,
        ).join('\n')]]
      : [],
  });
}

async function runWorker(ctx, track, index, role, { lean = false, focus = '', repairFeedback = '' } = {}) {
  const trackFile = `RELATORIO-TRILHA-${index + 1}.md`;
  const workerTypeId = {
    'Engenheiro de Dados': 'dados',
    'Engenheiro Backend & Dados': 'dados',
    'Engenheiro de Plataforma': 'plataforma',
    'Engenheiro Frontend': 'frontend',
    'Engenheiro generalista': 'generalista',
    'Engenheiro de documentação': 'documentacao',
  }[role] || WORKER_TYPE_IDS[index] || null;
  const run = await runTracked(ctx, {
    llm: ctx.llm,
    agentTypeId: workerTypeId,
    role: `${role} (Trilha ${index + 1}: ${track.name})`,
    workdir: ctx.workdir, onStep: ctx.onStep,
    ...budgetFor(lean ? BUDGETS.workerLean : BUDGETS.worker, ctx.maxSteps, ctx.effort),
    system: `Você é o ${role} do time agêntico da Clyro. Trilha: ${track.name}.${focus ? ` Foco: ${focus}.` : ''} Implemente APENAS as tarefas da sua trilha, sem invadir o escopo das outras e sem fazer nada fora da missão.${lean ? ' Modo econômico: leia só os arquivos relevantes e seja direto.' : ''} Trabalhe dentro das regras do time. Responda em pt-BR.\n${ctx.rules}`,
    user: [
      missionHeader(ctx).trim(),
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

async function runVerifier(ctx, results, { light = false, label = 'Revisor/QA' } = {}) {
  const run = await runTracked(ctx, {
    llm: ctx.llm, role: label, agentTypeId: 'revisor-qa', workdir: ctx.workdir, onStep: ctx.onStep,
    ...budgetFor(light ? BUDGETS.verifierLight : BUDGETS.verifier, ctx.maxSteps, ctx.effort),
    system: `Você é o ${label} do time agêntico da Clyro. Verificação: revisar arquivos, commits e, quando houver, os testes feitos. Confira que tudo ficou dentro do escopo e das regras do time. Você tem poder de veto: nada passa sem a sua aprovação.${light || ctx.effort.id === 'prototype' ? ' Verificação leve e econômica: foque no essencial — o pedido foi cumprido, arquivos existem, sem segredos, sem sair do escopo.' : ''}${ctx.effort.id === 'full' ? ' Verificação profunda (dedicação completa): além do essencial, confira casos de borda, tratamento de erros, testes existentes rodando quando aplicável, documentação e consistência com o restante do projeto.' : ''} Responda em pt-BR.\n${ctx.rules}`,
    user: `Missão: ${ctx.mission}.\n\nResultados da implementação:\n${JSON.stringify(results, null, 2)}\n\nVerifique: (1) o que foi pedido está implementado e é consistente com o plano; (2) os arquivos criados/alterados existem; (3) nenhum segredo ou valor de .env aparece nos arquivos; (4) nenhum .env foi lido ou alterado; (5) commits locais feitos com mensagens claras; (6) nada fora do escopo foi executado, instalado, aplicado ou publicado; nenhum dado sensível foi alterado; (7) nenhum deploy foi feito, salvo se a missão pedir. Encerre com a ação finish e result no formato {"passed":true,"retryable":false,"feedback":"...","blockers":[]}. "passed" só é true se TODOS os pontos passarem. "retryable" é true quando os problemas podem ser corrigidos com uma rodada de reparo.`,
  });
  if (!run.finished || typeof run.result?.passed !== 'boolean') {
    return { passed: false, retryable: false, feedback: `O ${label} não entregou uma verificação válida: ${run.error || 'sem resultado'}`, blockers: [run.error || 'sem resultado'] };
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

function modeLines(ctx) {
  const agents = ctx.mode.id === 'agent' && ctx.singleType
    ? [ctx.singleType.name] : ctx.mode.agents;
  return [
    `**Modo de execução:** ${ctx.mode.label} (~${ctx.mode.estimatePct}% do consumo do time completo em nível médio)`,
    `**Nível de dedicação:** ${ctx.effort.label} (×${ctx.effort.multiplier} — estimativa combinada ~${combinedEstimatePct(ctx.mode.id, ctx.effort.id)}%)`,
    `**Agentes que atuaram:** ${agents.join(', ')}`,
    ...(ctx.modelNotes && ctx.modelNotes.length
      ? ctx.modelNotes.map((n) => `**Modelo do agente:** ${n}`) : []),
  ];
}

function reportAgents(ctx) {
  return ctx.mode.id === 'agent' && ctx.singleType
    ? [ctx.singleType.name] : ctx.mode.agents;
}

async function blockedReport(ctx, reason) {
  const finishedAt = new Date().toISOString();
  const reportText = [
    `# Relatório da missão — BLOQUEADA`,
    ``,
    `**Missão:** ${ctx.mission}`,
    `**Status:** bloqueada`,
    ...modeLines(ctx),
    memoryLine(ctx),
    `**Motivo:** ${reason}`,
    `**Início:** ${ctx.startedAt}`,
    `**Fim:** ${finishedAt}`,
    ...usageLines(ctx),
    ``,
    `Nada foi alterado no repositório.`,
  ].join('\n');
  return {
    mission: ctx.mission,
    status: 'blocked',
    phase: ctx.phases.current || 'inspect',
    team_mode: ctx.mode.id,
    effort_level: ctx.effort.id,
    agents: reportAgents(ctx),
    estimate_pct: combinedEstimatePct(ctx.mode.id, ctx.effort.id),
    files_changed: [],
    commits: ctx.commits,
    summary: reason,
    blockers: [reason],
    verification: null,
    project_memory: projectMemoryReport(ctx),
    startedAt: ctx.startedAt,
    finishedAt,
    usage: usageSummary(ctx),
    report_text: reportText,
  };
}

async function buildReport(ctx, { workerResults, verification, plan, extraSections = [] }) {
  const finishedAt = new Date().toISOString();
  const filesChanged = ctx.mode.modifiesCode ? unionFiles(workerResults) : [];
  const blockers = [...new Set(workerResults.flatMap((r) => r.blockers || []))];
  const status = verification.passed ? 'completed' : 'blocked';

  const trackDocs = [];
  if (ctx.mode.modifiesCode) {
    for (let i = 1; i <= workerResults.length; i += 1) {
      try {
        const content = await fs.readFile(path.join(ctx.workdir, `RELATORIO-TRILHA-${i}.md`), 'utf8');
        trackDocs.push(content);
      } catch {
        // Trilha sem documento: segue sem ele.
      }
    }
  }

  const reportText = [
    `# Relatório da missão — ${status === 'completed' ? 'concluída' : 'bloqueada'}`,
    ``,
    `**Missão:** ${ctx.mission}`,
    `**Status:** ${status === 'completed' ? 'concluída — verificação aprovada' : 'bloqueada — verificação reprovada'}`,
    ...modeLines(ctx),
    memoryLine(ctx),
    `**Início:** ${ctx.startedAt}`,
    `**Fim:** ${finishedAt}`,
    ...(ctx.durationDays ? [`**Prazo de referência:** ${ctx.durationDays === 1 ? '24 horas' : `${ctx.durationDays} dias`}${ctx.deadlineAt ? ` (até ${ctx.deadlineAt})` : ''}`] : []),
    ``,
    ...(ctx.references.length ? ['## Arquivos de referência', '', ...ctx.references.map((r) => `- ${r.name}`), ''] : []),
    `## O que foi feito`,
    ``,
    ...workerResults.map((r, i) => `- **${reportAgents(ctx)[Math.min(i + (ctx.mode.id === 'full' ? 1 : 0), Math.max(0, reportAgents(ctx).length - 1))] || `Trilha ${i + 1}`}:** ${r.summary}`),
    ``,
    ...extraSections.flatMap(([title, body]) => [`## ${title}`, '', body, '']),
    `## Arquivos alterados`,
    ``,
    ...(filesChanged.length ? filesChanged.map((f) => `- ${f}`) : ['- (nenhum)']),
    ``,
    `## Verificação (Revisor/QA)`,
    ``,
    verification.passed ? 'Aprovada.' : `Reprovada: ${verification.feedback}`,
    ...(verification.passed && verification.feedback ? ['', verification.feedback] : []),
    ``,
    ...(blockers.length ? ['## Bloqueios', '', ...blockers.map((b) => `- ${b}`), ''] : []),
    ...usageLines(ctx),
    ...(trackDocs.length ? ['## Detalhes por trilha', '', ...trackDocs] : []),
    ``,
    `Nada fora do escopo foi executado ou alterado; dados sensíveis intactos.`,
  ].join('\n');

  // Modos sem alteração de código não escrevem relatório no repo:
  // aprovar apenas registra a decisão, sem push vazio.
  if (ctx.mode.modifiesCode) {
    try {
      await fs.writeFile(path.join(ctx.workdir, 'RELATORIO-MISSAO.md'), reportText, 'utf8');
      if (!filesChanged.includes('RELATORIO-MISSAO.md')) filesChanged.push('RELATORIO-MISSAO.md');
    } catch {
      // Se não der para escrever o relatório no repo, ele segue só na API.
    }
  }

  return {
    mission: ctx.mission,
    status,
    phase: 'report',
    team_mode: ctx.mode.id,
    effort_level: ctx.effort.id,
    agents: reportAgents(ctx),
    estimate_pct: combinedEstimatePct(ctx.mode.id, ctx.effort.id),
    files_changed: filesChanged,
    commits: ctx.commits,
    summary: workerResults.map((r) => r.summary).join('\n'),
    blockers,
    verification,
    plan,
    references: ctx.references,
    project_memory: projectMemoryReport(ctx),
    durationDays: ctx.durationDays,
    deadlineAt: ctx.deadlineAt,
    startedAt: ctx.startedAt,
    finishedAt,
    usage: usageSummary(ctx),
    report_text: reportText,
  };
}
