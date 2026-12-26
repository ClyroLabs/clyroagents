// Automação para negócios — núcleo configurável, sem envio externo.
//
// Princípio (Zero Trust + aprovação humana): conector/gatilho/template
// são CONFIGURAÇÃO do workspace; ação de negócio nasce como proposta
// pendente e só sai de "pendente" por decisão humana registrada.
// Aprovar NÃO envia nada: marca "approved_awaiting_executor". O envio
// real exige um executor de conector provado (WhatsApp Cloud API,
// e-mail, CRM…) ligado por decisão do dono — até lá, nenhum caminho
// deste módulo fala com terceiro. Configuração nunca guarda segredo:
// chave/token/senha são rejeitados; credencial vive no cofre/conector.

export const CONNECTOR_TYPES = ['whatsapp', 'email', 'crm', 'spreadsheet', 'erp', 'webhook', 'calendar'];
export const TRIGGER_TYPES = ['manual', 'webhook', 'schedule', 'event'];
export const ACTION_TYPES = [
  'message.send', 'email.send', 'crm.update', 'sheet.append',
  'erp.create', 'calendar.create', 'webhook.call', 'document.issue',
];
export const ACTION_STATUSES = [
  'pending_approval', 'approved_awaiting_executor', 'rejected', 'cancelled', 'executed', 'failed',
];

const SECRET_KEY = /(secret|token|password|passwd|api[_-]?key|credential|private|authorization)/i;

export function assertNoSecrets(value, pathName = 'config') {
  if (Array.isArray(value)) { value.forEach((v, i) => assertNoSecrets(v, `${pathName}[${i}]`)); return; }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY.test(k)) {
        throw new Error(`Campo ${pathName}.${k} parece segredo: credencial não é guardada na configuração; use o cofre/conector.`);
      }
      assertNoSecrets(v, `${pathName}.${k}`);
    }
  }
}

const str = (input, key, max, required = false) => {
  if (input[key] === undefined) {
    if (required) throw new Error(`Campo obrigatório: ${key}.`);
    return undefined;
  }
  const v = typeof input[key] === 'string' ? input[key].trim() : '';
  if (required && !v) throw new Error(`Campo obrigatório: ${key}.`);
  if (v.length > max) throw new Error(`Campo ${key} longo demais (máx. ${max}).`);
  return v;
};

export function validateConnectorInput(input = {}, { partial = false } = {}) {
  const out = {};
  const name = str(input, 'name', 80, !partial); if (name !== undefined) out.name = name;
  if (input.type !== undefined || !partial) {
    const type = String(input.type || '').trim().toLowerCase();
    if (!CONNECTOR_TYPES.includes(type)) throw new Error(`Campo type inválido: use ${CONNECTOR_TYPES.join(', ')}.`);
    out.type = type;
  }
  if (input.enabled !== undefined) out.enabled = input.enabled === true;
  // Aprovação humana é o padrão e desligar exige decisão explícita;
  // mesmo desligada, sem executor provado nada é enviado.
  if (input.requiresApproval !== undefined) out.requiresApproval = input.requiresApproval !== false;
  if (input.config !== undefined) {
    if (!input.config || typeof input.config !== 'object' || Array.isArray(input.config)) {
      throw new Error('Campo config deve ser um objeto.');
    }
    assertNoSecrets(input.config);
    const text = JSON.stringify(input.config);
    if (text.length > 4000) throw new Error('Campo config grande demais (máx. 4000 caracteres).');
    out.config = JSON.parse(text);
  }
  return out;
}

export function validateTriggerInput(input = {}, { partial = false } = {}) {
  const out = {};
  const name = str(input, 'name', 80, !partial); if (name !== undefined) out.name = name;
  if (input.type !== undefined || !partial) {
    const type = String(input.type || '').trim().toLowerCase();
    if (!TRIGGER_TYPES.includes(type)) throw new Error(`Campo type inválido: use ${TRIGGER_TYPES.join(', ')}.`);
    out.type = type;
  }
  const event = str(input, 'event', 120); if (event !== undefined) out.event = event;
  const schedule = str(input, 'schedule', 120); if (schedule !== undefined) out.schedule = schedule;
  const agentTypeId = str(input, 'agentTypeId', 120); if (agentTypeId !== undefined) out.agentTypeId = agentTypeId;
  const connectorId = str(input, 'connectorId', 120); if (connectorId !== undefined) out.connectorId = connectorId;
  const instructions = str(input, 'instructions', 4000); if (instructions !== undefined) out.instructions = instructions;
  if (input.enabled !== undefined) out.enabled = input.enabled === true;
  if (!partial && out.type === 'schedule' && !out.schedule) throw new Error('Gatilho schedule exige o campo schedule (ex.: cron ou descrição).');
  if (!partial && out.type === 'event' && !out.event) throw new Error('Gatilho event exige o campo event.');
  return out;
}

