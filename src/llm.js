// Cliente de LLM — uma interface única `chat()` para os 3 caminhos:
//   - openai-compatible: qualquer endpoint /chat/completions (Groq, Gemini via
//     endpoint OpenAI, OpenRouter, OpenAI, local, ...)
//   - anthropic: API nativa de Messages
//   - openai: API nativa de Chat Completions (mesmo protocolo do genérico)
//
// A chave nunca aparece em logs ou mensagens de erro.

import { callUsage } from './usage.js';
import { logger } from './observability.js';

const FETCH_TIMEOUT_MS = 300000; // 5 min por chamada

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

// Tempo sugerido pelo provedor num 429: header Retry-After (segundos ou
// data) ou o "try again in ..." do corpo (formatos da Groq: "8.61s",
// "1m30s", "500ms"). Retorna ms ou 0 se não houver sugestão.
export function parseRetryAfterMs(text, headers) {
  const header = headers && typeof headers.get === 'function'
    ? headers.get('retry-after')
    : null;
  if (header) {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) return Math.ceil(secs * 1000);
    const when = Date.parse(header);
    if (Number.isFinite(when)) return Math.max(0, when - Date.now());
  }
  const m = /try again in (?:(\d+)m)?([\d.]+)(ms|s)\b/i.exec(text || '');
  if (m) {
    const minutes = m[1] ? Number(m[1]) * 60000 : 0;
    const rest = m[3].toLowerCase() === 'ms'
      ? Math.ceil(parseFloat(m[2]))
      : Math.ceil(parseFloat(m[2]) * 1000);
    return minutes + rest;
  }
  return 0;
}

// Espera antes de tentar de novo. No 429 (limite do plano gratuito, ex.:
// Groq 8 mil tokens/min), respeita o tempo sugerido pelo provedor (+1s de
// folga e jitter para dessincronizar os engenheiros em paralelo) e cresce
// a espera — senão a missão morre no limite da janela de 1 minuto.
function retryDelayMs(status, text, attempt, headers) {
  if (status === 429) {
    const suggested = parseRetryAfterMs(text, headers);
    const base = suggested
      ? suggested + 1000
      : Math.min(60000, 10000 * attempt);
    return Math.min(90000, base) + Math.floor(Math.random() * 1000);
  }
  return 2000 * attempt;
}

// --- Ritmo (pacing) por balde de rate limit -------------------------------
// A Groq gratuita limita ~8 mil tokens/min por organização/modelo. Sem
// ritmo, os 3 engenheiros em paralelo disparam juntos, estouram a janela
// e todos recebem 429. Aqui as chamadas ao mesmo balde (baseUrl+modelo+
// chave) são serializadas e espaçadas por uma janela deslizante de tokens
// estimados (prompt + folga de saída). Só vale para a Groq; outros
// provedores seguem sem ritmo. LLM_TPM_BUDGET / LLM_TPM_WINDOW_MS ajustam
// (testes usam janela curta).
const pacingBuckets = new Map();

export function _resetPacingForTests() {
  pacingBuckets.clear();
}

function bucketKey(llm) {
  // Hash simples da chave: o balde é por organização, sem guardar a chave.
  let h = 0;
  const key = String(llm.apiKey || '');
  for (let i = 0; i < key.length; i += 1) h = ((h << 5) - h + key.charCodeAt(i)) | 0;
  return `${llm.baseUrl || llm.provider}|${llm.model}|${h}`;
}

function estimateTokens(system, messages) {
  const chars = String(system || '').length
    + (messages || []).reduce((sum, m) => sum + String(m.content || '').length, 0);
  return Math.ceil(chars / 4) + 800; // prompt + folga de saída
}

