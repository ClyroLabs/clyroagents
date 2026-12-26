// Configuração do serviço — tudo por variáveis de ambiente. Nenhuma chave no código.
//
// Provedores de LLM suportados (o serviço usa UM deles, nesta ordem quando
// LLM_PROVIDER=auto, que é o padrão):
//   1) OpenAI-compatível genérico (recomendado: Groq gratuito)
//      LLM_BASE_URL + LLM_API_KEY + LLM_MODEL
//   2) Anthropic nativo: ANTHROPIC_API_KEY (+ ANTHROPIC_MODEL)
//   3) OpenAI nativo: OPENAI_API_KEY (+ OPENAI_MODEL)
//
// Se nenhum estiver configurado, o serviço recusa iniciar (ver assertLlmConfig).

export const GROQ_DEFAULT_BASE_URL = 'https://api.groq.com/openai/v1';
export const GROQ_DEFAULT_MODEL = 'openai/gpt-oss-120b';
export const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-4-20250514';
export const OPENAI_DEFAULT_MODEL = 'gpt-4o';

export function missingLlmMessage() {
  return [
    'Nenhuma chave de LLM configurada — o serviço não pode iniciar.',
    '',
    'Configure UMA das opções abaixo (variáveis de ambiente, nunca no código):',
    '',
    '  1) Gratuito, compatível com OpenAI (recomendado: Groq — plano gratuito',
    '     permanente, sem cartão; crie a chave em https://console.groq.com):',
    '       LLM_BASE_URL=https://api.groq.com/openai/v1',
    '       LLM_API_KEY=<sua chave do Groq>',
    '       LLM_MODEL=openai/gpt-oss-120b   (ou qwen/qwen3-32b)',
    '',
    '     Outras bases compatíveis com OpenAI:',
    '       Gemini (Google AI Studio): LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/',
    '                                 LLM_MODEL=gemini-3.8-flash',
    '       OpenRouter:               LLM_BASE_URL=https://openrouter.ai/api/v1',
    '                                 LLM_MODEL=<modelo>:free (ex.: openrouter/free)',
    '',
    '  2) Anthropic nativo:',
    '       ANTHROPIC_API_KEY=<sua chave>  (modelo opcional: ANTHROPIC_MODEL)',
    '',
    '  3) OpenAI nativo:',
    '       OPENAI_API_KEY=<sua chave>     (modelo opcional: OPENAI_MODEL)',
    '',
    'No Render, as chaves vão em Environment Variables do serviço.',
  ].join('\n');
}