export function validateActionInput(input = {}) {
  const type = String(input.type || '').trim().toLowerCase();
  if (!ACTION_TYPES.includes(type)) throw new Error(`Campo type inválido: use ${ACTION_TYPES.join(', ')}.`);
  const summary = str(input, 'summary', 300, true);
  const connectorId = str(input, 'connectorId', 120) || null;
  const payload = input.payload === undefined ? {} : input.payload;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Campo payload deve ser um objeto.');
  assertNoSecrets(payload, 'payload');
  if (JSON.stringify(payload).length > 8000) throw new Error('Campo payload grande demais (máx. 8000 caracteres).');
  return { type, summary, connectorId, payload: JSON.parse(JSON.stringify(payload)) };
}

export const DEFAULT_WORKSPACE_SETTINGS = {
  llmProvider: '', llmModel: '',
  tokenBudgetPerMission: 0, tokenBudgetPerDay: 0, // 0 = sem teto configurado aqui
  maxAttemptsPerDay: 2,
  requireApprovalForExternalActions: true,
  retentionDays: 0, // 0 = retenção não configurada (decisão do dono)
};

export function validateWorkspaceSettings(input = {}, current = DEFAULT_WORKSPACE_SETTINGS) {
  const out = { ...current };
  const provider = str(input, 'llmProvider', 40);
  if (provider !== undefined) {
    if (provider && !['groq', 'gemini', 'openrouter', 'openai', 'anthropic', 'xai', 'custom', 'plataforma'].includes(provider.toLowerCase())) {
      throw new Error('Campo llmProvider inválido.');
    }
    out.llmProvider = provider.toLowerCase();
  }
  const model = str(input, 'llmModel', 200); if (model !== undefined) out.llmModel = model;
  const num = (key, min, max) => {
    if (input[key] === undefined) return;
    const v = Math.floor(Number(input[key]));
    if (!Number.isFinite(v) || v < min || v > max) throw new Error(`Campo ${key} deve ser inteiro entre ${min} e ${max}.`);
    out[key] = v;
  };
  num('tokenBudgetPerMission', 0, 100_000_000);
  num('tokenBudgetPerDay', 0, 1_000_000_000);
  num('maxAttemptsPerDay', 0, 10);
  num('retentionDays', 0, 3650);
  if (input.requireApprovalForExternalActions !== undefined) {
    out.requireApprovalForExternalActions = input.requireApprovalForExternalActions !== false;
  }
  return out;
}

// Templates prontos por caso de uso. Instanciar cria conector+gatilho
// DESLIGADOS e com aprovação humana: template nunca liga envio sozinho.
export const BUSINESS_TEMPLATES = [
  {
    id: 'atendimento-whatsapp', name: 'Atendimento WhatsApp com aprovação',
    area: 'atendimento',
    description: 'Agente prepara a resposta e um humano aprova antes de qualquer envio.',
    connector: { type: 'whatsapp', name: 'WhatsApp de atendimento' },
    trigger: { type: 'event', event: 'message.received', name: 'Nova mensagem recebida',
      instructions: 'Leia a conversa, prepare uma resposta curta e proponha como ação pendente de aprovação. Nunca envie direto.' },
    actionType: 'message.send',
  },
  {
    id: 'followup-comercial', name: 'Follow-up comercial com aprovação',
    area: 'comercial',
    description: 'Lead novo gera rascunho de abordagem para aprovação humana.',
    connector: { type: 'crm', name: 'CRM comercial' },
    trigger: { type: 'event', event: 'lead.created', name: 'Novo lead',
      instructions: 'Resuma o lead, prepare a primeira abordagem e proponha como ação pendente. Lead já abordado nunca é reabordado sem aprovação.' },
    actionType: 'crm.update',
  },
  {
    id: 'cobranca-lembrete', name: 'Lembrete de cobrança com aprovação',
    area: 'financeiro',
    description: 'Vencimento próximo gera lembrete para revisão humana antes do envio.',
    connector: { type: 'email', name: 'E-mail financeiro' },
    trigger: { type: 'schedule', schedule: 'dias úteis 09:00', name: 'Varredura de vencimentos',
      instructions: 'Liste vencimentos próximos, prepare lembretes educados e proponha cada um como ação pendente de aprovação.' },
    actionType: 'email.send',
  },
  {
    id: 'relatorio-planilha', name: 'Relatório recorrente em planilha',
    area: 'operacao',
    description: 'Resumo periódico preparado pelo agente e conferido antes de gravar.',
    connector: { type: 'spreadsheet', name: 'Planilha de relatórios' },
    trigger: { type: 'schedule', schedule: 'segunda 08:00', name: 'Relatório semanal',
      instructions: 'Monte o resumo da semana e proponha a gravação como ação pendente de aprovação.' },
    actionType: 'sheet.append',
  },
];