async function withPacing(llm, system, messages, fn) {
  if (!/groq\.com/i.test(llm.baseUrl || '')) return fn();
  const budget = Number(process.env.LLM_TPM_BUDGET) || 7000;
  const windowMs = Number(process.env.LLM_TPM_WINDOW_MS) || 60000;
  const key = bucketKey(llm);
  let bucket = pacingBuckets.get(key);
  if (!bucket) {
    bucket = { queue: Promise.resolve(), reservations: [] };
    pacingBuckets.set(key, bucket);
  }
  const est = estimateTokens(system, messages);
  const run = async () => {
    for (;;) {
      const now = Date.now();
      bucket.reservations = bucket.reservations.filter((r) => now - r.at < windowMs);
      const used = bucket.reservations.reduce((sum, r) => sum + r.tokens, 0);
      // Chamada maior que o orçamento inteiro vai sozinha (janela vazia);
      // o corte de contexto abaixo mantém o prompt dentro do limite.
      if (!bucket.reservations.length || used + est <= budget) break;
      const oldest = bucket.reservations[0];
      await sleep(Math.max(250, windowMs - (now - oldest.at) + 250));
    }
    bucket.reservations.push({ at: Date.now(), tokens: est });
    return fn();
  };
  const result = bucket.queue.then(run, run);
  bucket.queue = result.then(() => {}, () => {});
  return result;
}

// Corte de contexto para baldes apertados (Groq gratuita, TPM 8000): um
// prompt acima do limite nunca passa, nem esperando. Mantém system + a
// primeira mensagem (a missão) + as trocas mais recentes que couberem em
// ~24 mil chars (~6 mil tokens), com marcador do corte.
const CUT_MARK = '\n[...cortado pelo sistema para caber no limite de tokens/min do provedor...]';
function truncateContent(content, maxChars) {
  const text = String(content || '');
  if (text.length <= maxChars) return text;
  if (maxChars <= CUT_MARK.length + 200) return text.slice(0, Math.max(0, maxChars));
  // Mantém início (instrução/contexto) e fim (resultado mais recente).
  const keep = maxChars - CUT_MARK.length;
  const head = Math.floor(keep * 0.4);
  return text.slice(0, head) + CUT_MARK + text.slice(text.length - (keep - head));
}

export function trimMessagesForBudget(system, messages, maxPromptChars = 14000) {
  const systemChars = String(system || '').length;
  const total = systemChars
    + messages.reduce((sum, m) => sum + String(m.content || '').length, 0);
  if (total <= maxPromptChars) return messages;
  const budget = Math.max(3000, maxPromptChars - systemChars);
  const marker = {
    role: 'user',
    content: '[histórico antigo cortado pelo sistema para caber no limite de tokens/min do provedor]',
  };
  // Primeira mensagem (a missão) limitada a 40% do orçamento; o resto vai
  // para as trocas recentes, truncando mensagens individuais gigantes
  // (ex.: leitura de arquivo) — sem isso uma única mensagem estourava o
  // TPM mesmo com o corte (HTTP 413, requested 25637 > limite 8000).
  const first = messages[0]
    ? { ...messages[0], content: truncateContent(messages[0].content, Math.floor(budget * 0.4)) }
    : null;
  let used = String(first?.content || '').length + marker.content.length;
  const tail = [];
  for (let i = messages.length - 1; i >= 1 && used < budget; i -= 1) {
    const room = budget - used;
    if (room < 400 && tail.length) break;
    const content = truncateContent(messages[i].content, room);
    tail.unshift({ ...messages[i], content });
    used += content.length;
  }
  return [first, marker, ...tail].filter(Boolean);
}

// Erros dos quais vale trocar de motor (fallback): limite/quota, chave
// recusada, modelo inexistente, falha do provedor ou de rede.
export function isRecoverableLlmError(err) {
  const status = err && err.status;
  if ([401, 402, 403, 404, 408, 413, 429].includes(status)) return true;
  if (typeof status === 'number' && status >= 500) return true;
  const msg = String((err && err.message) || err || '');
  return /rate limit|quota|limite|too many requests|insufficient|overloaded|sem conteúdo|falha de rede|request too large|tokens per minute|tool_choice|tool_use_failed/i.test(msg);
}

