// Estado do Strata AI além das missões: tipos de agente, permissões por
// usuário, chaves de API de integração, auditoria e logs de API.
//
// Persistência conforme STRATA_STATE_BACKEND (src/state-backend.js):
//   mirror        arquivo local + espelho JSON no Supabase do painel
//                 (linha reservada de panel_missions, id
//                 "__strata_state__", organization_id NULL — nenhum
//                 usuário do painel lê hashes/auditoria pelo REST;
//                 só o servidor, via service_role).
//   tables-shadow lê do espelho; a cada gravação grava também nas 16
//                 tabelas próprias com RLS e confere contagens +
//                 conteúdo. Falha/divergência nas tabelas é logada e
//                 alertável, sem mudar o resultado para o cliente.
//   tables        tabelas próprias são a fonte; arquivo local e
//                 espelho continuam gravados como backup de
//                 transição. Falha nas tabelas fecha a operação —
//                 nunca cai em silêncio para o espelho velho.
//
// Falhar fechado: se a fonte configurada não grava, save() lança e a
// operação sensível (criar/revogar chave, mudar permissão) é negada
// em vez de fingir que persistiu. A única exceção é o shadow (não é
// fonte) e o backup no modo tables (a fonte já gravou; a falha do
// backup é alertada e o próximo save regrava o retrato inteiro).

import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isPrivateHost } from './config.js';
import { DEFAULT_AUTOMATION_RULES, validateAutomationRules } from './automation.js';
import { logger, errorLog } from './observability.js';
import { alertLog } from './alerts.js';
import {
  STATE_TABLES, TABLE_PRIMARY_KEYS, stateToRows, rowsToState,
  normalizeRows, validateStateRows, compareRows, countRows, rowIdentity,
} from './state-tables.js';
import {
  validateConnectorInput, validateTriggerInput, validateActionInput,
  validateWorkspaceSettings, DEFAULT_WORKSPACE_SETTINGS, BUSINESS_TEMPLATES,
} from './business-automation.js';

export const STATE_ROW_ID = '__strata_state__';

export const AGENT_TOOLS = ['list_files', 'read_file', 'write_file', 'edit_file', 'exec', 'git'];
export const AGENT_PERMISSIONS = [
  'repo:read', 'repo:write', 'supabase:read', 'supabase:write', 'deploy', 'messages:send',
];
export const USER_PERMISSIONS = [
  'missions:create', 'missions:read', 'missions:approve', 'missions:reject',
  'agents:manage', 'permissions:manage', 'api_keys:manage',
  'repo:read', 'repo:write', 'supabase:read', 'supabase:write', 'deploy', 'messages:send',
  'business:manage', 'business:approve',
];
// Operador sem matriz customizada: usa o painel, mas NÃO aprova/publica
// (publicação é o sim do Master/Bruno), não gerencia agentes/chaves.
export const OPERATOR_DEFAULT_PERMISSIONS = [
  'missions:create', 'missions:read', 'missions:reject', 'repo:read',
];
// notify:send: chave escopada pode pedir o aviso WhatsApp ao dono via
// POST /api/v1/notify/whatsapp — é o caminho para aposentar a
// TEAM_API_KEY legada sem quebrar a notificação viva (transição:
// legada/Master continuam aceitos na rota antiga; ver
// docs/RUNBOOK-APOSENTAR-TEAM-KEY.md).
export const API_SCOPES = ['missions:create', 'missions:read', 'agents:read', 'missions:approve', 'notify:send'];

// git é ferramenta de escrita/operação: nunca só com repo:read.
const READ_TOOLS = ['list_files', 'read_file'];
const WRITE_TOOLS = ['write_file', 'edit_file', 'exec', 'git'];

// Tipos padrão do time (seed por workspace). São editáveis e podem ser
// desativados (missão que precisa de um papel desativado é bloqueada com
// motivo claro), mas não removidos — os modos de execução dependem deles.
export function seedAgentTypes(now = new Date().toISOString()) {
  const base = (id, name, role, instructions, tools, permissions) => ({
    id, name, role, instructions, provider: '', model: '',
    tools, permissions, active: true, builtin: true,
    createdAt: now, updatedAt: now, createdBy: 'sistema',
  });
  const allTools = [...AGENT_TOOLS];
  const readTools = ['list_files', 'read_file'];
  return [
    base('arquiteto', 'Arquiteto', 'arquitetura e planejamento',
      'Planeje antes de implementar: leia o repositório, divida em trilhas concretas com critério de pronto e não altere código fora do plano.',
      readTools, ['repo:read']),
    base('dados', 'Engenheiro de Dados', 'backend e dados',
      'APIs, banco de dados, integrações e regras de negócio. Valide entrada no servidor e nunca exponha segredo.',
      allTools, ['repo:read', 'repo:write', 'supabase:read', 'supabase:write']),
    base('plataforma', 'Engenheiro de Plataforma', 'infraestrutura e deploy',
      'Infraestrutura, CI, variáveis de ambiente e deploy — deploy só após revisão e aprovação humana.',
      allTools, ['repo:read', 'repo:write']),
    base('frontend', 'Engenheiro Frontend', 'interface e experiência',
      'Interface, layout, componentes e experiência do usuário. Confira mobile e desktop antes de concluir.',
      allTools, ['repo:read', 'repo:write']),
    base('revisor-qa', 'Revisor/QA', 'revisão e qualidade',
      'Verifique escopo, arquivos, segredos, testes e regras do time. Você tem poder de veto: nada passa sem a sua aprovação.',
      readTools, ['repo:read']),
    base('generalista', 'Engenheiro generalista', 'correção rápida',
      'Correção rápida e delimitada: a menor mudança segura possível, sem refatorações oportunistas.',
      allTools, ['repo:read', 'repo:write']),
    base('documentacao', 'Engenheiro de documentação', 'documentação',
      'Escreva/atualize apenas documentação, sem alterar comportamento de código.',
      allTools, ['repo:read', 'repo:write']),
  ];
}