// Resolve qual provedor de LLM usar. Lança Error com mensagem clara se faltar config.
export function resolveLlmConfig(env = process.env) {
  const provider = String(env.LLM_PROVIDER || 'auto').toLowerCase();

  if (provider === 'auto') {
    if (env.LLM_API_KEY) {
      return {
        provider: 'openai-compatible',
        baseUrl: env.LLM_BASE_URL || GROQ_DEFAULT_BASE_URL,
        apiKey: env.LLM_API_KEY,
        model: env.LLM_MODEL || GROQ_DEFAULT_MODEL,
      };
    }
    if (env.ANTHROPIC_API_KEY) {
      return {
        provider: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: env.ANTHROPIC_API_KEY,
        model: env.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL,
      };
    }
    if (env.OPENAI_API_KEY) {
      return {
        provider: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: env.OPENAI_API_KEY,
        model: env.OPENAI_MODEL || OPENAI_DEFAULT_MODEL,
      };
    }
    throw new Error(missingLlmMessage());
  }

  if (provider === 'openai-compatible') {
    if (!env.LLM_API_KEY) {
      throw new Error(
        'LLM_PROVIDER=openai-compatible exige LLM_API_KEY.\n' + missingLlmMessage(),
      );
    }
    return {
      provider: 'openai-compatible',
      baseUrl: env.LLM_BASE_URL || GROQ_DEFAULT_BASE_URL,
      apiKey: env.LLM_API_KEY,
      model: env.LLM_MODEL || GROQ_DEFAULT_MODEL,
    };
  }

  if (provider === 'anthropic') {
    if (!env.ANTHROPIC_API_KEY) {
      throw new Error('LLM_PROVIDER=anthropic exige ANTHROPIC_API_KEY.\n' + missingLlmMessage());
    }
    return {
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.ANTHROPIC_MODEL || ANTHROPIC_DEFAULT_MODEL,
    };
  }

  if (provider === 'openai') {
    if (!env.OPENAI_API_KEY) {
      throw new Error('LLM_PROVIDER=openai exige OPENAI_API_KEY.\n' + missingLlmMessage());
    }
    return {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: env.OPENAI_API_KEY,
      model: env.OPENAI_MODEL || OPENAI_DEFAULT_MODEL,
    };
  }

  throw new Error(
    `LLM_PROVIDER inválido: "${provider}" (use auto, openai-compatible, anthropic ou openai).\n` +
      missingLlmMessage(),
  );
}

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function loadConfig(env = process.env) {
  const llm = resolveLlmConfig(env);
  return {
    port: Number(env.PORT || 3000),
    host: env.HOST || '0.0.0.0',
    llm,
    teamApiKey: env.TEAM_API_KEY || '',
    // Organização legada (missões sem orgId, pré multi-tenant): só o
    // Master dela — ou o dono legado por e-mail — vê essas missões.
    legacyOrgId: env.LEGACY_ORG_ID || '',
    legacyOwnerEmails: (env.LEGACY_OWNER_EMAILS || 'brunomarsicano@clyrolabs.tech')
      .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean),
    // Persistência das missões no Supabase do painel (opcional, recomendado):
    // sem isso a lista vive só no disco temporário do Render e some em
    // reinício/deploy. SUPABASE_SERVICE_KEY é a service_role do projeto
    // painel-time-agentico — fica só no Render, nunca no painel/chat.
    supabase: {
      url: (env.SUPABASE_URL || '').replace(/\/$/, ''),
      serviceKey: env.SUPABASE_SERVICE_KEY || '',
    },
    maxAgentSteps: Number(env.MAX_AGENT_STEPS || 50),
    // Sandbox/limites de execução (fase 1): teto de tempo por missão
    // (padrão 4h; 0 desliga) e por comando de shell/git do agente
    // (padrão 120s). Modo aberto de desenvolvimento só com opt-in.
    missionTimeoutMs: env.MISSION_TIMEOUT_MS === undefined
      ? 4 * 60 * 60 * 1000 : Math.max(0, Number(env.MISSION_TIMEOUT_MS) || 0),
    execTimeoutMs: Math.max(1000, Number(env.EXEC_TIMEOUT_MS || 120000) || 120000),
    allowOpenDev: String(env.ALLOW_OPEN_DEV || '').toLowerCase() === 'true',
    dataDir: env.DATA_DIR || new URL('./data', import.meta.url).pathname,
    gitUserName: env.GIT_USER_NAME || 'Time Agêntico Clyro',
    gitUserEmail: env.GIT_USER_EMAIL || 'time@clyro.local',
    allowLocalRepos: env.ALLOW_LOCAL_REPOS === 'true',
    // Notificação por WhatsApp ao fim da missão (opcional; ver src/notify.js).
    // Sem as três primeiras variáveis, a notificação fica desligada.
    notify: {
      whatsappToken: env.WHATSAPP_TOKEN || '',
      whatsappPhoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID || '',
      whatsappTo: (env.NOTIFY_WHATSAPP_TO || '').replace(/\D/g, ''),
      whatsappTemplate: env.NOTIFY_WHATSAPP_TEMPLATE || '',
      whatsappTemplateLang: env.NOTIFY_WHATSAPP_TEMPLATE_LANG || 'pt_BR',
    },
    // Permite trocar as regras do time por variável de ambiente; sem ela, valem
    // as regras originais definidas pelo Bruno (ver team.js DEFAULT_RULES).
    rulesOverride: env.TEAM_RULES || '',
    // Publicação após aprovação no painel (ver src/publish.js e o README).
    // Sem GIT_PUSH_TOKEN não há push; sem VERCEL_TOKEN o push acontece e
    // o deploy é pulado com o motivo registrado na missão.
    publish: {
      gitPushToken: env.GIT_PUSH_TOKEN || '',
      vercelToken: env.VERCEL_TOKEN || '',
      vercelTeamId: env.VERCEL_TEAM_ID || '',
      // Mapa opcional repositório → projeto Vercel, em JSON:
      // VERCEL_PROJECTS={"ClyroLabs/clyromed":"clyromed"}
      // Sem mapa, o projeto tem o mesmo nome do repositório.
      vercelProjects: parseJsonObject(env.VERCEL_PROJECTS),
      // Deploy automático no Render (missões de ferramenta/treinamento
      // quando deployTarget=render): RENDER_API_KEY + mapa repo→serviceId
      // RENDER_SERVICES={"ClyroLabs/clyroagents":"srv-..."}.
      renderApiKey: env.RENDER_API_KEY || '',
      renderServices: parseJsonObject(env.RENDER_SERVICES),
    },
  };
}

