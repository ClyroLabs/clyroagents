// Motor de regras de automação de missões (Strata, pedido do Bruno em
// 19/12/2026): revisão/aprovação/publicação, redisparo, arquivamento e
// escalação humana sem o usuário precisar agir missão a missão.
//
// Princípios (Zero Trust): a automação NUNCA amplia permissão, nunca
// envia mensagem a terceiro, nunca toca segredo/dado sensível e nunca
// publica fora dos critérios abaixo. Qualquer dúvida vira escalação
// humana com motivo claro — falhar fechado, não publicar no escuro.
// Toda decisão é registrada na missão e na auditoria do workspace.

import { containsSecret } from './memory.js';

export const DEFAULT_AUTOMATION_RULES = {
  enabled: true,
  // Revisão automática: missão concluída + verificação do Revisor/QA
  // aprovada + critérios de escopo/segurança → aprova, publica e arquiva.
  autoApprovePublish: true,
  // Regra do Bruno (19/12/2026): concluída com sucesso publica sozinha;
  // construção de ferramenta (front/back) e treinamento QuantumX também
  // deployam automaticamente no destino configurado. Demais categorias
  // publicam no GitHub sem deploy.
  autoDeployToolMissions: true,
  autoDeployTrainingMissions: true,
  deployTarget: 'vercel', // vercel | render | none (destino quando há deploy)
  // Reprovada/falhada sem gargalo humano → redispara com o motivo,
  // respeitando o limite anti-desperdício.
  autoRetry: true,
  maxAttemptsPerDay: 2,
  // Arquiva publicada/rejeitada na hora e encerrada antiga sem ação.
  autoArchive: true,
  archiveAfterDays: 7,
  // Critérios de escopo da publicação automática.
  maxFilesChanged: 30,
  maxDiffLines: 2000,
  requireVerification: true,
  // Orçamento de tokens (0 = sem teto). Estourou: sem redisparo e sem
  // publicação automática; criação nova é cortada no dia estourado.
  tokenBudgetPerMission: 600000,
  tokenBudgetPerDay: 3000000,
  // Escalar = fila de atenção + aviso no WhatsApp (se configurado).
  notifyEscalations: true,
};

const BOOL_KEYS = ['enabled', 'autoApprovePublish', 'autoRetry', 'autoArchive',
  'requireVerification', 'notifyEscalations',
  'autoDeployToolMissions', 'autoDeployTrainingMissions'];
const NUM_LIMITS = {
  maxAttemptsPerDay: [1, 10],
  archiveAfterDays: [1, 365],
  maxFilesChanged: [1, 500],
  maxDiffLines: [10, 100000],
  tokenBudgetPerMission: [0, 100000000],
  tokenBudgetPerDay: [0, 1000000000],
};

// Normaliza regras vindas do painel: só chaves conhecidas, tipos e
// faixas conferidos no servidor (entrada do cliente é dado não confiável).
export function validateAutomationRules(input, current = DEFAULT_AUTOMATION_RULES) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Regras de automação devem ser um objeto.');
  }
  const out = { ...DEFAULT_AUTOMATION_RULES, ...current };
  for (const key of BOOL_KEYS) {
    if (input[key] !== undefined) {
      if (typeof input[key] !== 'boolean') throw new Error(`Regra ${key} deve ser true/false.`);
      out[key] = input[key];
    }
  }
  for (const [key, [min, max]] of Object.entries(NUM_LIMITS)) {
    if (input[key] !== undefined) {
      const v = Math.floor(Number(input[key]));
      if (!Number.isFinite(v) || v < min || v > max) {
        throw new Error(`Regra ${key} fora da faixa permitida (${min}–${max}).`);
      }
      out[key] = v;
    }
  }
  if (input.deployTarget !== undefined) {
    if (!['vercel', 'render', 'none'].includes(input.deployTarget)) {
      throw new Error('Regra deployTarget deve ser "vercel", "render" ou "none".');
    }
    out.deployTarget = input.deployTarget;
  }
  return out;
}

// Caminhos que sempre exigem olho humano antes de publicar: segredo,
// credencial, migração/banco, autenticação/segurança, pagamento e CI.
const SENSITIVE_PATH = /(^|\/)(\.env(\..*)?|.*(credential|secret|password|passwd).*|\.github\/workflows\/.*|.*\.(pem|key|p12|pfx))$|(^|\/)(migrations?|supabase)\/|(^|\/)(auth|security|billing|payments?)(\/|\.|-|_)/i;

