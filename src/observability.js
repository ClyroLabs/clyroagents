// Observabilidade mínima de produção (fase 1 — 26/12/2026):
//   - logs estruturados em JSON (uma linha por evento, fácil de filtrar
//     no Render), com redação de campos sensíveis;
//   - registro consultável de erros/falhas recentes (anel em memória,
//     exposto só ao Master do painel em GET /observability);
//   - resumo de saúde para o /health real (estado carregado, missões
//     por status, falhas recentes, uptime).
//
// Nada aqui guarda segredo: chaves/tokens/senhas são redigidos por nome
// de campo e valores longos são truncados.

const SENSITIVE_KEY = /(key|token|secret|password|senha|authorization|credential)/i;
const MAX_FIELD_CHARS = 500;

export function redactFields(fields = {}) {
  const out = {};
  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined) continue;
    if (SENSITIVE_KEY.test(key)) {
      out[key] = '[redigido]';
    } else if (typeof value === 'string') {
      out[key] = value.slice(0, MAX_FIELD_CHARS);
    } else if (value && typeof value === 'object') {
      out[key] = Array.isArray(value)
        ? value.slice(0, 20).map((v) => (typeof v === 'string' ? v.slice(0, MAX_FIELD_CHARS) : v))
        : redactFields(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export function formatLogLine(level, event, fields = {}, now = new Date()) {
  return JSON.stringify({
    ts: now.toISOString(), level, event, ...redactFields(fields),
  });
}

export function createLogger({ sink = console } = {}) {
  const write = (level) => (event, fields = {}) => {
    const line = formatLogLine(level, event, fields);
    if (level === 'error') sink.error(line);
    else if (level === 'warn') sink.warn(line);
    else sink.log(line);
    return line;
  };
  return { info: write('info'), warn: write('warn'), error: write('error') };
}

export const logger = createLogger();

// Anel de erros recentes: consultável, limitado, sem segredos.
export class ErrorLog {
  constructor(limit = 100) {
    this.limit = Math.max(1, limit);
    this.entries = [];
  }

  record(event, fields = {}) {
    const entry = {
      at: new Date().toISOString(), event, ...redactFields(fields),
    };
    this.entries.unshift(entry);
    this.entries = this.entries.slice(0, this.limit);
    return entry;
  }

  list(limit = 50) {
    return this.entries.slice(0, Math.max(1, limit));
  }

  countSince(sinceMs) {
    const cutoff = Date.now() - sinceMs;
    return this.entries.filter((e) => Date.parse(e.at) >= cutoff).length;
  }
}

export const errorLog = new ErrorLog(100);

// Resumo de saúde a partir de fatos do processo (nada inventado).
export function healthSummary({
  version, provider, model, stateLoaded, missionsLoaded,
  missions = [], supabaseConfigured = false, teamKeyConfigured = false,
  startedAtMs = Date.now(), errors = errorLog, nowMs = Date.now(),
} = {}) {
  const byStatus = {};
  for (const m of missions) {
    const status = m?.status || 'desconhecido';
    byStatus[status] = (byStatus[status] || 0) + 1;
  }
  const loaded = Boolean(stateLoaded && missionsLoaded);
  return {
    status: loaded ? 'ok' : 'degraded',
    version, provider, model,
    uptimeSec: Math.max(0, Math.round((nowMs - startedAtMs) / 1000)),
    stateLoaded: Boolean(stateLoaded),
    missionsLoaded: Boolean(missionsLoaded),
    supabaseConfigured: Boolean(supabaseConfigured),
    teamKeyConfigured: Boolean(teamKeyConfigured),
    missions: { total: missions.length, byStatus },
    errorsLastHour: errors.countSince(60 * 60 * 1000),
    features: ['agents-dashboard', 'agent-types-crud', 'user-permissions',
      'api-keys', 'integration-api-v1', 'webhooks', 'persona-copilot',
      'mission-automation', 'observability', 'team-key-scoped', 'business-automation', 'workspace-settings'],
  };
}