// ----- LLM do cliente por missão (Strata AI) -----
// O painel pode enviar, em POST /missions, um objeto llm opcional com a
// chave do próprio cliente: { provider, base_url?, api_key, model? }.
// Vale só para aquela missão; a chave NUNCA é persistida (nem no registro
// da missão, nem no Supabase, nem em relatório/log). Sem llm, vale o
// provedor do ambiente (config.llm), como sempre.
export const MISSION_LLM_PROVIDERS = {
  groq: { provider: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b' },
  gemini: { provider: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' },
  openrouter: { provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free' },
  openai: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
  anthropic: { provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' },
  xai: { provider: 'openai-compatible', baseUrl: 'https://api.x.ai/v1', model: 'grok-4' },
  custom: { provider: 'openai-compatible', baseUrl: '', model: '' },
};

export function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

// Valida e normaliza o llm da missão. Retorna null se ausente; lança Error
// com mensagem clara (sem a chave) se inválido.
export function resolveMissionLlm(input) {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Campo llm inválido: esperado objeto { provider, base_url?, api_key, model? }.');
  }
  const key = String(input.provider || 'custom').toLowerCase().trim();
  const preset = MISSION_LLM_PROVIDERS[key];
  if (!preset) {
    throw new Error('Campo llm.provider inválido: use groq, gemini, openrouter, openai, anthropic, xai ou custom.');
  }
  const apiKey = typeof input.api_key === 'string' ? input.api_key.trim() : '';
  if (!apiKey || apiKey.length > 500) {
    throw new Error('Campo llm.api_key obrigatório (a chave do provedor escolhido).');
  }
  const model = (typeof input.model === 'string' && input.model.trim()) || preset.model;
  if (!model || model.length > 200) {
    throw new Error('Campo llm.model obrigatório para este provedor.');
  }
  let baseUrl = (typeof input.base_url === 'string' && input.base_url.trim()) || preset.baseUrl;
  if (preset.provider === 'anthropic') baseUrl = 'https://api.anthropic.com';
  if (!baseUrl) throw new Error('Campo llm.base_url obrigatório para provedor personalizado.');
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error('Campo llm.base_url inválido (URL malformada).'); }
  if (url.protocol !== 'https:') throw new Error('Campo llm.base_url deve usar https.');
  if (url.username || url.password) throw new Error('Campo llm.base_url não pode conter credenciais.');
  if (isPrivateHost(url.hostname)) {
    throw new Error('Campo llm.base_url não pode apontar para localhost ou rede privada.');
  }
  return {
    provider: preset.provider,
    providerKey: key,
    baseUrl: baseUrl.replace(/\/$/, ''),
    apiKey,
    model,
  };
}

// Remove ocorrências da chave de qualquer texto (erros do provedor, logs).
export function sanitizeSecret(text, secret) {
  const s = String(text == null ? '' : text);
  if (!secret) return s;
  return s.split(secret).join('[chave omitida]');
}

// Cadeia de motores para alternância automática (fallback): o painel pode
// enviar llm_chain = [llm, llm, ...] (principal primeiro). Cada item passa
// pela mesma validação de resolveMissionLlm. Retorna [] se ausente.
export function resolveMissionLlmChain(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new Error('Campo llm_chain inválido: esperado lista de motores.');
  }
  if (input.length > 7) {
    throw new Error('Campo llm_chain: máximo de 7 motores na cadeia.');
  }
  return input.map((item) => resolveMissionLlm(item));
}

// Remove várias chaves de um texto (cadeia inteira).
export function sanitizeSecrets(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const secret of secrets || []) {
    if (secret) out = out.split(secret).join('[chave omitida]');
  }
  return out;
}