// HTTP 400 "Tool choice is none, but model called a tool" (Groq/gpt-oss):
// o modelo emite uma tool call NATIVA (ex.: repo_browser.open_file) embora
// nenhuma ferramenta tenha sido declarada — o agente usa ações em JSON de
// texto. O provedor devolve a intenção em error.failed_generation; dá para
// aproveitar convertendo para a ação JSON equivalente em vez de matar a
// missão (era o desfecho quando esse motor era o último da cadeia).
export function isToolChoiceError(err) {
  const msg = String((err && err.message) || err || '');
  return err?.status === 400 && /tool_choice|tool_use_failed|model called a tool/i.test(msg);
}

const TOOL_ALIASES = {
  open_file: 'read_file', read_file: 'read_file', view_file: 'read_file',
  list_files: 'list_files', list_directory: 'list_files', list_dir: 'list_files',
  write_file: 'write_file', create_file: 'write_file',
  edit_file: 'edit_file',
  exec: 'exec', run_command: 'exec', shell: 'exec', bash: 'exec',
  git: 'git', finish: 'finish',
};

export function salvageFailedGeneration(failed) {
  if (!failed || typeof failed !== 'string') return null;
  let parsed;
  try { parsed = JSON.parse(failed); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  if (typeof parsed.action === 'string') return JSON.stringify(parsed);
  const rawName = String(parsed.name || parsed.tool || '');
  const shortName = rawName.split('.').pop().trim().toLowerCase();
  const action = TOOL_ALIASES[shortName];
  if (!action) return null;
  let args = parsed.arguments ?? parsed.args ?? parsed.parameters ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  if (!args || typeof args !== 'object') args = {};
  const out = { action };
  if (action === 'read_file' || action === 'write_file' || action === 'edit_file') {
    if (!args.path) return null;
    out.path = args.path;
    if (action === 'write_file') out.content = String(args.content ?? '');
    if (action === 'edit_file') { out.old_text = args.old_text; out.new_text = args.new_text; }
  } else if (action === 'list_files') {
    out.path = args.path || args.directory || '.';
  } else if (action === 'exec') {
    if (!args.command) return null;
    out.command = args.command;
  } else if (action === 'git') {
    out.args = Array.isArray(args.args) ? args.args : [String(args.command || 'status')];
  } else if (action === 'finish') {
    out.result = args.result ?? args;
  }
  return JSON.stringify(out);
}

async function postJson(url, headers, body, secret = '', opts = {}) {
  const clean = (t) => (secret ? String(t).split(secret).join('[chave omitida]') : String(t));
  let lastError;
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      lastError = new Error(clean(`Falha de rede ao chamar o LLM (${url}): ${err.message}`));
      lastError.network = true;
      if (attempt < (opts.maxNetworkAttempts || 3)) {
        await sleep(2000 * attempt);
        continue;
      }
      throw lastError;
    }
    if (res.ok) return res.json();
    const rawText = await res.text().catch(() => '');
    const text = rawText.slice(0, 500);
    if (opts.onEvent && (res.status === 429 || res.status === 413 || res.status >= 500)) {
      opts.onEvent({ type: res.status === 429 ? 'http_429' : res.status === 413 ? 'http_413' : 'http_5xx', status: res.status, at: new Date().toISOString() });
    }
    lastError = new Error(clean(`LLM respondeu HTTP ${res.status}: ${text || '(sem corpo)'}`));
    lastError.status = res.status;
    // Preserva a geração que falhou (tool call nativa) para aproveitamento;
    // o corpo completo pode passar dos 500 chars da mensagem de erro.
    try {
      const body = JSON.parse(rawText);
      const failed = body?.error?.failed_generation;
      if (typeof failed === 'string' && failed) {
        lastError.failedGeneration = clean(failed).slice(0, 20000);
      }
      if (body?.error?.code) lastError.code = body.error.code;
    } catch { /* corpo não-JSON: segue só com a mensagem */ }
    if (res.status === 429) {
      lastError.retryAfterMs = parseRetryAfterMs(text, res.headers);
    }
    // 429 é transitório (janela de 1 minuto): insistir mais vezes, espaçado
    // pelo tempo que o provedor sugeriu. Com cadeia de fallback
    // (opts.quickFail), poucas tentativas e troca de motor — mas se a
    // cadeia inteira estiver limitada, chat() espera a janela e tenta de
    // novo em vez de matar a missão (foi o que derrubou o QuantumX).
    const maxAttempts = res.status === 429
      ? (opts.max429Attempts || 12)
      : (opts.maxOtherAttempts || 3);
    if (isRetryableStatus(res.status) && attempt < maxAttempts) {
      await sleep(retryDelayMs(res.status, text, attempt, res.headers));
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

async function chatOpenAiCompatible(llm, { system, messages, maxTokens = 4096 }, opts = {}) {
  const url = `${llm.baseUrl.replace(/\/$/, '')}/chat/completions`;
  // Modelos de raciocínio (ex.: gpt-oss) às vezes devolvem `content` vazio
  // (quirk conhecido de parsing no lado do provedor). Reduzir o esforço de
  // raciocínio e tentar de novo resolve na maioria dos casos.
  const isReasoningModel = /gpt-oss|deepseek-r1|qwen3/i.test(llm.model || '');
  const isGroq = /groq\.com/i.test(llm.baseUrl || '');
  // Modelo de raciocínio gasta tokens pensando antes de responder; com teto
  // baixo (4096) o raciocínio consome tudo e o conteúdo final vem vazio
  // (finish_reason=length) — foi o que derrubou a fase do revisor, cujo
  // prompt é o maior. Dar folga de saída, mas sem estourar o TPM apertado
  // da Groq gratuita (teto de 6144 lá; 8192 nos demais).
  // Groq gratuita: TPM 8000 conta prompt + max_tokens. Prompt cortado a
  // ~14k chars (~4k tokens) + saída até 3072 fica abaixo do limite; o teto
  // antigo (6144) somado ao prompt estourava e gerava HTTP 413.
  const effectiveMaxTokens = isGroq
    ? Math.min(Math.max(maxTokens, 2048), 3072)
    : (isReasoningModel ? Math.min(Math.max(maxTokens, 4096), 8192) : maxTokens);
  // Prompt maior que o TPM nunca passa na Groq gratuita: cortar o
  // histórico para caber na janela antes de chamar.
  const effectiveMessages = isGroq
    ? trimMessagesForBudget(system, messages)
    : messages;
  let lastError = new Error('Resposta do LLM sem conteúdo de texto (chat/completions).');
  let trimBudget = 14000;
  let currentMessages = effectiveMessages;
  let currentMaxTokens = effectiveMaxTokens;
  // A resposta vazia do gpt-oss às vezes vem em sequência; variar os
  // parâmetros a partir da 3ª tentativa costuma destravar.
  const maxEmptyAttempts = opts.quickFail ? 2 : 5;
  let toolChoiceRetries = 0;
  let forceVary = false;
  for (let attempt = 1; attempt <= maxEmptyAttempts + 6; attempt += 1) {
    const vary = attempt >= 3 || forceVary;
    let data;
    try {
      data = await withPacing(llm, system, currentMessages, () => postJson(
        url,
        { Authorization: `Bearer ${llm.apiKey}` },
        {
          model: llm.model,
          messages: [{ role: 'system', content: system }, ...currentMessages],
          temperature: vary ? 0.5 : 0.2,
          max_tokens: currentMaxTokens,
          ...(isReasoningModel && !vary ? { reasoning_effort: 'low' } : {}),
        },
        llm.apiKey,
        opts,
      ));
    } catch (err) {
      // 413 = pedido maior que o TPM: cortar pela metade e tentar de novo
      // neste motor antes de desistir/trocar. Com cadeia (quickFail), uma
      // redução só — se ainda estourar, o próximo motor assume.
      const maxTrimRetries = opts.quickFail ? 1 : 3;
      if (err.status === 413 && attempt <= maxTrimRetries && trimBudget > 4000) {
        trimBudget = Math.floor(trimBudget / 2);
        currentMessages = trimMessagesForBudget(system, messages, trimBudget);
        currentMaxTokens = Math.max(1024, Math.floor(currentMaxTokens / 2));
        if (opts.onEvent) opts.onEvent({ type: 'context_trim_retry', detail: `HTTP 413; novo teto ${trimBudget} chars`, at: new Date().toISOString() });
        continue;
      }
      // 400 tool_choice: aproveitar a intenção da tool call nativa como
      // ação JSON; se não der para mapear, retentar neste motor com
      // correção explícita (vale mesmo sendo o último da cadeia). Só
      // depois das retentativas o erro sobe e a cadeia troca de motor.
      if (isToolChoiceError(err)) {
        const salvaged = salvageFailedGeneration(err.failedGeneration);
        if (salvaged) {
          if (opts.onEvent) opts.onEvent({ type: 'tool_choice_salvaged', detail: salvaged.slice(0, 120), at: new Date().toISOString() });
          return salvaged;
        }
        const maxToolRetries = opts.quickFail ? 1 : 3;
        if (toolChoiceRetries < maxToolRetries) {
          toolChoiceRetries += 1;
          forceVary = true;
          currentMessages = [...currentMessages, {
            role: 'user',
            content: 'ERRO: você emitiu uma chamada de ferramenta nativa, mas nenhuma ferramenta está declarada nesta conversa. NÃO use tool calls, functions.* nem repo_browser.*. Responda APENAS com um objeto JSON de texto no formato {"action":"read_file","path":"..."} (ou outra ação válida: list_files, write_file, edit_file, exec, git, finish).',
          }];
          if (opts.onEvent) opts.onEvent({ type: 'tool_choice_retry', detail: `retentativa ${toolChoiceRetries} com correção`, at: new Date().toISOString() });
          continue;
        }
      }
      throw err;
    }
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.trim()) {
      if (opts.onUsage) opts.onUsage({ provider: llm.providerKey || llm.provider, model: llm.model,
        ...callUsage(data, { system, messages, outputText: content }) });
      return content;
    }
    // Quirk confirmado do gpt-oss na Groq: finish_reason=stop, content vazio
    // e a resposta final desviada para reasoning_content. Aproveitar esse
    // texto (a partir da última ação JSON, se houver) em vez de matar a
    // missão; o parser do agente extrai o JSON e, se falhar, pede correção.
    const reasoning = choice?.message?.reasoning_content || choice?.message?.reasoning;
    if (typeof reasoning === 'string' && reasoning.trim()) {
      if (opts.onEvent) opts.onEvent({ type: 'empty_response', detail: 'content vazio; usado reasoning_content', at: new Date().toISOString() });
      if (opts.onUsage) opts.onUsage({ provider: llm.providerKey || llm.provider, model: llm.model,
        ...callUsage(data, { system, messages, outputText: reasoning }) });
      const lastAction = reasoning.lastIndexOf('{"action"');
      return lastAction >= 0 ? reasoning.slice(lastAction) : reasoning;
    }
    if (opts.onEvent) opts.onEvent({ type: 'empty_response', detail: `finish_reason=${choice?.finish_reason || '?'}`, at: new Date().toISOString() });
    if (opts.onUsage) opts.onUsage({ provider: llm.providerKey || llm.provider, model: llm.model,
      ...callUsage(data, { system, messages, outputText: '' }) });
    lastError = new Error(
      `Resposta do LLM sem conteúdo de texto (chat/completions, finish_reason=${choice?.finish_reason || '?'}, reasoning=não).`,
    );
    if (attempt < maxEmptyAttempts) await sleep(3000 * attempt);
  }
  throw lastError;
}

async function chatAnthropic(llm, { system, messages, maxTokens = 4096 }, opts = {}) {
  const data = await postJson(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': llm.apiKey, 'anthropic-version': '2023-06-01' },
    { model: llm.model, max_tokens: maxTokens, system, messages, temperature: 0.2 },
    llm.apiKey,
    opts,
  );
  const text = (data?.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  if (opts.onUsage) opts.onUsage({ provider: llm.providerKey || llm.provider, model: llm.model,
    ...callUsage(data, { system, messages, outputText: text }) });
  if (!text.trim()) {
    if (opts.onEvent) opts.onEvent({ type: 'empty_response', detail: 'Anthropic Messages', at: new Date().toISOString() });
    throw new Error('Resposta do LLM sem conteúdo de texto (Anthropic Messages).');
  }
  return text;
}

// llm: { provider, baseUrl, apiKey, model } (ver src/config.js) OU
// { chain: [llm, llm, ...] } para alternância automática de motor:
// se o motor ativo atingir limite/quota ou falhar de forma recuperável,
// o próximo da cadeia assume e a missão continua. O estado (_active,
// _switches) vive no objeto, compartilhado pelos agentes em paralelo;
// chaves nunca aparecem em _switches nem em erros.
export function createLlmChain(engines) {
  return {
    chain: engines,
    _active: 0,
    _switches: [],
    get provider() { return this.chain[this._active]?.provider; },
    get model() { return this.chain[this._active]?.model; },
  };
}

export function llmChainInfo(llm) {
  if (!llm || !Array.isArray(llm.chain)) return null;
  return {
    engines: llm.chain.map((e) => ({
      provider: e.providerKey || e.provider, model: e.model,
    })),
    active_index: llm._active,
    switches: llm._switches.map((sw) => ({ ...sw })),
  };
}

async function chatSingle(llm, args, opts) {
  if (llm.provider === 'anthropic') return chatAnthropic(llm, args, opts);
  return chatOpenAiCompatible(llm, args, opts);
}

// messages: [{ role: 'user' | 'assistant', content: string }] — alternados,
// começando com 'user'. O system prompt vai separado.
export async function chat(llm, { system, messages, maxTokens, onUsage, onEvent }) {
  const args = { system, messages, maxTokens };
  const hooks = { onUsage, onEvent };
  if (!llm || !Array.isArray(llm.chain) || llm.chain.length <= 1) {
    const single = llm && Array.isArray(llm.chain) ? llm.chain[0] : llm;
    return chatSingle(single, args, hooks);
  }
  const opts = { quickFail: true, max429Attempts: 2, maxOtherAttempts: 2, maxNetworkAttempts: 2, ...hooks };
  // 429 é janela de 1 minuto, não falha definitiva: se a cadeia inteira
  // estiver limitada, esperar o tempo sugerido (com escalada) e tentar de
  // novo, por várias rodadas. Sem isso a missão morria em ~23s no limite
  // da Groq gratuita mesmo com a janela prestes a liberar (QuantumX).
  let rateLimitRounds = 0;
  for (;;) {
    const index = llm._active;
    const engine = llm.chain[index];
    try {
      return await chatSingle(engine, args, opts);
    } catch (err) {
      const hasNext = index < llm.chain.length - 1;
      if (err.status === 429 && !hasNext && rateLimitRounds < 12) {
        rateLimitRounds += 1;
        const suggested = err.retryAfterMs ? err.retryAfterMs + 1000 : 0;
        const wait = Math.min(90000, Math.max(suggested, 15000 * rateLimitRounds))
          + Math.floor(Math.random() * 1000);
        if (hooks.onEvent) {
          hooks.onEvent({ type: 'rate_limit_wait', detail: `aguardando ${Math.round(wait / 1000)}s (rodada ${rateLimitRounds})`, at: new Date().toISOString() });
        }
        await sleep(wait);
        continue;
      }
      if (!hasNext || !isRecoverableLlmError(err)) throw err;
      if (llm._active === index) {
        llm._active = index + 1;
        const next = llm.chain[llm._active];
        llm._switches.push({
          from: `${engine.providerKey || engine.provider}/${engine.model}`,
          to: `${next.providerKey || next.provider}/${next.model}`,
          reason: err.status ? `HTTP ${err.status}` : 'falha recuperável',
          at: new Date().toISOString(),
        });
        logger.warn('llm.fallback', { from: engine.providerKey || engine.provider, to: next.providerKey || next.provider, status: err.status || null });
      }
      // Outro agente já trocou o motor: tenta de novo com o novo ativo.
    }
  }
}
