// Registro de ferramentas além de código — Fase D tangível (26/12/2026).
//
// Catálogo configurável por workspace, com permissão por agente:
//   - ferramenta LOCAL segura (sem rede): nasce ligada, implementada e
//     testada aqui — resumo extrativo de documento e calculadora;
//   - ferramenta EXTERNA (busca web, webhook): nasce DESLIGADA, exige
//     permissão própria do agente e NÃO está implementada — ligar a
//     configuração não habilita rede livre; executar continua negado
//     (fail-closed) até haver implementação provada e decisão do dono.
// Permissão por agente = ferramenta ligada no workspace E (allowlist
// de agentes vazia ou contendo o agente) E agente com a permissão
// exigida. Sem contexto de agente (usuário do painel), só ferramenta
// local segura roda.

export const TOOL_CATALOG = [
  {
    id: 'document_summary', name: 'Resumo de documento (local)',
    kind: 'local', implemented: true, defaultEnabled: true,
    requiredPermission: 'repo:read',
    description: 'Resumo extrativo determinístico de um texto/documento fornecido, sem rede e sem LLM.',
  },
  {
    id: 'calculator', name: 'Calculadora (local)',
    kind: 'local', implemented: true, defaultEnabled: true,
    requiredPermission: null,
    description: 'Aritmética segura (+ - * / % parênteses) com parser próprio, sem eval e sem rede.',
  },
  {
    id: 'web_search', name: 'Busca web (externa)',
    kind: 'external', implemented: false, defaultEnabled: false,
    requiredPermission: 'tools:web',
    description: 'Busca na web como ferramenta do agente. Nasce desligada e sem implementação: rede livre não é habilitada por configuração.',
  },
  {
    id: 'http_webhook', name: 'Chamada webhook (externa)',
    kind: 'external', implemented: false, defaultEnabled: false,
    requiredPermission: 'tools:webhook',
    description: 'Chamada HTTP a serviço externo. Nasce desligada e sem implementação; envio a terceiro exige canal provado e aprovação.',
  },
];

export function ensureToolCollections(org) {
  if (!org.toolSettings || typeof org.toolSettings !== 'object') org.toolSettings = {};
  return org;
}

export function toolConfig(org, toolId) {
  ensureToolCollections(org);
  const tool = TOOL_CATALOG.find((t) => t.id === toolId);
  if (!tool) return null;
  const saved = org.toolSettings[toolId] || {};
  return {
    ...tool,
    enabled: saved.enabled === undefined ? tool.defaultEnabled : saved.enabled === true,
    allowedAgentTypes: Array.isArray(saved.allowedAgentTypes) ? saved.allowedAgentTypes : [],
    updatedAt: saved.updatedAt || null,
    updatedBy: saved.updatedBy || null,
  };
}

export function listTools(org) {
  return TOOL_CATALOG.map((t) => toolConfig(org, t.id));
}

export function setToolConfig(org, toolId, input = {}, actor = null, now = new Date()) {
  ensureToolCollections(org);
  const tool = TOOL_CATALOG.find((t) => t.id === toolId);
  if (!tool) {
    const e = new Error('Ferramenta não encontrada no catálogo.');
    e.status = 404; throw e;
  }
  const current = toolConfig(org, toolId);
  const next = {
    enabled: current.enabled,
    allowedAgentTypes: current.allowedAgentTypes,
  };
  if (input.enabled !== undefined) next.enabled = input.enabled === true;
  if (input.allowedAgentTypes !== undefined) {
    if (!Array.isArray(input.allowedAgentTypes)) {
      throw new Error('Campo allowedAgentTypes deve ser uma lista de ids de agente.');
    }
    next.allowedAgentTypes = [...new Set(input.allowedAgentTypes
      .map((v) => String(v).trim()).filter(Boolean))].slice(0, 100);
  }
  next.updatedAt = now.toISOString();
  next.updatedBy = actor?.email || actor?.type || null;
  org.toolSettings[toolId] = next;
  return toolConfig(org, toolId);
}

// O agente pode usar a ferramenta? Retorna { allowed, reason }.
export function canAgentUseTool(org, toolId, agentType = null) {
  const config = toolConfig(org, toolId);
  if (!config) return { allowed: false, reason: 'tool_not_found' };
  if (!config.enabled) return { allowed: false, reason: 'tool_disabled' };
  if (!config.implemented) return { allowed: false, reason: 'tool_not_implemented' };
  if (agentType) {
    if (config.allowedAgentTypes.length
      && !config.allowedAgentTypes.includes(agentType.id)) {
      return { allowed: false, reason: 'agent_not_in_allowlist' };
    }
    if (config.requiredPermission
      && !(agentType.permissions || []).includes(config.requiredPermission)) {
      return { allowed: false, reason: 'agent_missing_permission' };
    }
  } else if (config.kind !== 'local') {
    return { allowed: false, reason: 'external_requires_agent_context' };
  }
  return { allowed: true, reason: null };
}

// ---------- ferramenta local: resumo extrativo ----------

const SUMMARY_STOP = new Set(['a', 'o', 'e', 'de', 'da', 'do', 'em', 'no', 'na', 'um', 'uma', 'para', 'por', 'com', 'que', 'se', 'the', 'and', 'for', 'with']);