// Missão que pede envio a terceiro nunca é automática (regra do Bruno:
// nada sai para terceiros sem o sim explícito dele).
const THIRD_PARTY_SEND = /\b(enviar|envie|mandar|mande|disparar|dispar[ae])\b[^.]{0,60}\b(e-?mail|whatsapp|mensagem|sms)\b|\bsend\b[^.]{0,60}\b(e-?mail|whatsapp|message|sms)\b/i;

// Gargalo que agente não resolve: acesso, credencial, limite do provedor.
const HUMAN_BLOCKER = /permiss[aã]o negada|permission denied|unauthorized|forbidden|\b401\b|\b403\b|token (inv[aá]lido|expirado|ausente)|credencial|acesso (negado|n[aã]o autorizado)|quota|rate.?limit|limite (di[aá]rio|de requisi|do provedor)|insufficient|billing|pagamento|passkey|c[oó]digo de verifica/i;

export function missionTokens(record) {
  return record?.usage?.totalTokens
    || record?.report?.usage?.totalTokens || 0;
}

function sameDay(a, b) {
  return a && b && String(a).slice(0, 10) === String(b).slice(0, 10);
}

// Tentativas de hoje da mesma missão-raiz (a original + redisparos).
export function attemptsToday(missions, record, now = new Date()) {
  const rootId = record.automation?.rootId || record.id;
  const today = now.toISOString();
  return missions.filter((m) => (m.automation?.rootId || m.id) === rootId
    && sameDay(m.createdAt, today)).length;
}

export function tokensToday(missions, orgId, now = new Date()) {
  const today = now.toISOString();
  return missions
    .filter((m) => (m.orgId || 'legacy') === (orgId || 'legacy')
      && sameDay(m.finishedAt || m.createdAt, today))
    .reduce((sum, m) => sum + missionTokens(m), 0);
}

function diffLines(record) {
  if (!record.patch) return null;
  return record.patch.split('\n')
    .filter((l) => (l.startsWith('+') || l.startsWith('-'))
      && !l.startsWith('+++') && !l.startsWith('---')).length;
}


// Categoria da missão (auditável: devolve os sinais que decidiram).
// treinamento-quantumx: repo/missão de QuantumX, CQLM, benchmark/treino.
// ferramenta: construção front/back (arquivos de código de app/API ou
// missão de construir ferramenta/dashboard/painel/app). Resto: geral
// (publica sem deploy). Só documentação nunca vira ferramenta.
const TRAINING_SIGNAL = /quantumx|cqlm|treinamento|benchmark|treinar|modelo qu[aâ]ntico/i;
const TOOL_MISSION = /\b(construir|criar|implementar|desenvolver|ferramenta|dashboard|painel|aplicativo|app|frontend|front-end|backend|back-end|api|interface|site|landing|plataforma|sistema)\b/i;
const TOOL_FILE = /\.(tsx?|jsx?|vue|svelte|css|scss|html|py|go|rs|java|rb|php)$/i;
const TOOL_PATH = /(^|\/)(src|app|components|pages|api|server|backend|frontend|public)\//i;
const DOC_FILE = /\.(md|txt|pdf|docx?)$/i;

export function classifyMission(record) {
  const files = (record?.report?.files_changed || record?.checkpointFiles || []).map(String);
  const text = `${record?.mission || ''} ${record?.repo_url || ''}`;
  const signals = [];
  if (TRAINING_SIGNAL.test(text)) signals.push('missão/repo de QuantumX/treinamento');
  const trainingFiles = files.filter((f) => TRAINING_SIGNAL.test(f));
  if (trainingFiles.length) signals.push(`arquivos de treinamento: ${trainingFiles.slice(0, 3).join(', ')}`);
  if (signals.length) return { category: 'treinamento-quantumx', signals };
  const codeFiles = files.filter((f) => !DOC_FILE.test(f) && (TOOL_FILE.test(f) || TOOL_PATH.test(f)));
  if (codeFiles.length) signals.push(`arquivos front/back: ${codeFiles.slice(0, 3).join(', ')}`);
  if (TOOL_MISSION.test(record?.mission || '') && codeFiles.length) {
    signals.push('missão de construção de ferramenta');
  }
  if (codeFiles.length) return { category: 'ferramenta', signals };
  return { category: 'geral', signals: ['sem sinal de ferramenta front/back nem de treinamento'] };
}

