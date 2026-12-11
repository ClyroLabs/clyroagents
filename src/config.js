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
    '                                 LLM_MODEL=gemini-2.5-flash',
    '       OpenRouter:               LLM_BASE_URL=https://openrouter.ai/api/v1',
    '                                 LLM_MODEL=<modelo>:free (ex.: meta-llama/llama-3.3-70b-instruct:free)',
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
    // Persistência das missões no Supabase do painel (opcional, recomendado):
    // sem isso a lista vive só no disco temporário do Render e some em
    // reinício/deploy. SUPABASE_SERVICE_KEY é a service_role do projeto
    // painel-time-agentico — fica só no Render, nunca no painel/chat.
    supabase: {
      url: (env.SUPABASE_URL || '').replace(/\/$/, ''),
      serviceKey: env.SUPABASE_SERVICE_KEY || '',
    },
    maxAgentSteps: Number(env.MAX_AGENT_STEPS || 50),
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
    },
  };
}