export function summarizeDocument(text, { maxSentences = 3 } = {}) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('Campo obrigatório: text (documento a resumir).');
  if (raw.length > 20000) throw new Error('Documento grande demais (máx. 20000 caracteres).');
  const sentences = raw.replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim()).filter((s) => s.length >= 10);
  const words = raw.toLowerCase().split(/[^a-zà-ÿ0-9]+/).filter(Boolean);
  const freq = new Map();
  for (const w of words) {
    if (w.length < 3 || SUMMARY_STOP.has(w)) continue;
    freq.set(w, (freq.get(w) || 0) + 1);
  }
  const limit = Math.max(1, Math.min(10, Math.floor(Number(maxSentences) || 3)));
  const scored = sentences.map((sentence, index) => {
    const terms = sentence.toLowerCase().split(/[^a-zà-ÿ0-9]+/).filter(Boolean);
    const score = terms.reduce((sum, w) => sum + (freq.get(w) || 0), 0)
      / Math.max(1, terms.length);
    return { sentence, index, score };
  });
  const chosen = [...scored].sort((a, b) => b.score - a.score)
    .slice(0, limit).sort((a, b) => a.index - b.index);
  return {
    summary: chosen.map((c) => c.sentence).join(' '),
    sentencesTotal: sentences.length,
    sentencesUsed: chosen.length,
    words: words.length,
    readingMinutes: Math.max(1, Math.round(words.length / 200)),
  };
}

// ---------- ferramenta local: calculadora sem eval ----------

export function calculate(expression) {
  const src = String(expression || '').trim();
  if (!src) throw new Error('Campo obrigatório: expression.');
  if (src.length > 200) throw new Error('Expressão longa demais (máx. 200).');
  if (!/^[0-9+\-*/%().\s]+$/.test(src)) {
    throw new Error('Expressão inválida: só números e + - * / % ( ).');
  }
  let pos = 0;
  const peek = () => src[pos];
  const skip = () => { while (src[pos] === ' ') pos += 1; };
  function parseExpr() {
    let value = parseTerm();
    for (;;) {
      skip();
      if (peek() === '+') { pos += 1; value += parseTerm(); }
      else if (peek() === '-') { pos += 1; value -= parseTerm(); }
      else return value;
    }
  }
  function parseTerm() {
    let value = parseFactor();
    for (;;) {
      skip();
      if (peek() === '*') { pos += 1; value *= parseFactor(); }
      else if (peek() === '/') {
        pos += 1; const divisor = parseFactor();
        if (divisor === 0) throw new Error('Divisão por zero.');
        value /= divisor;
      } else if (peek() === '%') {
        pos += 1; const divisor = parseFactor();
        if (divisor === 0) throw new Error('Divisão por zero.');
        value %= divisor;
      } else return value;
    }
  }
  function parseFactor() {
    skip();
    if (peek() === '-') { pos += 1; return -parseFactor(); }
    if (peek() === '+') { pos += 1; return parseFactor(); }
    if (peek() === '(') {
      pos += 1;
      const value = parseExpr();
      skip();
      if (peek() !== ')') throw new Error('Expressão inválida: parêntese não fechado.');
      pos += 1;
      return value;
    }
    const match = /^\d+(?:\.\d+)?/.exec(src.slice(pos));
    if (!match) throw new Error(`Expressão inválida perto de "${src.slice(pos, pos + 10)}".`);
    pos += match[0].length;
    return Number(match[0]);
  }
  const result = parseExpr();
  skip();
  if (pos < src.length) throw new Error('Expressão inválida: sobrou texto no fim.');
  if (!Number.isFinite(result)) throw new Error('Resultado não é um número finito.');
  return { expression: src, result: Math.round(result * 1e10) / 1e10 };
}

// Executa a ferramenta se permitida; senão lança com status/reason.
export function runTool(org, toolId, input = {}, { agentType = null } = {}) {
  const gate = canAgentUseTool(org, toolId, agentType);
  if (!gate.allowed) {
    const labels = {
      tool_not_found: 'Ferramenta não encontrada no catálogo.',
      tool_disabled: 'Ferramenta desligada neste workspace.',
      tool_not_implemented: 'Ferramenta externa sem implementação provada: rede livre não é habilitada por configuração.',
      agent_not_in_allowlist: 'Agente fora da lista permitida desta ferramenta.',
      agent_missing_permission: 'Agente sem a permissão exigida por esta ferramenta.',
      external_requires_agent_context: 'Ferramenta externa exige contexto de agente com permissão.',
    };
    const e = new Error(labels[gate.reason] || 'Ferramenta não permitida.');
    e.status = gate.reason === 'tool_not_found' ? 404
      : gate.reason === 'tool_not_implemented' ? 501 : 403;
    e.reason = gate.reason;
    throw e;
  }
  if (toolId === 'document_summary') {
    return { tool: toolId, ...summarizeDocument(input.text, { maxSentences: input.maxSentences }) };
  }
  if (toolId === 'calculator') {
    return { tool: toolId, ...calculate(input.expression) };
  }
  const e = new Error('Ferramenta sem executor local.');
  e.status = 501; throw e;
}
