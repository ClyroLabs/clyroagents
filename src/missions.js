// Missões: armazenamento, clone do repositório, fila (uma missão por vez) e
// execução do time. Commits locais com mensagens claras após cada trilha.

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { validateRepoUrl } from './guardrails.js';
import { runTeam } from './team.js';
import { createTools } from './tools.js';
import { notifyMissionDone } from './notify.js';
import { sanitizeSecrets } from './config.js';
import { writeReferences, referenceMeta } from './references.js';
import { createLlmChain, llmChainInfo } from './llm.js';
import { resolveTeamMode, teamModeInfo, resolveEffortLevel, combinedEstimatePct } from './modes.js';
import { aggregateUsage, emptyUsage, addUsage } from './usage.js';
import { detectAnomalies } from './monitoring.js';
import { extractLearnings, containsSecret, MEMORY_TYPE_LABELS } from './memory.js';
import { parseGithubRepo, sanitize } from './publish.js';
import { logger, errorLog } from './observability.js';

export { resolveTeamMode, resolveEffortLevel };

export const ALLOWED_DURATION_DAYS = [1, 3, 30, 45, 60, 90, 120];

export function resolveDurationDays(input) {
  if (input === undefined || input === null || input === '') return null;
  const days = Number(input);
  if (!ALLOWED_DURATION_DAYS.includes(days)) {
    throw new Error('Campo duration_days inválido: use 1 (24 horas), 3, 30, 45, 60, 90 ou 120.');
  }
  return days;
}

function runExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 300000, maxBuffer: 10 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${err.message}\n${stderr || ''}`.trim()));
      else resolve(stdout || '');
    });
  });
}

async function gitIn(workdir, args, env = {}) {
  return runExecFile('git', args, { cwd: workdir, env: { ...process.env, ...env } });
}

export class MissionStore {
  constructor(dataDir, supabase = null, fetchImpl = fetch) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'missions.json');
    this.missions = new Map();
    this.supabase = supabase && supabase.url && supabase.serviceKey ? supabase : null;
    this.fetchImpl = fetchImpl;
    this.loaded = false;
  }

  supabaseHeaders(extra = {}) {
    return {
      apikey: this.supabase.serviceKey,
      Authorization: `Bearer ${this.supabase.serviceKey}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async load() {
    await fs.mkdir(this.dataDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      for (const m of JSON.parse(raw)) this.missions.set(m.id, m);
    } catch {
      // Sem arquivo ainda: começa vazio.
    }
    if (this.supabase) {
      try {
        const res = await this.fetchImpl(
          `${this.supabase.url}/rest/v1/panel_missions?select=record&order=updated_at.asc`,
          { headers: this.supabaseHeaders() },
        );
        if (res.ok) {
          for (const row of await res.json()) {
            // Linhas reservadas (ex.: __strata_state__) não são missões.
            if (row.record && row.record.id && !String(row.record.id).startsWith('__')) {
              this.missions.set(row.record.id, row.record);
            }
          }
          logger.info('missions.restored', { count: this.missions.size, source: 'supabase' });
        } else {
          errorLog.record('missions.restore_http_error', { status: res.status }); logger.error('missions.restore_http_error', { status: res.status });
        }
      } catch (err) {
        errorLog.record('missions.restore_unreachable', { error: err.message }); logger.error('missions.restore_unreachable', { error: err.message });
      }
    }
    // Missão que estava na fila/rodando quando o serviço caiu não retoma:
    // marca como interrompida para não ficar "em execução" para sempre.
    for (const m of this.missions.values()) {
      if (m.status === 'running') {
        // Com checkpoint (patch) o trabalho parcial vai para revisão e pode
        // ser aprovado/publicado; sem nada, falha honesta. Queued NÃO morre:
        // o servidor re-enfileira na subida (motor da plataforma, pois as
        // chaves do cliente nunca são persistidas).
        const hasWork = Boolean(m.patch);
        m.status = hasWork ? 'blocked' : 'failed';
        m.phase = 'interrompida';
        m.finishedAt = m.finishedAt || new Date().toISOString();
        m.error = hasWork
          ? 'Missão interrompida por reinício do serviço; trabalho parcial preservado para revisão.'
          : 'Missão interrompida por reinício do serviço antes de produzir alterações.';
        if (hasWork && !m.report) m.report = { status: 'blocked', summary: m.error, report_text: m.error, files_changed: m.checkpointFiles || [] };
      }
    }
    this.loaded = true;
  }

  async save(onlyId = null) {
    // Serializa gravações: updates concorrentes (fase, checkpoint, publish)
    // não podem se sobrescrever nem reenviar TODAS as missões ao Supabase
    // (payload gigante com patches estourava e a falha era silenciosa).
    const run = async () => {
      const tmp = `${this.file}.tmp`;
      await fs.writeFile(tmp, JSON.stringify([...this.missions.values()], null, 2), 'utf8');
      await fs.rename(tmp, this.file);
      if (!this.supabase) return;
      const records = onlyId ? [this.missions.get(onlyId)].filter(Boolean) : [...this.missions.values()];
      for (const record of records) {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            const res = await this.fetchImpl(`${this.supabase.url}/rest/v1/panel_missions?on_conflict=id`, {
              method: 'POST',
              headers: this.supabaseHeaders({ Prefer: 'resolution=merge-duplicates' }),
              body: JSON.stringify([{ id: record.id, record, updated_at: record.updatedAt || new Date().toISOString() }]),
            });
            if (res.ok) break;
            errorLog.record('missions.save_http_error', { missionId: record.id, status: res.status, attempt }); logger.error('missions.save_http_error', { missionId: record.id, status: res.status, attempt });
          } catch (err) {
            errorLog.record('missions.save_unreachable', { missionId: record.id, error: err.message }); logger.error('missions.save_unreachable', { missionId: record.id, error: err.message });
          }
          if (attempt < 3) await new Promise((r) => setTimeout(r, 1000 * attempt));
        }
      }
    };
    this._saveQueue = (this._saveQueue || Promise.resolve()).then(run, run);
    return this._saveQueue;
  }

  create({ mission, repo_url, branch, llmMeta, durationDays = null, referencesMeta = [], teamMode = 'full', effortLevel = 'medium', memoryEnabled = true, memoryUsedCount = 0, memoryTypes = [], orgId = null, agentTypeId = null, agentTypeName = null, apiKeyId = null, webhookUrl = null, automation = null }) {
    const id = randomUUID();
    const record = {
      id,
      mission,
      repo_url,
      branch: branch || null,
      status: 'queued',
      phase: null,
      workdir: path.join(this.dataDir, 'work', id),
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      report: null,
      error: null,
      baseSha: null,
      baseBranch: null,
      publish: null,
      review: null,
      // Só provedor/modelo do LLM do cliente — a chave nunca entra no registro.
      llm: llmMeta || null,
      // Prazo de referência (complexidade): não encerra a missão sozinho.
      durationDays: durationDays || null,
      deadlineAt: durationDays
        ? new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000).toISOString()
        : null,
      // Arquivos de referência: só nomes/metadados, nunca o conteúdo.
      references: referencesMeta || [],
      // Segmentação de agentes por natureza da missão (anti-desperdício).
      teamMode: resolveTeamMode(teamMode),
      // Nível de dedicação (prototype/medium/full) combinado ao modo.
      effortLevel: resolveEffortLevel(effortLevel),
      // Memória do projeto: SÓ metadados. O conteúdo das memórias enviadas
      // vive na closure da fila e nunca entra no registro/Supabase.
      memoryEnabled: memoryEnabled !== false,
      memoryUsedCount: memoryEnabled === false ? 0 : Math.max(0, Math.floor(Number(memoryUsedCount) || 0)),
      memoryTypes: memoryEnabled === false ? [] : [...new Set(Array.isArray(memoryTypes) ? memoryTypes : [])],
      usage: null,
      // Workspace dono, tipo de agente (modo agent), chave de API que
      // criou e webhook de conclusão — sem segredos.
      orgId: orgId || null,
      agentTypeId: agentTypeId || null,
      agentTypeName: agentTypeName || null,
      apiKeyId: apiKeyId || null,
      webhookUrl: webhookUrl || null,
      webhookDelivery: null,
      // Automação: raiz/tentativa e última decisão automática (sem segredos).
      automation: automation || { rootId: null, attempt: 1, decision: null, escalation: null },
      updatedAt: new Date().toISOString(),
    };
    if (!record.automation.rootId) record.automation.rootId = id;
    this.missions.set(id, record);
    return record;
  }

  get(id) {
    return this.missions.get(id) || null;
  }

  list(includeArchived = false) {
    const all = [...this.missions.values()].filter((m) => includeArchived || !m.archivedAt);
    return all.map((m) => ({
      id: m.id,
      mission: m.mission,
      repo_url: m.repo_url,
      branch: m.branch,
      status: m.status,
      phase: m.phase,
      createdAt: m.createdAt,
      startedAt: m.startedAt,
      finishedAt: m.finishedAt,
      publish: m.publish || null,
      review: m.review || null,
      durationDays: m.durationDays || null,
      deadlineAt: m.deadlineAt || null,
      references: m.references || [],
      teamMode: m.teamMode || 'full',
      effortLevel: m.effortLevel || 'medium',
      // Missões antigas (antes da memória): null = desconhecido.
      memoryEnabled: m.memoryEnabled ?? null,
      memoryUsedCount: m.memoryUsedCount ?? 0,
      memoryTypes: m.memoryTypes || [],
      estimatePct: combinedEstimatePct(m.teamMode || 'full', m.effortLevel || 'medium'),
      // Monitoramento: usage agregado (sem chaves), motor e anomalias.
      usage: m.usage || (m.report && m.report.usage) || null,
      llm: m.llm ? { provider: m.llm.provider || null, model: m.llm.model || null, chain: m.llm.chain || undefined } : null,
      llm_engines: (m.report && m.report.llm_engines) || null,
      error: m.error || null,
      orgId: m.orgId || null,
      agentTypeId: m.agentTypeId || null,
      agentTypeName: m.agentTypeName || null,
      apiKeyId: m.apiKeyId || null,
      archivedAt: m.archivedAt || null,
      automation: m.automation || null,
      anomalies: detectAnomalies(m, all),
    }));
  }

  async cancel(id) {
    const record = this.missions.get(id);
    if (!record) { const e=new Error('Missão não encontrada.'); e.status=404; throw e; }
    if (record.status !== 'queued') { const e=new Error('Só é possível cancelar missão na fila.'); e.status=409; throw e; }
    return this.update(id, { status:'cancelled', phase:'cancelada', finishedAt:new Date().toISOString(), error:'Missão cancelada pelo usuário antes de iniciar.' });
  }

  // Arquivar/apagar só missão encerrada (falhada, concluída, bloqueada ou
  // cancelada): queued/running nunca some da lista no meio do trabalho.
  static TERMINAL = ['failed', 'completed', 'blocked', 'cancelled'];

  _terminalOrThrow(id) {
    const record = this.missions.get(id);
    if (!record) { const e = new Error('Missão não encontrada.'); e.status = 404; throw e; }
    if (!MissionStore.TERMINAL.includes(record.status)) {
      const e = new Error('Só é possível arquivar/apagar missão encerrada (falhada ou realizada).');
      e.status = 409; throw e;
    }
    return record;
  }

  async archive(id) {
    this._terminalOrThrow(id);
    return this.update(id, { archivedAt: new Date().toISOString() });
  }

  async archiveFinished() {
    const ids = [...this.missions.values()]
      .filter((m) => !m.archivedAt && MissionStore.TERMINAL.includes(m.status))
      .map((m) => m.id);
    for (const id of ids) await this.archive(id);
    return ids;
  }

  async remove(id) {
    this._terminalOrThrow(id);
    this.missions.delete(id);
    await this.save();
    if (this.supabase) {
      try {
        const res = await this.fetchImpl(
          `${this.supabase.url}/rest/v1/panel_missions?id=eq.${encodeURIComponent(id)}`,
          { method: 'DELETE', headers: this.supabaseHeaders() },
        );
        if (!res.ok) { errorLog.record('missions.delete_http_error', { missionId: id, status: res.status }); logger.error('missions.delete_http_error', { missionId: id, status: res.status }); }
      } catch (err) {
        errorLog.record('missions.delete_unreachable', { missionId: id, error: err.message }); logger.error('missions.delete_unreachable', { missionId: id, error: err.message });
      }
    }
    return id;
  }

  async update(id, patch) {
    const record = this.missions.get(id);
    if (!record) return null;
    Object.assign(record, patch, { updatedAt: new Date().toISOString() });
    await this.save(id);
    return record;
  }
}

