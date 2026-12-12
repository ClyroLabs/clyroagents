// Medição de tokens por chamada LLM / agente / missão.
// Quando o provedor retorna `usage`, usamos o número real; quando não
// retorna, estimamos por caracteres (~4 chars/token) e marcamos
// estimated=true para o dashboard não confundir com medição real.
// Nenhuma chave entra aqui — só provedor, modelo e contagens.

export function estimateTokens(text) {
  const s = typeof text === 'string' ? text : JSON.stringify(text ?? '');
  return Math.max(0, Math.ceil(s.length / 4));
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

// Extrai usage de respostas OpenAI-compatíveis (prompt_tokens/
// completion_tokens ou input_tokens/output_tokens) e Anthropic
// (usage.input_tokens/output_tokens). Retorna null se ausente.
export function extractUsage(data) {
  const u = data && typeof data === 'object' ? data.usage : null;
  if (!u || typeof u !== 'object') return null;
  const prompt = num(u.prompt_tokens) ?? num(u.input_tokens);
  const completion = num(u.completion_tokens) ?? num(u.output_tokens);
  let total = num(u.total_tokens);
  if (prompt === null && completion === null && total === null) return null;
  if (total === null) total = (prompt || 0) + (completion || 0);
  return {
    promptTokens: prompt ?? Math.max(0, total - (completion || 0)),
    completionTokens: completion ?? Math.max(0, total - (prompt || 0)),
    totalTokens: total,
    estimated: false,
  };
}

// Usage de uma chamada: real se o provedor informou; senão estimativa
// marcada a partir do prompt enviado e do texto recebido.
export function callUsage(data, { system = '', messages = [], outputText = '' } = {}) {
  const real = extractUsage(data);
  if (real) return real;
  const promptTokens = estimateTokens(system) +
    (messages || []).reduce((sum, m) => sum + estimateTokens(m && m.content), 0);
  const completionTokens = estimateTokens(outputText);
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    estimated: true,
  };
}

export function emptyUsage() {
  return {
    calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0,
    estimatedCalls: 0, measuredCalls: 0,
  };
}

export function addUsage(acc, usage) {
  if (!usage) return acc;
  acc.calls += 1;
  acc.promptTokens += usage.promptTokens || 0;
  acc.completionTokens += usage.completionTokens || 0;
  acc.totalTokens += usage.totalTokens || 0;
  if (usage.estimated) acc.estimatedCalls += 1; else acc.measuredCalls += 1;
  return acc;
}

// Agrega [{role, calls, promptTokens, ...}] no total da missão.
export function aggregateUsage(byAgent = [], events = []) {
  const total = emptyUsage();
  for (const a of byAgent) {
    total.calls += a.calls || 0;
    total.promptTokens += a.promptTokens || 0;
    total.completionTokens += a.completionTokens || 0;
    total.totalTokens += a.totalTokens || 0;
    total.estimatedCalls += a.estimatedCalls || 0;
    total.measuredCalls += a.measuredCalls || 0;
  }
  return {
    ...total,
    estimated: total.estimatedCalls > 0,
    byAgent: byAgent.map((a) => ({ ...a })),
    events: events.map((e) => ({ ...e })),
  };
}