function emptyOrg(now) {
  return {
    agentTypes: seedAgentTypes(now),
    userPermissions: {},
    apiKeys: [],
    audit: [],
    apiLogs: [],
    automationRules: { ...DEFAULT_AUTOMATION_RULES },
    connectors: [], triggers: [], businessActions: [],
    workspaceSettings: { ...DEFAULT_WORKSPACE_SETTINGS },
    triggerEvents: [], executorRuns: [], connectorChannels: {},
    executorConfig: null, toolSettings: {}, missionConcurrency: null,
  };
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text)).digest('hex');
}

// Assinatura de webhook: HMAC-SHA256 com a chave derivada
// sha256(chave de API) — quem recebe conhece a própria chave e pode
// verificar sem nenhum segredo extra guardado no servidor.
export function signWebhook(apiKeyHash, bodyText) {
  return createHmac('sha256', apiKeyHash).update(bodyText).digest('hex');
}

export function verifyWebhookSignature(apiKey, bodyText, signature) {
  const expected = signWebhook(sha256Hex(apiKey), bodyText);
  const given = String(signature || '').replace(/^sha256=/, '');
  if (given.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  } catch {
    return false;
  }
}

// Ferramentas efetivas de um tipo: interseção do que o tipo declara com
// o que as permissões permitem. Sem repo:write, write/edit/exec somem
// de verdade no servidor (o agente nem vê a ação como válida).
export function effectiveTools(type) {
  if (!type) return [...AGENT_TOOLS];
  const declared = Array.isArray(type.tools) ? type.tools : AGENT_TOOLS;
  const perms = new Set(type.permissions || []);
  const allowed = new Set();
  if (perms.has('repo:read')) READ_TOOLS.forEach((t) => allowed.add(t));
  if (perms.has('repo:write')) WRITE_TOOLS.forEach((t) => allowed.add(t));
  return AGENT_TOOLS.filter((t) => declared.includes(t) && allowed.has(t));
}

export function validateAgentTypeInput(input, { partial = false } = {}) {
  const out = {};
  const str = (key, max, required) => {
    if (input[key] === undefined) {
      if (required && !partial) throw new Error(`Campo obrigatório: ${key}.`);
      return;
    }
    const v = typeof input[key] === 'string' ? input[key].trim() : '';
    if (required && !v) throw new Error(`Campo obrigatório: ${key}.`);
    if (v.length > max) throw new Error(`Campo ${key} longo demais (máx. ${max}).`);
    out[key] = v;
  };
  str('name', 80, true);
  str('role', 120, false);
  str('instructions', 8000, false);
  str('provider', 40, false);
  str('model', 200, false);
  if (out.provider && !['', 'groq', 'gemini', 'openrouter', 'openai', 'anthropic', 'xai', 'custom', 'plataforma'].includes(out.provider.toLowerCase())) {
    throw new Error('Campo provider inválido: use groq, gemini, openrouter, openai, anthropic, xai, custom ou vazio (plataforma).');
  }
  if (out.provider) out.provider = out.provider.toLowerCase();
  const list = (key, allowed) => {
    if (input[key] === undefined) return;
    if (!Array.isArray(input[key])) throw new Error(`Campo ${key} deve ser uma lista.`);
    const values = [...new Set(input[key].map((v) => String(v).trim()).filter(Boolean))];
    const invalid = values.filter((v) => !allowed.includes(v));
    if (invalid.length) throw new Error(`Campo ${key} com valor inválido: ${invalid.join(', ')}.`);
    out[key] = values;
  };
  list('tools', AGENT_TOOLS);
  list('permissions', AGENT_PERMISSIONS);
  if (input.active !== undefined) out.active = input.active === true;
  return out;
}

export function validatePermissionsInput(input) {
  if (!Array.isArray(input)) throw new Error('Campo permissions deve ser uma lista.');
  const values = [...new Set(input.map((v) => String(v).trim()).filter(Boolean))];
  const invalid = values.filter((v) => !USER_PERMISSIONS.includes(v));
  if (invalid.length) throw new Error(`Permissão inválida: ${invalid.join(', ')}.`);
  return values;
}

export function validateScopesInput(input) {
  if (input === undefined) return ['missions:create', 'missions:read', 'agents:read'];
  if (!Array.isArray(input) || !input.length) throw new Error('Campo scopes deve ser uma lista não vazia.');
  const values = [...new Set(input.map((v) => String(v).trim()).filter(Boolean))];
  const invalid = values.filter((v) => !API_SCOPES.includes(v));
  if (invalid.length) throw new Error(`Escopo inválido: ${invalid.join(', ')}. Use: ${API_SCOPES.join(', ')}.`);
  return values;
}

// Estado ao vivo de cada agente, derivado das missões (não é telemetria
// inventada). Selo principal honesto: desativado > rodando > ocioso.
// "Aguardando revisão" NÃO é estado do agente: é pendência humana
// (missão concluída/bloqueada, sem decisão e não arquivada, em que o
// papel atuou) e vai em pendingReview {count, oldestAt, missions} —
// antes, uma missão antiga sem decisão prendia o agente em
// "aguardando revisão" para sempre, mesmo ocioso há dias. Falha
// antiga idem: vira histórico (contadores/aba Falhas), não estado.
// Contadores e listas usam a MESMA definição: falha = status
// 'failed' (bloqueada é contada à parte) e a lista `missions` traz
// todas as missões contadas, para card e abas nunca divergirem.
const PHASE_ROLES = {
  inspect: ['arquiteto'],
  implement: ['dados', 'plataforma', 'frontend', 'generalista', 'documentacao'],
  repair: ['dados', 'plataforma', 'frontend', 'generalista', 'documentacao'],
  verify: ['revisor-qa'],
};
const MODE_ROLES = {
  full: ['arquiteto', 'dados', 'plataforma', 'frontend', 'revisor-qa'],
  planning: ['arquiteto'],
  frontend: ['arquiteto', 'frontend', 'revisor-qa'],
  backend: ['arquiteto', 'dados', 'revisor-qa'],
  review: ['revisor-qa'],
  'quick-fix': ['generalista', 'revisor-qa'],
  docs: ['documentacao', 'revisor-qa'],
};

