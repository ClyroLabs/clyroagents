// Status das integrações configuradas NO SERVIDOR (variáveis de ambiente
// do Render) — para o painel mostrar "Connected via server" com honestidade.
//
// Regras:
// - Só booleanos e rótulos curtos. NENHUM segredo, token ou trecho de chave
//   sai daqui (nem prefixo, nem tamanho).
// - Só marca conectado o que a configuração realmente tem. O que o servidor
//   não tem (ex.: Lovable, cuja chave fica nas configurações do painel)
//   volta como connected:false — o painel decide o que mostrar.
// - "Connected via server" é a integração da plataforma (operador do
//   serviço), diferente da conexão pessoal/workspace de cada cliente.

function llmConnectionId(llm) {
  if (!llm) return null;
  if (llm.provider === 'anthropic') return 'claude';
  if (llm.provider === 'openai') return 'openai';
  const base = String(llm.baseUrl || '');
  if (base.includes('groq.com')) return 'groq';
  if (base.includes('generativelanguage.googleapis.com')) return 'gemini';
  if (base.includes('api.x.ai')) return 'xai';
  return null; // provedor genérico: não fingir uma marca conhecida
}

export function buildIntegrationsStatus(config) {
  const publish = (config && config.publish) || {};
  const notify = (config && config.notify) || {};
  const supabase = (config && config.supabase) || {};
  const llmId = llmConnectionId(config && config.llm);

  const integrations = {
    // Push após aprovação (token fine-grained no Render).
    github: {
      connected: Boolean(publish.gitPushToken),
      via: 'server',
      detail: 'Push after approval',
    },
    // Deploy de produção após aprovação.
    vercel: {
      connected: Boolean(publish.vercelToken),
      via: 'server',
      detail: 'Deploy after approval',
    },
    // Notificação de fim de missão (template aprovado é outra etapa;
    // aqui só dizemos que token + número estão configurados).
    whatsapp: {
      connected: Boolean(notify.whatsappToken && notify.whatsappPhoneNumberId),
      via: 'server',
      detail: 'Mission notifications',
    },
    // Persistência das missões (service_role só no servidor).
    supabase: {
      connected: Boolean(supabase.url && supabase.serviceKey),
      via: 'server',
      detail: 'Mission persistence',
    },
    // Chave Lovable vive nas configurações do painel/workspace,
    // não no servidor — nunca marcar como via servidor.
    lovable: { connected: false, via: 'server', detail: '' },
    gitlab: { connected: false, via: 'server', detail: '' },
    render: { connected: false, via: 'server', detail: '' },
  };

  // Motor padrão da plataforma (a chave do ambiente).
  if (llmId) {
    integrations[llmId] = {
      connected: true,
      via: 'server',
      detail: 'Platform default model',
    };
  }

  return { integrations };
}