// Deploy automático cabe? Só ferramenta/treinamento, conforme as regras.
export function deployDecision(record, rules) {
  const r = { ...DEFAULT_AUTOMATION_RULES, ...(rules || {}) };
  const { category, signals } = classifyMission(record);
  const wanted = (category === 'ferramenta' && r.autoDeployToolMissions)
    || (category === 'treinamento-quantumx' && r.autoDeployTrainingMissions);
  const deploy = Boolean(wanted && r.deployTarget !== 'none');
  return {
    category, signals, deploy,
    deployTarget: deploy ? r.deployTarget : 'none',
    reason: deploy
      ? `Categoria ${category} (${signals.join('; ')}): publicar e deployar automaticamente em ${r.deployTarget}.`
      : `Categoria ${category} (${signals.join('; ')}): publicar automaticamente, sem deploy.`,
  };
}

// Avalia uma missão encerrada e devolve a decisão automática.
// action: publish | retry | escalate | archive | none
export function evaluateMission(record, { rules, missions = [], now = new Date() } = {}) {
  const r = { ...DEFAULT_AUTOMATION_RULES, ...(rules || {}) };
  const checks = [];
  const check = (name, ok, detail) => { checks.push({ name, ok, detail }); return ok; };
  if (!r.enabled) return { action: 'none', reasons: ['Automação desligada nas regras.'], checks };
  if (!record || ['queued', 'running'].includes(record.status)) {
    return { action: 'none', reasons: ['Missão ainda em andamento.'], checks };
  }
  if (record.archivedAt) return { action: 'none', reasons: ['Missão já arquivada.'], checks };
  if (record.publish?.status === 'published' || record.publish?.status === 'approved-no-changes') {
    return r.autoArchive
      ? { action: 'archive', reasons: ['Já publicada/aprovada: arquivar automaticamente.'], checks }
      : { action: 'none', reasons: ['Já publicada; arquivamento automático desligado.'], checks };
  }
  if (record.review?.decision === 'rejected' && !record.automation?.supersededBy) {
    return r.autoArchive
      ? { action: 'archive', reasons: ['Rejeitada: arquivar automaticamente.'], checks }
      : { action: 'none', reasons: ['Rejeitada; arquivamento automático desligado.'], checks };
  }

  const attempts = attemptsToday(missions.length ? missions : [record], record, now);
  const tokens = missionTokens(record);
  const dayTokens = tokensToday(missions.length ? missions : [record], record.orgId, now);
  const overMissionBudget = r.tokenBudgetPerMission > 0 && tokens > r.tokenBudgetPerMission;
  const overDayBudget = r.tokenBudgetPerDay > 0 && dayTokens > r.tokenBudgetPerDay;
  check('orçamento de tokens da missão', !overMissionBudget,
    `${tokens} tokens${r.tokenBudgetPerMission ? ` (teto ${r.tokenBudgetPerMission})` : ''}`);
  check('orçamento de tokens do dia', !overDayBudget,
    `${dayTokens} tokens hoje${r.tokenBudgetPerDay ? ` (teto ${r.tokenBudgetPerDay})` : ''}`);
  check('tentativas hoje', attempts <= r.maxAttemptsPerDay,
    `${attempts} de ${r.maxAttemptsPerDay} permitidas hoje`);

  const escalate = (category, reason) => ({
    action: 'escalate', category, reasons: [reason], checks, attempts, tokens, dayTokens,
  });
  const retryOrEscalate = (reason) => {
    if (!r.autoRetry) return escalate('revisao', `${reason} Redisparo automático desligado: pendente de revisão humana.`);
    if (overMissionBudget || overDayBudget) {
      return escalate('orcamento', `${reason} Orçamento de tokens estourado: abortado sem gastar mais, pendente de revisão humana.`);
    }
    if (attempts >= r.maxAttemptsPerDay) {
      return escalate('limite-tentativas',
        `${reason} Limite de ${r.maxAttemptsPerDay} tentativa(s) por dia atingido: abortado e pendente de revisão humana.`);
    }
    return { action: 'retry', reasons: [reason], checks, attempts, tokens, dayTokens };
  };

  if (record.status === 'failed' || record.status === 'blocked') {
    const text = `${record.error || ''} ${record.report?.verification?.feedback || ''} ${(record.report?.verification?.blockers || []).join(' ')}`;
    if (HUMAN_BLOCKER.test(text)) {
      return escalate('acesso-ou-limite',
        'Gargalo que os agentes não resolvem (acesso, credencial ou limite do provedor): precisa de intervenção humana, sem redisparo para não desperdiçar tokens.');
    }
    if (record.status === 'blocked' && record.report?.verification
      && record.report.verification.retryable === false) {
      return escalate('revisao',
        `Verificação reprovou sem caminho de reparo automático: ${record.report.verification.feedback || 'sem detalhe'}`);
    }
    return retryOrEscalate(record.status === 'failed'
      ? `Missão falhou (${String(record.error || 'sem detalhe').slice(0, 200)}).`
      : `Verificação reprovou: ${String(record.report?.verification?.feedback || 'sem detalhe').slice(0, 300)}`);
  }

  if (record.status !== 'completed') {
    return { action: 'none', reasons: [`Status ${record.status}: sem ação automática.`], checks };
  }

  // Concluída: critérios de publicação automática, todos obrigatórios.
  if (!r.autoApprovePublish) {
    return escalate('revisao', 'Publicação automática desligada nas regras: aguardando aprovação humana.');
  }
  const verification = record.report?.verification || null;
  if (r.requireVerification) {
    if (!check('verificação do Revisor/QA', Boolean(verification?.passed),
      verification ? (verification.passed ? 'aprovada' : `reprovada: ${verification.feedback || ''}`) : 'ausente')) {
      return verification && verification.retryable
        ? retryOrEscalate(`Verificação reprovou: ${verification.feedback || 'sem detalhe'}`)
        : escalate('revisao', 'Sem verificação aprovada do Revisor/QA: publicação automática negada.');
    }
  }
  const files = record.report?.files_changed || record.checkpointFiles || [];
  if (!check('arquivos alterados', files.length <= r.maxFilesChanged,
    `${files.length} arquivo(s), teto ${r.maxFilesChanged}`)) {
    return escalate('escopo', `Mudança grande demais para publicar sozinha (${files.length} arquivos > ${r.maxFilesChanged}): revisão humana.`);
  }
  const lines = diffLines(record);
  if (lines !== null && !check('tamanho do diff', lines <= r.maxDiffLines,
    `${lines} linhas, teto ${r.maxDiffLines}`)) {
    return escalate('escopo', `Diff grande demais para publicar sozinho (${lines} linhas > ${r.maxDiffLines}): revisão humana.`);
  }
  const sensitive = files.filter((f) => SENSITIVE_PATH.test(String(f)));
  if (!check('caminhos sensíveis', sensitive.length === 0,
    sensitive.length ? sensitive.join(', ') : 'nenhum')) {
    return escalate('sensivel',
      `A missão tocou caminho sensível (${sensitive.join(', ')}): segredo, banco/migração, autenticação, pagamento ou CI sempre passam por humano.`);
  }
  if (!check('segredo no diff/relatório',
    !containsSecret(record.patch || '') && !containsSecret(record.report?.report_text || ''),
    'varredura de padrões de segredo')) {
    return escalate('sensivel', 'Padrão de segredo detectado no diff/relatório: publicação automática negada, revisão humana imediata.');
  }
  if (!check('envio a terceiro', !THIRD_PARTY_SEND.test(record.mission || ''),
    'missão não pede envio externo')) {
    return escalate('terceiro', 'A missão envolve envio a terceiro: nada sai sem o sim explícito do responsável.');
  }
  if (overMissionBudget || overDayBudget) {
    return escalate('orcamento', 'Orçamento de tokens estourado nesta missão/dia: publicação automática pausada para revisão humana.');
  }
  const dd = deployDecision(record, r);
  check('categoria/deploy', true, dd.reason);
  return {
    action: 'publish',
    category: dd.category, deploy: dd.deploy, deployTarget: dd.deployTarget,
    reasons: ['Missão concluída com sucesso, verificação aprovada e critérios de escopo/segurança atendidos: aprovar, publicar e arquivar automaticamente.', dd.reason],
    checks, attempts, tokens, dayTokens,
  };
}

// Arquivamento automático de encerrada antiga sem ação (decidida ou não,
// depois do prazo ela sai da lista; o registro continua consultável).
export function shouldAutoArchive(record, rules, now = new Date()) {
  const r = { ...DEFAULT_AUTOMATION_RULES, ...(rules || {}) };
  if (!r.enabled || !r.autoArchive || !record || record.archivedAt) return false;
  if (!['failed', 'completed', 'blocked', 'cancelled'].includes(record.status)) return false;
  const decided = record.review || record.publish || record.automation?.escalation;
  if (!decided) return false; // pendente de decisão nunca some sozinha
  const ref = record.finishedAt || record.updatedAt || record.createdAt;
  if (!ref) return false;
  return now.getTime() - new Date(ref).getTime() >= r.archiveAfterDays * 86400000;
}