export function missionRoles(mission) {
  if (mission.agentTypeId) return [mission.agentTypeId];
  return MODE_ROLES[mission.teamMode || 'full'] || MODE_ROLES.full;
}

export function isPendingReview(m) {
  return ['completed', 'blocked'].includes(m.status)
    && !m.archivedAt
    && !m.review
    && !(m.publish && m.publish.status && m.publish.status !== 'publish-failed');
}

export function deriveAgentStatus(types, missions) {
  const sorted = [...missions].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return types.map((type) => {
    const mine = sorted.filter((m) => missionRoles(m).includes(type.id));
    const running = mine.find((m) => m.status === 'running'
      && (m.agentTypeId === type.id || (PHASE_ROLES[m.phase] || []).includes(type.id)));
    const pending = mine.filter(isPendingReview);
    const last = mine[0] || null;
    let state = 'idle';
    if (!type.active) state = 'disabled';
    else if (running) state = 'running';
    const brief = (m) => (m ? {
      id: m.id, mission: m.mission, status: m.status, phase: m.phase || null,
      repo_url: m.repo_url, createdAt: m.createdAt, startedAt: m.startedAt || null,
      finishedAt: m.finishedAt || null, updatedAt: m.updatedAt || null,
      archivedAt: m.archivedAt || null,
      error: m.error ? String(m.error).slice(0, 500) : null,
      review: m.review ? { decision: m.review.decision || null } : null,
      publishStatus: m.publish?.status || null,
      pendingReview: isPendingReview(m),
      teamMode: m.teamMode || null,
    } : null);
    const pendingDates = pending
      .map((m) => m.finishedAt || m.updatedAt || m.createdAt)
      .filter(Boolean).sort();
    return {
      ...type,
      effectiveTools: effectiveTools(type),
      state,
      currentMission: brief(running || null),
      pendingReview: {
        count: pending.length,
        oldestAt: pendingDates[0] || null,
        missions: pending.map(brief),
      },
      lastMission: brief(last),
      lastActivityAt: last ? (last.finishedAt || last.updatedAt || last.createdAt || null) : null,
      missionsTotal: mine.length,
      missionsFailed: mine.filter((m) => m.status === 'failed').length,
      missionsCompleted: mine.filter((m) => m.status === 'completed').length,
      missionsBlocked: mine.filter((m) => m.status === 'blocked').length,
      missionsRunning: mine.filter((m) => m.status === 'running').length,
      // Lista completa das missões contadas acima (sem corte): é dela
      // que as abas Missões/Falhas/Acurácia derivam, então os números
      // do card e das abas são sempre os mesmos.
      missions: mine.map(brief),
    };
  });
}

