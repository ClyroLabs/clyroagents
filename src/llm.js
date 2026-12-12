// Cliente de LLM — uma interface única `chat()` para os 3 caminhos:
//   - openai-compatible: qualquer endpoint /chat/completions (Groq, Gemini via
//     endpoint OpenAI, OpenRouter, OpenAI, local, ...)
//   - anthropic: API nativa de Messages
//   - openai: API nativa de Chat Completions (mesmo protocolo do genérico)
//
// A chave nunca aparece em logs ou mensagens de erro.

import { callUsage } from './usage.js';

const FETCH_TIMEOUT_MS = 300000; // 5 min por chamada

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status) {
  return status === 429 || status >= 500;
}

// Espera antes de tentar de novo. No 429 (limite do plano gratuito, ex.:
// Groq 8 mil tokens/min), respeita o "try again in Xs" do provedor e cresce
// a espera — os 3 engenheiros em paralelo estouram a janela de 1 minuto e
// precisam se espaçar, senão a missão morre no limite.
function retryDelayMs(status, text, attempt) {
  if (status === 429) {
    const m = /try again in ([\d.]+)s/i.exec(text || '');
    const suggested = m ? Math.ceil(parseFloat(m[1]) * 1000) + 1000 : 0;
    return Math.min(60000, Math.max(suggested, 5000 * attempt));
  }
  return 2000 * attempt;
}

// Erros dos quais vale trocar de motor (fallback): limite/quota, chave
// recusada, modelo inexistente, falha do provedor ou de rede.
export function isRecoverableLlmError(err) {
  const status = err && err.status;
  if ([401, 402, 403, 404, 408, 429].includes(status)) return true;
  if (typeof status === 'number' && status >= 500) return true;
  const msg = String((err && err.message) || err || '');
  return /rate limit|quota|limite|too many requests|insufficient|overloaded|sem conteúdo|falha de rede/i.test(msg);
}

async function postJson(url, headers, body, secret = '', opts = {}) {
  const clean = (t) => (secret ? String(t).split(secret).join('[chave omitida]') : String(t));
  let lastError;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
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
    const text = (await res.text().catch(() => '')).slice(0, 500);
    if (opts.onEvent && (res.status === 429 || res.status >= 500)) {
      opts.onEvent({ type: res.status === 429 ? 'http_429' : 'http_5xx', status: res.status, at: new Date().toISOString() });
    }
    lastError = new Error(clean(`LLM respondeu HTTP ${res.status}: ${text || '(sem corpo)'}`));
    lastError.status = res.status;
    // 429 é transitório (janela de 1 minuto): insistir mais vezes, espaçado.
    // Com cadeia de fallback (opts.quickFail), poucas tentativas curtas e
    // troca de motor em vez de esperar a janela inteira.
    const maxAttempts = res.status === 429
      ? (opts.max429Attempts || 8)
      : (opts.maxOtherAttempts || 3);
    if (isRetryableStatus(res.status) && attempt < maxAttempts) {
      const delay = retryDelayMs(res.status, text, attempt);
      await sleep(opts.quickFail ? Math.min(delay, 15000) : delay);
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
  // Modelo de raciocínio gasta tokens pensando antes de responder; com teto
  // baixo (4096) o raciocínio consome tudo e o conteúdo final vem vazio
  // (finish_reason=length) — foi o que derrubou a fase do revisor, cujo
  // prompt é o maior. Dar folga de saída para esses modelos.
  const effectiveMaxTokens = isReasoningModel ? Math.max(maxTokens, 8192) : maxTokens;
  let lastError = new Error('Resposta do LLM sem conteúdo de texto (chat/completions).');
  // A resposta vazia do gpt-oss às vezes vem em sequência; variar os
  // parâmetros a partir da 3ª tentativa costuma destravar.
  const maxEmptyAttempts = opts.quickFail ? 2 : 5;
  for (let attempt = 1; attempt <= maxEmptyAttempts; attempt += 1) {
    const vary = attempt >= 3;
    const data = await postJson(
      url,
      { Authorization: `Bearer ${llm.apiKey}` },
      {
        model: llm.model,
        messages: [{ role: 'system', content: system }, ...messages],
        temperature: vary ? 0.5 : 0.2,
        max_tokens: effectiveMaxTokens,
        ...(isReasoningModel && !vary ? { reasoning_effort: 'low' } : {}),
      },
      llm.apiKey,
      opts,
    );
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
  for (;;) {
    const index = llm._active;
    const engine = llm.chain[index];
    try {
      return await chatSingle(engine, args, opts);
    } catch (err) {
      const hasNext = index < llm.chain.length - 1;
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
        console.log(`Fallback de LLM: ${engine.providerKey || engine.provider} -> ${next.providerKey || next.provider} (${err.status ? 'HTTP ' + err.status : 'falha recuperável'}).`);
      }
      // Outro agente já trocou o motor: tenta de novo com o novo ativo.
    }
  }
}