// Repositório privado do GitHub (ex.: QuantumX) não clona sem autenticação.
// Reusa o GIT_PUSH_TOKEN (fine-grained, todos os repos da org) só no clone;
// a URL limpa é restaurada logo depois para o token nunca ficar no
// .git/config acessível aos agentes.
export function cloneUrlFor(repoUrl, token) {
  const gh = token ? parseGithubRepo(repoUrl) : null;
  return gh ? `https://x-access-token:${token}@github.com/${gh.owner}/${gh.repo}.git` : repoUrl;
}

async function cloneRepo(record, { allowLocalRepos, gitPushToken = '' }) {
  if (!validateRepoUrl(record.repo_url, { allowLocal: allowLocalRepos })) {
    throw new Error(`URL de repositório inválida: ${record.repo_url}`);
  }
  await fs.mkdir(path.dirname(record.workdir), { recursive: true });
  // Clone completo (sem --depth): a publicação aprovada faz push dos
  // commits da missão e pode precisar de rebase sobre a branch atual.
  const args = ['clone'];
  if (record.branch) args.push('--branch', record.branch);
  args.push(cloneUrlFor(record.repo_url, gitPushToken), record.workdir);
  try {
    await runExecFile('git', args, { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  } catch (err) {
    throw new Error(sanitize(err.message, [gitPushToken]));
  }
  if (gitPushToken && parseGithubRepo(record.repo_url)) {
    await gitIn(record.workdir, ['remote', 'set-url', 'origin', record.repo_url]).catch(() => {});
  }
}

export async function commitIfChanged(workdir, message, { gitUserName, gitUserEmail }) {
  const status = await gitIn(workdir, ['status', '--porcelain']).catch(() => '');
  if (!status.trim()) return null;
  await gitIn(workdir, ['add', '-A']);
  const env = { GIT_AUTHOR_NAME: gitUserName, GIT_AUTHOR_EMAIL: gitUserEmail, GIT_COMMITTER_NAME: gitUserName, GIT_COMMITTER_EMAIL: gitUserEmail };
  await gitIn(workdir, ['commit', '-m', message], env);
  const hash = (await gitIn(workdir, ['rev-parse', '--short', 'HEAD'])).trim();
  return hash;
}

export async function capturePatch(record, config, secrets = []) {
  try {
    await commitIfChanged(record.workdir, `Checkpoint Strata ${record.id}`, config).catch(() => null);
    const raw = record.baseSha ? await gitIn(record.workdir, ['diff', '--binary', `${record.baseSha}..HEAD`]) : '';
    const files = record.baseSha
      ? (await gitIn(record.workdir, ['diff', '--name-only', `${record.baseSha}..HEAD`]).catch(() => '')).split('\n').filter(Boolean)
      : [];
    return { patch: raw && raw.length <= 8_000_000 ? sanitizeSecrets(raw, secrets) : (raw ? record.patch || null : null),
      patchTooLarge: raw.length > 8_000_000, files };
  } catch { return { patch: record.patch || null, patchTooLarge: false, files: record.checkpointFiles || [] }; }
}

export async function diffText(workdir, baseSha, fallbackPatch = null) {
  try { await fs.access(path.join(workdir, '.git')); }
  catch { return fallbackPatch || '(clone perdido em reinício e sem patch salvo — diff indisponível)'; }
  // Diff contra o commit de onde a missão partiu: mostra também o que
  // já foi commitado localmente pelo time (antes voltava vazio).
  const ref = baseSha || 'HEAD';
  const tools = createTools(workdir);
  const res = await tools.git({ args: ['diff', ref, '--stat'] });
  const head = res.ok ? res.output : '';
  const resFull = await tools.git({ args: ['diff', ref] });
  const body = resFull.ok ? resFull.output : '';
  if (!head.trim() && !body.trim()) return '(sem alterações em relação ao início da missão)';
  return `${head}\n${body}`.slice(0, 200000);
}

// Fila simples: uma missão por vez (o plano gratuito do Render não aguenta
// várias missões com 3 agentes em paralelo ao mesmo tempo).
let queue = Promise.resolve();

// llmEngines (chaves do cliente, cadeia de fallback), references
// (conteúdo dos arquivos) e projectMemory ({enabled, memories} já
// selecionadas) vivem só nesta closure em memória: não vão para o
// registro, o disco nem o Supabase. Do relatório só saem os learnings
// novos extraídos ao fim (para o painel salvar na memória do projeto).
export function enqueueMission(store, config, id, llmEngines = null, references = [], projectMemory = null, extras = {}) {
  queue = queue.then(() => executeMission(store, config, id, llmEngines, references, projectMemory, extras)).catch(() => {});
  return queue;
}

async function executeMission(store, config, id, llmEngines = null, references = [], projectMemory = null, extras = {}) {
  const notifyAllowed = extras.notifyAllowed !== false;
  const finishHooks = () => {
    if (notifyAllowed) notifyMissionDone(config, store.get(id)).catch(() => {});
    if (typeof extras.onFinished === 'function') {
      Promise.resolve(extras.onFinished(store.get(id))).catch(() => {});
    }
  };
  const memoryEnabled = !projectMemory || projectMemory.enabled !== false;
  const projectMemories = memoryEnabled && Array.isArray(projectMemory?.memories)
    ? projectMemory.memories
    : [];
  const engines = Array.isArray(llmEngines) ? llmEngines : (llmEngines ? [llmEngines] : []);
  const secrets = engines.map((e) => e.apiKey).filter(Boolean);
  const llm = engines.length ? createLlmChain(engines) : config.llm;
  const record = store.get(id);
  if (!record || record.status === 'cancelled') return;
  const startedAt = new Date().toISOString();
  await store.update(id, { status: 'running', startedAt, phase: 'clone' });

  try {
    await cloneRepo(record, { allowLocalRepos: config.allowLocalRepos, gitPushToken: config.publish?.gitPushToken || '' });
    const baseSha = (await gitIn(record.workdir, ['rev-parse', 'HEAD'])).trim();
    const baseBranch = (await gitIn(record.workdir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    await store.update(id, { baseSha, baseBranch: baseBranch === 'HEAD' ? record.branch : baseBranch });
  } catch (err) {
    const error = sanitizeSecrets(`Falha ao clonar o repositório: ${err.message}`, secrets);
    errorLog.record('mission.failed', { missionId: id, phase: 'clone', error });
    logger.error('mission.failed', { missionId: id, phase: 'clone', error });
    await store.update(id, { status: 'failed', phase: 'clone', finishedAt: new Date().toISOString(), error });
    finishHooks();
    return;
  }

  let refsMeta = record.references || [];
  if (references && references.length) {
    try {
      refsMeta = await writeReferences(record.workdir, references);
      await store.update(id, { references: refsMeta });
    } catch (err) {
      const error = sanitizeSecrets(`Falha ao gravar arquivos de referência: ${err.message}`, secrets);
      errorLog.record('mission.failed', { missionId: id, phase: 'references', error });
      logger.error('mission.failed', { missionId: id, phase: 'references', error });
      await store.update(id, { status: 'failed', phase: 'references', finishedAt: new Date().toISOString(), error });
      finishHooks();
      return;
    }
  }

  const usageTracker = { byAgent: [], events: [] };
  const report = await runTeam({
    usageTracker,
    llm,
    teamMode: record.teamMode || 'full',
    effortLevel: record.effortLevel || 'medium',
    mission: record.mission,
    projectMemories,
    memoryEnabled,
    agentTypes: extras.agentTypes || null,
    agentType: extras.agentType || null,
    repoUrl: record.repo_url,
    references: refsMeta,
    durationDays: record.durationDays || null,
    deadlineAt: record.deadlineAt || null,
    workdir: record.workdir,
    maxSteps: config.maxAgentSteps,
    missionTimeoutMs: config.missionTimeoutMs ?? 0,
    execTimeoutMs: config.execTimeoutMs,
    rules: config.rulesOverride || undefined,
    commitChanges: (message) => commitIfChanged(record.workdir, message, config),
    onPhase: (phase) => {
      // Checkpoint a cada fase: se o Render reiniciar, o trabalho até aqui
      // sobrevive no Supabase e vai para revisão (antes só salvava no fim).
      (async () => {
        const cp = await capturePatch(store.get(id), config, secrets);
        await store.update(id, { phase, patch: cp.patch, checkpointFiles: cp.files, heartbeatAt: new Date().toISOString() });
      })().catch(() => {});
    },
  }).catch((err) => ({ status: 'failed', error: sanitizeSecrets(err.message, secrets) }));

  if (report.status === 'failed') {
    errorLog.record('mission.failed', { missionId: id, phase: 'error', error: report.error });
    logger.error('mission.failed', { missionId: id, phase: 'error', error: report.error });
    await store.update(id, { status: 'failed', phase: 'error', finishedAt: new Date().toISOString(), error: report.error, usage: aggregateUsage(usageTracker.byAgent, usageTracker.events) });
    finishHooks();
    return;
  }

  // Modos sem alteração de código (planejamento/revisão): qualquer escrita
  // indevida do agente é desfeita — o clone volta ao commit base e aprovar
  // apenas registra a decisão, sem push vazio.
  const agentReadOnly = record.teamMode === 'agent'
    && !(extras.agentType?.permissions || []).includes('repo:write');
  if ((!teamModeInfo(record.teamMode || 'full').modifiesCode || agentReadOnly) && record.baseSha) {
    await gitIn(record.workdir, ['reset', '--hard', record.baseSha]).catch(() => {});
    await gitIn(record.workdir, ['clean', '-fd', '-e', '.strata-referencias']).catch(() => {});
  }

  // Memória do projeto — extração de aprendizados. Só em missão com
  // relatório (completed ou blocked; failed/clone já retornaram acima) e
  // só com o toggle ligado. Planning/review também extraem (decisões).
  // Nunca derruba a missão: extractLearnings devolve [] em qualquer falha.
  const usedCount = report.project_memory?.used_count ?? (memoryEnabled ? projectMemories.length : 0);
  let learnings = [];
  if (memoryEnabled) {
    const diffSummary = await diffText(record.workdir, record.baseSha)
      .then((d) => sanitizeSecrets(d, secrets).slice(0, 8000))
      .catch(() => '');
    const extractionUsage = { role: 'Memória do projeto', ...emptyUsage(), providers: [] };
    learnings = await extractLearnings({
      llm,
      mission: record.mission,
      reportText: sanitizeSecrets(report.report_text || report.summary || '', secrets),
      diffSummary: diffSummary.startsWith('(sem alterações') ? '' : diffSummary,
      effortLevel: record.effortLevel || 'medium',
      teamMode: record.teamMode || 'full',
      repoUrl: record.repo_url,
      existingContents: projectMemories.map((m) => m.content),
      onUsage: (u) => {
        addUsage(extractionUsage, u);
        const k = `${u.provider || '?'}/${u.model || '?'}`;
        if (!extractionUsage.providers.includes(k)) extractionUsage.providers.push(k);
      },
      onEvent: (e) => usageTracker.events.push({ role: 'Memória do projeto', ...e }),
    });
    if (extractionUsage.calls) usageTracker.byAgent.push(extractionUsage);
    // Sanitização final: nenhuma chave da missão nem padrão de segredo
    // pode sair num aprendizado (o filtro de extractLearnings já barrou;
    // aqui é defesa em profundidade com as chaves reais da missão).
    learnings = learnings
      .map((l) => ({ ...l, content: sanitizeSecrets(l.content, secrets) }))
      .filter((l) => l.content && !containsSecret(l.content));
    report.usage = aggregateUsage(usageTracker.byAgent, usageTracker.events);
    if (report.report_text) {
      const lines = ['', '## Memória do projeto', '',
        `- ${usedCount} memória(s) utilizada(s) nesta missão.`];
      if (learnings.length) {
        lines.push(`- ${learnings.length} aprendizado(s) novo(s) extraído(s) para a memória do projeto:`);
        for (const l of learnings) lines.push(`  - [${MEMORY_TYPE_LABELS[l.type] || l.type}] ${l.content}`);
      } else {
        lines.push('- Nenhum aprendizado novo extraído.');
      }
      report.report_text += `\n${lines.join('\n')}\n`;
    }
  }
  report.project_memory = {
    enabled: memoryEnabled,
    used_count: memoryEnabled ? usedCount : 0,
    learnings: memoryEnabled ? learnings : [],
  };

  const chainInfo = llmChainInfo(llm);
  if (chainInfo) {
    report.llm_engines = chainInfo;
    if (report.report_text) {
      const active = chainInfo.engines[chainInfo.active_index];
      const lines = ['', '## Motor de IA', '',
        `- Motor que concluiu: ${active ? `${active.provider}/${active.model}` : 'padrão da plataforma'}`];
      if (chainInfo.switches.length) {
        lines.push('- Alternância automática durante a missão:');
        for (const sw of chainInfo.switches) lines.push(`  - ${sw.from} → ${sw.to} (${sw.reason})`);
      } else if (chainInfo.engines.length > 1) {
        lines.push('- Cadeia de fallback configurada; nenhuma troca foi necessária.');
      }
      report.report_text += `\n${lines.join('\n')}\n`;
    }
  }
  if (refsMeta.length && report.report_text && !report.report_text.includes('Arquivos de referência')) {
    report.report_text += `\n## Arquivos de referência\n\n${refsMeta.map((r) => `- ${r.name}`).join('\n')}\n`;
  }
  if (report.report_text) report.report_text = sanitizeSecrets(report.report_text, secrets);
  // Persistir o patch: o clone vive no disco temporário do Render e some
  // em reinício/deploy; sem o patch salvo, aprovar depois quebrava com
  // "spawn git ENOENT" (cwd inexistente). Com ele, publish.js reconstrói.
  const cp = await capturePatch(record, config, secrets);
  const patch = cp.patch;
  if (cp.patchTooLarge && report.report_text) report.report_text += '\n\n> Aviso: patch acima de 8 MB não foi persistido; aprove antes de o serviço reiniciar.\n';
  await store.update(id, {
    patch,
    status: report.status,
    phase: 'report',
    finishedAt: new Date().toISOString(),
    report,
    usage: report.usage || aggregateUsage(usageTracker.byAgent, usageTracker.events),
  });
  finishHooks();
}