export class StrataState {
  constructor(dataDir, supabase = null, fetchImpl = fetch, options = {}) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'strata-state.json');
    this.supabase = supabase && supabase.url && supabase.serviceKey ? supabase : null;
    this.fetchImpl = fetchImpl;
    const backend = String(options.backend || 'mirror').trim().toLowerCase();
    this.backend = ['mirror', 'tables-shadow', 'tables'].includes(backend)
      ? backend : 'mirror';
    this.logger = options.logger || logger;
    this.errorLog = options.errorLog || errorLog;
    this.alertLog = options.alertLog || alertLog;
    this.tableTimeoutMs = options.tableTimeoutMs ?? 10000;
    this.tablePageSize = Math.max(1, options.tablePageSize || 1000);
    this.retryDelayMs = options.retryDelayMs ?? 250;
    this.mirrorRetryDelayMs = options.mirrorRetryDelayMs ?? 1000;
    this.data = { version: 1, orgs: {} };
    this.loaded = false;
    this.loadSource = null;
    this._saveQueue = Promise.resolve();
    this._logSaveTimer = null;
    this._backendStatus = {
      mode: this.backend,
      loadSource: null,
      shadowRuns: 0,
      shadowFailures: 0,
      divergenceRuns: 0,
      lastShadowAt: null,
      lastShadowOk: null,
      lastDivergences: [],
      lastTablesAt: null,
      lastTablesOk: null,
      lastBackupAt: null,
      lastBackupOk: null,
      lastCounts: null,
      lastError: null,
      lastErrorAt: null,
    };
  }

  // Estado do backend de persistência, consultável na observabilidade
  // (sem segredos: só modo, contagens, divergências e último erro).
  backendStatus() {
    return structuredClone(this._backendStatus);
  }

  headers(extra = {}) {
    return {
      apikey: this.supabase.serviceKey,
      Authorization: `Bearer ${this.supabase.serviceKey}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  _sleep(ms) {
    return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  }

  _recordBackendAlert(rule, severity, dedupeKey, message, facts = {}) {
    try {
      this.alertLog.record([{
        rule, severity, dedupeKey, message,
        facts: { mode: this.backend, ...facts },
        evaluatedAt: new Date().toISOString(),
      }]);
    } catch { /* alerta é registro; nunca derruba a operação */ }
  }

  _backendFailure(event, err, { rule, severity = 'warning', dedupeSuffix = '' } = {}) {
    const message = String(err?.message || err || 'erro desconhecido').slice(0, 500);
    this._backendStatus.lastError = message;
    this._backendStatus.lastErrorAt = new Date().toISOString();
    this.errorLog.record(event, { mode: this.backend, error: message });
    this.logger.error(event, { mode: this.backend, error: message });
    if (rule) {
      const hour = new Date().toISOString().slice(0, 13);
      this._recordBackendAlert(rule, severity,
        `${rule}:${dedupeSuffix || hour}`,
        `Backend de estado (${this.backend}): ${message}`,
        { error: message });
    }
    return message;
  }

  async load() {
    await fs.mkdir(this.dataDir, { recursive: true });
    if (this.backend === 'tables') return this._loadFromTables();

    let fromSupabase = false;
    if (this.supabase) {
      try {
        const res = await this.fetchImpl(
          `${this.supabase.url}/rest/v1/panel_missions?id=eq.${STATE_ROW_ID}&select=record`,
          { headers: this.headers() },
        );
        if (res.ok) {
          const rows = await res.json();
          if (rows[0]?.record?.orgs) {
            this.data = rows[0].record;
            fromSupabase = true;
          }
        } else {
          this.errorLog.record('state.restore_http_error', { status: res.status });
          this.logger.error('state.restore_http_error', { status: res.status });
        }
      } catch (err) {
        this.errorLog.record('state.restore_unreachable', { error: err.message });
        this.logger.error('state.restore_unreachable', { error: err.message });
      }
    }
    let fromDisk = false;
    if (!fromSupabase) {
      try {
        const parsed = JSON.parse(await fs.readFile(this.file, 'utf8'));
        if (parsed && parsed.orgs) { this.data = parsed; fromDisk = true; }
      } catch { /* primeira vez: começa vazio, seed por org na leitura */ }
    }
    this.loaded = true;
    this.loadSource = fromSupabase ? 'supabase-mirror' : fromDisk ? 'disco local' : 'vazio';
    this._backendStatus.loadSource = this.loadSource;
    this.logger.info('state.loaded', {
      source: this.loadSource, backend: this.backend,
      workspaces: Object.keys(this.data.orgs).length,
    });
    if (this.backend === 'tables-shadow' && !this.supabase) {
      const err = new Error('tables-shadow sem Supabase configurado: tabelas não serão gravadas nem conferidas.');
      this._backendFailure('state.shadow_unconfigured', err,
        { rule: 'state_tables_shadow_failed', dedupeSuffix: 'unconfigured' });
    }
    return this;
  }

  // Modo tables: a fonte são as tabelas. Qualquer falha aqui fecha o
  // carregamento (loaded continua false e load() lança) — nunca cai
  // para o espelho/disco velho fingindo que está atualizado.
  async _loadFromTables() {
    try {
      if (!this.supabase) {
        throw new Error('STRATA_STATE_BACKEND=tables exige SUPABASE_URL e SUPABASE_SERVICE_KEY configurados.');
      }
      const rows = await this._fetchAllTables({ attempts: 2 });
      validateStateRows(normalizeRows(rows));
      this.data = rowsToState(rows);
    } catch (err) {
      this.loaded = false;
      this._backendStatus.lastTablesOk = false;
      this._backendFailure('state.tables_load_failed', err,
        { rule: 'state_tables_failed', severity: 'critical' });
      throw new Error(`Não foi possível carregar o estado das tabelas próprias (${err.message}). Operação negada: sem cair para o espelho velho.`);
    }
    this.loaded = true;
    this.loadSource = 'tables';
    this._backendStatus.loadSource = this.loadSource;
    this._backendStatus.lastTablesAt = new Date().toISOString();
    this._backendStatus.lastTablesOk = true;
    this.logger.info('state.loaded', {
      source: 'tables', backend: this.backend,
      workspaces: Object.keys(this.data.orgs).length,
    });
    return this;
  }

  org(orgId) {
    const id = String(orgId || 'legacy');
    if (!this.data.orgs[id]) this.data.orgs[id] = emptyOrg(new Date().toISOString());
    const org = this.data.orgs[id];
    // Compatibilidade: orgs antigas sem algum campo ganham o padrão.
    if (!Array.isArray(org.agentTypes) || !org.agentTypes.length) org.agentTypes = seedAgentTypes();
    org.userPermissions = org.userPermissions || {};
    org.apiKeys = org.apiKeys || [];
    org.audit = org.audit || [];
    org.apiLogs = org.apiLogs || [];
    org.automationRules = validateAutomationRules(org.automationRules || {});
    org.connectors = Array.isArray(org.connectors) ? org.connectors : [];
    org.triggers = Array.isArray(org.triggers) ? org.triggers : [];
    org.businessActions = Array.isArray(org.businessActions) ? org.businessActions : [];
    org.workspaceSettings = validateWorkspaceSettings(org.workspaceSettings || {});
    org.triggerEvents = Array.isArray(org.triggerEvents) ? org.triggerEvents : [];
    org.executorRuns = Array.isArray(org.executorRuns) ? org.executorRuns : [];
    org.connectorChannels = org.connectorChannels && typeof org.connectorChannels === 'object'
      ? org.connectorChannels : {};
    org.executorConfig = org.executorConfig && typeof org.executorConfig === 'object'
      ? org.executorConfig : null;
    org.toolSettings = org.toolSettings && typeof org.toolSettings === 'object'
      ? org.toolSettings : {};
    org.missionConcurrency = org.missionConcurrency && typeof org.missionConcurrency === 'object'
      ? org.missionConcurrency : null;
    return org;
  }

  async _persistLocal(snapshot) {
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
    await fs.rename(tmp, this.file);
  }

  async _persistMirror(snapshot) {
    if (!this.supabase) return;
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const res = await this.fetchImpl(`${this.supabase.url}/rest/v1/panel_missions?on_conflict=id`, {
          method: 'POST',
          headers: this.headers({ Prefer: 'resolution=merge-duplicates' }),
          body: JSON.stringify([{
            id: STATE_ROW_ID, record: snapshot,
            organization_id: null, updated_at: new Date().toISOString(),
          }]),
        });
        if (res.ok) return;
        lastError = new Error(`Supabase HTTP ${res.status}`);
      } catch (err) {
        lastError = err;
      }
      if (attempt < 3) await this._sleep(this.mirrorRetryDelayMs * attempt);
    }
    throw new Error(`Não foi possível persistir o estado no Supabase (${lastError?.message || 'erro desconhecido'}). Operação negada para não fingir que salvou.`);
  }

  // Requisição às tabelas via PostgREST (service_role). Erros são
  // sanitizados: tabela + status, nunca corpo/segredo.
  async _tablesRequest(table, pathSuffix, { method = 'GET', body, prefer, attempts = 1 } = {}) {
    if (!this.supabase) {
      throw new Error('Supabase não configurado para as tabelas próprias do estado.');
    }
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const res = await this.fetchImpl(
          `${this.supabase.url}/rest/v1/${table}${pathSuffix}`,
          {
            method,
            headers: this.headers(prefer ? { Prefer: prefer } : {}),
            body: body === undefined ? undefined : JSON.stringify(body),
            signal: this.tableTimeoutMs > 0
              ? AbortSignal.timeout(this.tableTimeoutMs) : undefined,
          },
        );
        if (res.ok) {
          if (res.status === 204) return null;
          try { return await res.json(); } catch { return null; }
        }
        lastError = new Error(`Tabela ${table}: Supabase HTTP ${res.status}`);
        // 4xx (exceto 429) não melhora com retry.
        if (res.status < 500 && res.status !== 429) break;
      } catch (err) {
        lastError = new Error(`Tabela ${table}: ${err.message}`);
      }
      if (attempt < attempts) await this._sleep(this.retryDelayMs * attempt);
    }
    throw lastError || new Error(`Tabela ${table}: erro desconhecido`);
  }

  async _fetchTableRows(table, { columns = '*', attempts = 1 } = {}) {
    const order = TABLE_PRIMARY_KEYS[table].map((c) => `${c}.asc`).join(',');
    const rows = [];
    for (let offset = 0; ; offset += this.tablePageSize) {
      const page = await this._tablesRequest(table,
        `?select=${encodeURIComponent(columns)}&order=${encodeURIComponent(order)}`
        + `&limit=${this.tablePageSize}&offset=${offset}`,
        { attempts });
      if (!Array.isArray(page)) {
        throw new Error(`Tabela ${table}: resposta inesperada ao ler linhas.`);
      }
      rows.push(...page);
      if (page.length < this.tablePageSize) return rows;
    }
  }

  async _fetchAllTables({ columnsOnly = false, attempts = 1 } = {}) {
    const out = {};
    for (const table of STATE_TABLES) {
      out[table] = await this._fetchTableRows(table, {
        columns: columnsOnly ? TABLE_PRIMARY_KEYS[table].join(',') : '*',
        attempts,
      });
    }
    return out;
  }

  _postgrestEq(value) {
    return `eq."${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }

  // Sincroniza o retrato inteiro do estado nas 16 tabelas: valida
  // antes de escrever, lê as identidades atuais, upsert em lote,
  // apaga o que saiu do estado (remoções/truncamentos) e relê tudo
  // para medir divergência de contagem e conteúdo. Sem transação
  // entre tabelas (REST): falha no meio deixa cópia parcial — no
  // shadow isso é logado/alertado e o próximo save regrava o retrato
  // inteiro; no modo tables a operação é negada.
  async _syncTables(snapshot, { attempts = 1 } = {}) {
    const expected = normalizeRows(stateToRows(snapshot));
    validateStateRows(expected);
    const existing = await this._fetchAllTables({ columnsOnly: true, attempts });

    for (const table of STATE_TABLES) {
      const rows = expected[table];
      const onConflict = TABLE_PRIMARY_KEYS[table].join(',');
      for (let i = 0; i < rows.length; i += 500) {
        await this._tablesRequest(table,
          `?on_conflict=${encodeURIComponent(onConflict)}`,
          {
            method: 'POST',
            body: rows.slice(i, i + 500),
            prefer: 'resolution=merge-duplicates,return=minimal',
            attempts,
          });
      }
      const expectedIds = new Set(rows.map((row) => rowIdentity(table, row)));
      for (const stale of existing[table]) {
        if (expectedIds.has(rowIdentity(table, stale))) continue;
        const filters = TABLE_PRIMARY_KEYS[table]
          .map((column) => `${column}=${encodeURIComponent(this._postgrestEq(stale[column]))}`)
          .join('&');
        await this._tablesRequest(table, `?${filters}`,
          { method: 'DELETE', prefer: 'return=minimal', attempts });
      }
    }

    const actual = await this._fetchAllTables({ attempts });
    const divergences = compareRows(expected, actual);
    return { counts: countRows(expected), divergences };
  }

  async _shadowSave(snapshot) {
    this._backendStatus.shadowRuns += 1;
    try {
      const { counts, divergences } = await this._syncTables(snapshot, { attempts: 1 });
      this._backendStatus.lastShadowAt = new Date().toISOString();
      this._backendStatus.lastCounts = counts;
      this._backendStatus.lastDivergences = divergences;
      if (divergences.length) {
        this._backendStatus.shadowFailures += 1;
        this._backendStatus.divergenceRuns += 1;
        this._backendStatus.lastShadowOk = false;
        const summary = divergences.map((d) =>
          `${d.table} esperado=${d.expected} atual=${d.actual} faltantes=${d.missing} extras=${d.extra} alteradas=${d.changed}`)
          .join('; ');
        const err = new Error(`Divergência espelho × tabelas: ${summary}`);
        const signature = createHash('sha256')
          .update(JSON.stringify(divergences)).digest('hex').slice(0, 16);
        this._backendFailure('state.shadow_divergence', err, {
          rule: 'state_tables_divergence', severity: 'warning',
          dedupeSuffix: signature,
        });
      } else {
        this._backendStatus.lastShadowOk = true;
        this.logger.info('state.shadow_ok', {
          mode: this.backend,
          rows: Object.values(counts).reduce((a, b) => a + b, 0),
          divergences: 0,
        });
      }
    } catch (err) {
      // Shadow não é fonte: falha aqui nunca muda o resultado para o
      // cliente — mas fica logada, contada e alertável.
      this._backendStatus.shadowFailures += 1;
      this._backendStatus.lastShadowAt = new Date().toISOString();
      this._backendStatus.lastShadowOk = false;
      this._backendFailure('state.shadow_failed', err,
        { rule: 'state_tables_shadow_failed', severity: 'warning' });
    }
  }

  async save() {
    const run = async () => {
      // Retrato consistente: mutações durante a gravação entram no
      // próximo save da fila, não metade neste e metade no outro.
      const snapshot = structuredClone(this.data);

      if (this.backend === 'tables') {
        let result;
        try {
          result = await this._syncTables(snapshot, { attempts: 2 });
          if (result.divergences.length) {
            const summary = result.divergences.map((d) =>
              `${d.table} esperado=${d.expected} atual=${d.actual} faltantes=${d.missing} extras=${d.extra} alteradas=${d.changed}`)
              .join('; ');
            throw new Error(`Divergência após gravar nas tabelas: ${summary}`);
          }
        } catch (err) {
          this._backendStatus.lastTablesAt = new Date().toISOString();
          this._backendStatus.lastTablesOk = false;
          this._backendFailure('state.tables_save_failed', err,
            { rule: 'state_tables_failed', severity: 'critical' });
          throw new Error(`Não foi possível persistir o estado nas tabelas próprias (${err.message}). Operação negada: sem cair para o espelho velho.`);
        }
        this._backendStatus.lastTablesAt = new Date().toISOString();
        this._backendStatus.lastTablesOk = true;
        this._backendStatus.lastCounts = result.counts;
        this._backendStatus.lastDivergences = [];
        // Backup de transição: arquivo local + espelho. A fonte
        // (tabelas) já gravou; falha do backup é alertada e o
        // próximo save regrava o retrato inteiro.
        try {
          await this._persistLocal(snapshot);
          await this._persistMirror(snapshot);
          this._backendStatus.lastBackupAt = new Date().toISOString();
          this._backendStatus.lastBackupOk = true;
        } catch (err) {
          this._backendStatus.lastBackupAt = new Date().toISOString();
          this._backendStatus.lastBackupOk = false;
          this._backendFailure('state.tables_backup_failed', err,
            { rule: 'state_tables_backup_failed', severity: 'critical' });
        }
        return;
      }

      await this._persistLocal(snapshot);
      await this._persistMirror(snapshot);
      if (this.backend === 'tables-shadow') await this._shadowSave(snapshot);
    };
    this._saveQueue = this._saveQueue.then(run, run);
    return this._saveQueue;
  }

  // Logs de API: gravação agrupada e melhor esforço (log não derruba a
  // chamada), mas a entrada entra no estado e persiste no próximo save.
  saveSoon() {
    if (this._logSaveTimer) return;
    this._logSaveTimer = setTimeout(() => {
      this._logSaveTimer = null;
      this.save().catch((err) => { errorLog.record('state.save_logs_failed', { error: err.message }); logger.error('state.save_logs_failed', { error: err.message }); });
    }, 5000);
    this._logSaveTimer.unref?.();
  }

  audit(orgId, actor, action, target, detail = '') {
    const org = this.org(orgId);
    org.audit.unshift({
      id: randomUUID(), at: new Date().toISOString(),
      actor: actor ? {
        type: actor.type, userId: actor.userId || null,
        email: actor.email || null, role: actor.role || null,
        apiKeyId: actor.apiKeyId || null,
      } : null,
      action, target: target || null, detail: String(detail || '').slice(0, 500),
    });
    org.audit = org.audit.slice(0, 500);
  }

  logApi(orgId, entry) {
    const org = this.org(orgId);
    org.apiLogs.unshift({ id: randomUUID(), at: new Date().toISOString(), ...entry });
    org.apiLogs = org.apiLogs.slice(0, 200);
    this.saveSoon();
  }

  // ----- tipos de agente -----
  listAgentTypes(orgId) {
    return this.org(orgId).agentTypes;
  }

  getAgentType(orgId, id) {
    return this.org(orgId).agentTypes.find((t) => t.id === id) || null;
  }

  async createAgentType(orgId, input, actor) {
    const data = validateAgentTypeInput(input);
    const org = this.org(orgId);
    const now = new Date().toISOString();
    const type = {
      id: randomUUID(), name: data.name, role: data.role || '',
      instructions: data.instructions || '', provider: data.provider || '',
      model: data.model || '',
      tools: data.tools || [...AGENT_TOOLS],
      permissions: data.permissions || ['repo:read'],
      active: data.active !== false, builtin: false,
      createdAt: now, updatedAt: now,
      createdBy: actor?.email || actor?.type || null,
    };
    org.agentTypes.push(type);
    this.audit(orgId, actor, 'agent_type.create', type.id, type.name);
    await this.save();
    return type;
  }

  async updateAgentType(orgId, id, input, actor) {
    const type = this.getAgentType(orgId, id);
    if (!type) { const e = new Error('Tipo de agente não encontrado.'); e.status = 404; throw e; }
    const data = validateAgentTypeInput(input, { partial: true });
    Object.assign(type, data, { updatedAt: new Date().toISOString() });
    this.audit(orgId, actor, 'agent_type.update', type.id,
      `${type.name} (ativo=${type.active}, permissões=${type.permissions.join(',')})`);
    await this.save();
    return type;
  }

  async removeAgentType(orgId, id, actor) {
    const org = this.org(orgId);
    const type = this.getAgentType(orgId, id);
    if (!type) { const e = new Error('Tipo de agente não encontrado.'); e.status = 404; throw e; }
    if (type.builtin) {
      const e = new Error('Agente padrão do time não pode ser removido; desative-o se não quiser que ele atue.');
      e.status = 409; throw e;
    }
    org.agentTypes = org.agentTypes.filter((t) => t.id !== id);
    this.audit(orgId, actor, 'agent_type.delete', id, type.name);
    await this.save();
    return type;
  }

  // ----- regras de automação de missões -----
  automationRules(orgId) {
    return { ...this.org(orgId).automationRules };
  }

  async setAutomationRules(orgId, input, actor) {
    const rules = validateAutomationRules(input, this.org(orgId).automationRules);
    this.org(orgId).automationRules = rules;
    this.audit(orgId, actor, 'automation.rules_update', null,
      `enabled=${rules.enabled} publish=${rules.autoApprovePublish} retry=${rules.autoRetry} maxAttemptsPerDay=${rules.maxAttemptsPerDay}`);
    await this.save();
    return rules;
  }

  // ----- automação para negócios (configuração + aprovação humana) -----
  // Aprovar ação NÃO envia: executor de conector é peça separada e
  // provada; até lá a ação aprovada aguarda executor, auditada.
  workspaceSettings(orgId) { return { ...this.org(orgId).workspaceSettings }; }

  async setWorkspaceSettings(orgId, input, actor) {
    const settings = validateWorkspaceSettings(input || {}, this.org(orgId).workspaceSettings);
    this.org(orgId).workspaceSettings = settings;
    this.audit(orgId, actor, 'workspace_settings.update', null,
      `provider=${settings.llmProvider || '-'} model=${settings.llmModel || '-'} budgetMission=${settings.tokenBudgetPerMission} budgetDay=${settings.tokenBudgetPerDay} approval=${settings.requireApprovalForExternalActions}`);
    await this.save();
    return settings;
  }

  listConnectors(orgId) { return this.org(orgId).connectors; }
  listTriggers(orgId) { return this.org(orgId).triggers; }
  listBusinessActions(orgId, status = '') {
    const all = this.org(orgId).businessActions;
    return status ? all.filter((a) => a.status === status) : all;
  }
  businessTemplates() { return BUSINESS_TEMPLATES; }

  async createConnector(orgId, input, actor) {
    const data = validateConnectorInput(input || {});
    const now = new Date().toISOString();
    const record = {
      id: randomUUID(), name: data.name, type: data.type,
      enabled: data.enabled === true, // nasce desligado salvo pedido explícito
      requiresApproval: data.requiresApproval !== false,
      config: data.config || {}, createdAt: now, updatedAt: now,
      createdBy: actor?.email || actor?.type || null,
    };
    this.org(orgId).connectors.push(record);
    this.audit(orgId, actor, 'connector.create', record.id, `${record.type}:${record.name} enabled=${record.enabled}`);
    await this.save();
    return record;
  }

  async updateConnector(orgId, id, input, actor) {
    const record = this.org(orgId).connectors.find((c) => c.id === id);
    if (!record) { const e = new Error('Conector não encontrado.'); e.status = 404; throw e; }
    Object.assign(record, validateConnectorInput(input || {}, { partial: true }),
      { updatedAt: new Date().toISOString() });
    this.audit(orgId, actor, 'connector.update', record.id,
      `${record.type}:${record.name} enabled=${record.enabled} approval=${record.requiresApproval}`);
    await this.save();
    return record;
  }

  async removeConnector(orgId, id, actor) {
    const org = this.org(orgId);
    const record = org.connectors.find((c) => c.id === id);
    if (!record) { const e = new Error('Conector não encontrado.'); e.status = 404; throw e; }
    org.connectors = org.connectors.filter((c) => c.id !== id);
    this.audit(orgId, actor, 'connector.delete', id, `${record.type}:${record.name}`);
    await this.save();
    return record;
  }

  async createTrigger(orgId, input, actor) {
    const data = validateTriggerInput(input || {});
    const now = new Date().toISOString();
    const record = {
      id: randomUUID(), name: data.name, type: data.type,
      event: data.event || '', schedule: data.schedule || '',
      agentTypeId: data.agentTypeId || '', connectorId: data.connectorId || '',
      instructions: data.instructions || '',
      enabled: data.enabled === true, createdAt: now, updatedAt: now,
      createdBy: actor?.email || actor?.type || null,
    };
    this.org(orgId).triggers.push(record);
    this.audit(orgId, actor, 'trigger.create', record.id, `${record.type}:${record.name} enabled=${record.enabled}`);
    await this.save();
    return record;
  }

  async updateTrigger(orgId, id, input, actor) {
    const record = this.org(orgId).triggers.find((t) => t.id === id);
    if (!record) { const e = new Error('Gatilho não encontrado.'); e.status = 404; throw e; }
    Object.assign(record, validateTriggerInput(input || {}, { partial: true }),
      { updatedAt: new Date().toISOString() });
    this.audit(orgId, actor, 'trigger.update', record.id, `${record.type}:${record.name} enabled=${record.enabled}`);
    await this.save();
    return record;
  }

  async removeTrigger(orgId, id, actor) {
    const org = this.org(orgId);
    const record = org.triggers.find((t) => t.id === id);
    if (!record) { const e = new Error('Gatilho não encontrado.'); e.status = 404; throw e; }
    org.triggers = org.triggers.filter((t) => t.id !== id);
    this.audit(orgId, actor, 'trigger.delete', id, `${record.type}:${record.name}`);
    await this.save();
    return record;
  }

  async instantiateTemplate(orgId, templateId, actor) {
    const template = BUSINESS_TEMPLATES.find((t) => t.id === templateId);
    if (!template) { const e = new Error('Template não encontrado.'); e.status = 404; throw e; }
    const connector = await this.createConnector(orgId,
      { ...template.connector, enabled: false, requiresApproval: true }, actor);
    const trigger = await this.createTrigger(orgId,
      { ...template.trigger, connectorId: connector.id, enabled: false }, actor);
    this.audit(orgId, actor, 'business_template.instantiate', template.id, template.name);
    await this.save();
    return { template, connector, trigger };
  }

  async proposeBusinessAction(orgId, input, actor) {
    const data = validateActionInput(input || {});
    if (data.connectorId && !this.org(orgId).connectors.some((c) => c.id === data.connectorId)) {
      const e = new Error('Conector da ação não encontrado neste workspace.'); e.status = 404; throw e;
    }
    const record = {
      id: randomUUID(), ...data, status: 'pending_approval',
      proposedAt: new Date().toISOString(),
      proposedBy: actor?.email || actor?.type || null,
      decidedAt: null, decidedBy: null, decisionNote: '',
    };
    this.org(orgId).businessActions.unshift(record);
    this.org(orgId).businessActions = this.org(orgId).businessActions.slice(0, 500);
    this.audit(orgId, actor, 'business_action.propose', record.id, `${record.type}: ${record.summary}`);
    await this.save();
    return record;
  }

  async decideBusinessAction(orgId, id, decision, actor, note = '') {
    const record = this.org(orgId).businessActions.find((a) => a.id === id);
    if (!record) { const e = new Error('Ação não encontrada.'); e.status = 404; throw e; }
    if (record.status !== 'pending_approval') {
      const e = new Error(`Ação já decidida (${record.status}); decisão não é reaberta.`); e.status = 409; throw e;
    }
    if (!['approve', 'reject', 'cancel'].includes(decision)) throw new Error('Decisão inválida: approve, reject ou cancel.');
    record.status = decision === 'approve' ? 'approved_awaiting_executor'
      : decision === 'reject' ? 'rejected' : 'cancelled';
    record.decidedAt = new Date().toISOString();
    record.decidedBy = actor?.email || actor?.type || null;
    record.decisionNote = String(note || '').slice(0, 500);
    this.audit(orgId, actor, `business_action.${decision}`, record.id,
      `${record.type}: ${record.summary}${decision === 'approve' ? ' (aprovada; nenhum envio feito — aguarda executor provado)' : ''}`);
    await this.save();
    return record;
  }

  // ----- permissões por usuário -----
  permissionsFor(orgId, userId, role) {
    if (role === 'master') return [...USER_PERMISSIONS];
    const custom = this.org(orgId).userPermissions[userId];
    return Array.isArray(custom) ? [...custom] : [...OPERATOR_DEFAULT_PERMISSIONS];
  }

  async setUserPermissions(orgId, userId, permissions, actor) {
    const values = validatePermissionsInput(permissions);
    this.org(orgId).userPermissions[userId] = values;
    this.audit(orgId, actor, 'user_permissions.update', userId, values.join(',') || '(nenhuma)');
    await this.save();
    return values;
  }

  // ----- chaves de API de integração -----
  async createApiKey(orgId, { name, scopes, webhookUrl = '', rateLimitPerMin = 60 }, actor) {
    const cleanName = String(name || '').trim();
    if (!cleanName || cleanName.length > 80) throw new Error('Campo obrigatório: name (até 80 caracteres).');
    const cleanScopes = validateScopesInput(scopes);
    const limit = Math.min(600, Math.max(1, Math.floor(Number(rateLimitPerMin) || 60)));
    // Chave mostrada UMA vez; no estado fica só o hash SHA-256.
    const secret = `strata_live_${randomBytes(32).toString('base64url')}`;
    const record = {
      id: randomUUID(), name: cleanName, prefix: secret.slice(0, 20),
      hash: sha256Hex(secret), scopes: cleanScopes,
      webhookUrl: webhookUrl || '', rateLimitPerMin: limit,
      createdAt: new Date().toISOString(),
      createdBy: actor?.email || actor?.type || null,
      lastUsedAt: null, revokedAt: null,
    };
    this.org(orgId).apiKeys.push(record);
    this.audit(orgId, actor, 'api_key.create', record.id, `${cleanName} (${cleanScopes.join(',')})`);
    await this.save();
    return { record, secret };
  }

  async revokeApiKey(orgId, id, actor) {
    const record = this.org(orgId).apiKeys.find((k) => k.id === id);
    if (!record) { const e = new Error('Chave de API não encontrada.'); e.status = 404; throw e; }
    if (!record.revokedAt) {
      record.revokedAt = new Date().toISOString();
      this.audit(orgId, actor, 'api_key.revoke', record.id, record.name);
      await this.save();
    }
    return record;
  }

  // Resolve uma chave apresentada. Retorna { orgId, record } ou null.
  // Comparação em tempo constante sobre o hash.
  findApiKey(secret) {
    if (!secret || !secret.startsWith('strata_')) return null;
    const hash = sha256Hex(secret);
    for (const [orgId, org] of Object.entries(this.data.orgs)) {
      for (const record of org.apiKeys || []) {
        if (record.revokedAt) continue;
        const a = Buffer.from(hash);
        const b = Buffer.from(record.hash || '');
        if (a.length === b.length && timingSafeEqual(a, b)) return { orgId, record };
      }
    }
    return null;
  }

  publicApiKey(record) {
    const { hash, ...rest } = record;
    return rest;
  }
}

// Rate limit fail-closed por chave (janela deslizante de 60s, em
// memória): se o estado não carregou, a API de integração nega tudo
// em vez de liberar sem controle.
export class RateLimiter {
  constructor() {
    this.buckets = new Map();
  }

  check(key, limitPerMin, now = Date.now()) {
    const windowMs = 60000;
    const bucket = (this.buckets.get(key) || []).filter((at) => now - at < windowMs);
    if (bucket.length >= limitPerMin) {
      this.buckets.set(key, bucket);
      const retryAfterSec = Math.max(1, Math.ceil((bucket[0] + windowMs - now) / 1000));
      return { ok: false, retryAfterSec, remaining: 0 };
    }
    bucket.push(now);
    this.buckets.set(key, bucket);
    return { ok: true, retryAfterSec: 0, remaining: limitPerMin - bucket.length };
  }
}


// Webhook de conclusão: só https público, sem credenciais na URL.
export function validateWebhookUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  const value = String(raw).trim();
  let url;
  try { url = new URL(value); } catch { throw new Error('webhook_url inválido (URL malformada).'); }
  if (url.protocol !== 'https:') throw new Error('webhook_url deve usar https.');
  if (url.username || url.password) throw new Error('webhook_url não pode conter credenciais.');
  if (isPrivateHost(url.hostname)) throw new Error('webhook_url não pode apontar para localhost ou rede privada.');
  return value;
}
