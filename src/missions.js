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
import { sanitizeSecret } from './config.js';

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
            if (row.record && row.record.id) this.missions.set(row.record.id, row.record);
          }
          console.log(`Missões restauradas do Supabase: ${this.missions.size}.`);
        } else {
          console.error(`Supabase panel_missions: HTTP ${res.status} ao restaurar missões.`);
        }
      } catch (err) {
        console.error(`Supabase panel_missions inacessível ao restaurar: ${err.message}`);
      }
    }
    // Missão que estava na fila/rodando quando o serviço caiu não retoma:
    // marca como interrompida para não ficar "em execução" para sempre.
    for (const m of this.missions.values()) {
      if (m.status === 'queued' || m.status === 'running') {
        m.status = 'failed';
        m.phase = m.phase || 'interrompida';
        m.finishedAt = m.finishedAt || new Date().toISOString();
        m.error = m.error || 'Missão interrompida por reinício do serviço. Crie uma nova missão para tentar de novo.';
      }
    }
  }

  async save() {
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify([...this.missions.values()], null, 2), 'utf8');
    await fs.rename(tmp, this.file);
    if (this.supabase && this.missions.size) {
      try {
        const rows = [...this.missions.values()].map((record) => ({
          id: record.id,
          record,
          updated_at: record.updatedAt || new Date().toISOString(),
        }));
        const res = await this.fetchImpl(`${this.supabase.url}/rest/v1/panel_missions?on_conflict=id`, {
          method: 'POST',
          headers: this.supabaseHeaders({ Prefer: 'resolution=merge-duplicates' }),
          body: JSON.stringify(rows),
        });
        if (!res.ok) console.error(`Supabase panel_missions: HTTP ${res.status} ao salvar missões.`);
      } catch (err) {
        console.error(`Supabase panel_missions inacessível ao salvar: ${err.message}`);
      }
    }
  }

  create({ mission, repo_url, branch, llmMeta }) {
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
      updatedAt: new Date().toISOString(),
    };
    this.missions.set(id, record);
    return record;
  }

  get(id) {
    return this.missions.get(id) || null;
  }

  list() {
    return [...this.missions.values()].map((m) => ({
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
    }));
  }

  async update(id, patch) {
    const record = this.missions.get(id);
    if (!record) return null;
    Object.assign(record, patch, { updatedAt: new Date().toISOString() });
    await this.save();
    return record;
  }
}

async function cloneRepo(record, { allowLocalRepos }) {
  if (!validateRepoUrl(record.repo_url, { allowLocal: allowLocalRepos })) {
    throw new Error(`URL de repositório inválida: ${record.repo_url}`);
  }
  await fs.mkdir(path.dirname(record.workdir), { recursive: true });
  // Clone completo (sem --depth): a publicação aprovada faz push dos
  // commits da missão e pode precisar de rebase sobre a branch atual.
  const args = ['clone'];
  if (record.branch) args.push('--branch', record.branch);
  args.push(record.repo_url, record.workdir);
  await runExecFile('git', args, {});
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

export async function diffText(workdir, baseSha) {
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

// llmOverride (chave do cliente) vive só nesta closure em memória:
// não vai para o registro, o disco, o Supabase nem o relatório.
export function enqueueMission(store, config, id, llmOverride = null) {
  queue = queue.then(() => executeMission(store, config, id, llmOverride)).catch(() => {});
  return queue;
}

async function executeMission(store, config, id, llmOverride = null) {
  const secret = llmOverride ? llmOverride.apiKey : '';
  const record = store.get(id);
  if (!record) return;
  const startedAt = new Date().toISOString();
  await store.update(id, { status: 'running', startedAt, phase: 'clone' });

  try {
    await cloneRepo(record, { allowLocalRepos: config.allowLocalRepos });
    const baseSha = (await gitIn(record.workdir, ['rev-parse', 'HEAD'])).trim();
    const baseBranch = (await gitIn(record.workdir, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    await store.update(id, { baseSha, baseBranch: baseBranch === 'HEAD' ? record.branch : baseBranch });
  } catch (err) {
    await store.update(id, { status: 'failed', phase: 'clone', finishedAt: new Date().toISOString(), error: sanitizeSecret(`Falha ao clonar o repositório: ${err.message}`, secret) });
    notifyMissionDone(config, store.get(id)).catch(() => {});
    return;
  }

  const report = await runTeam({
    llm: llmOverride || config.llm,
    mission: record.mission,
    workdir: record.workdir,
    maxSteps: config.maxAgentSteps,
    rules: config.rulesOverride || undefined,
    commitChanges: (message) => commitIfChanged(record.workdir, message, config),
    onPhase: (phase) => {
      store.update(id, { phase }).catch(() => {});
    },
  }).catch((err) => ({ status: 'failed', error: sanitizeSecret(err.message, secret) }));

  if (report.status === 'failed') {
    await store.update(id, { status: 'failed', phase: 'error', finishedAt: new Date().toISOString(), error: report.error });
    notifyMissionDone(config, store.get(id)).catch(() => {});
    return;
  }

  if (secret && report.report_text) report.report_text = sanitizeSecret(report.report_text, secret);
  await store.update(id, {
    status: report.status,
    phase: 'report',
    finishedAt: new Date().toISOString(),
    report,
  });
  notifyMissionDone(config, store.get(id)).catch(() => {});
}
