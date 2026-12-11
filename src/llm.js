// Cliente de LLM — uma interface única `chat()` para os 3 caminhos:
//   - openai-compatible: qualquer endpoint /chat/completions (Groq, Gemini via
//     endpoint OpenAI, OpenRouter, OpenAI, local, ...)
//   - anthropic: API nativa de Messages
//   - openai: API nativa de Chat Completions (mesmo protocolo do genérico)
//
// A chave nunca aparece em logs ou mensagens de erro.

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

async function postJson(url, headers, body, secret = '') {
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
      if (attempt < 3) {
        await sleep(2000 * attempt);
        continue;
      }
      throw lastError;
    }
    if (res.ok) return res.json();
    const text = (await res.text().catch(() => '')).slice(0, 500);
    lastError = new Error(clean(`LLM respondeu HTTP ${res.status}: ${text || '(sem corpo)'}`));
    // 429 é transitório (janela de 1 minuto): insistir mais vezes, espaçado.
    const maxAttempts = res.status === 429 ? 8 : 3;
    if (isRetryableStatus(res.status) && attempt < maxAttempts) {
      await sleep(retryDelayMs(res.status, text, attempt));
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

async function chatOpenAiCompatible(llm, { system, messages, maxTokens = 4096 }) {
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
  for (let attempt = 1; attempt <= 5; attempt += 1) {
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
    );
    const choice = data?.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content === 'string' && content.trim()) return content;
    // Quirk confirmado do gpt-oss na Groq: finish_reason=stop, content vazio
    // e a resposta final desviada para reasoning_content. Aproveitar esse
    // texto (a partir da última ação JSON, se houver) em vez de matar a
    // missão; o parser do agente extrai o JSON e, se falhar, pede correção.
    const reasoning = choice?.message?.reasoning_content || choice?.message?.reasoning;
    if (typeof reasoning === 'string' && reasoning.trim()) {
      const lastAction = reasoning.lastIndexOf('{"action"');
      return lastAction >= 0 ? reasoning.slice(lastAction) : reasoning;
    }
    lastError = new Error(
      `Resposta do LLM sem conteúdo de texto (chat/completions, finish_reason=${choice?.finish_reason || '?'}, reasoning=não).`,
    );
    if (attempt < 5) await sleep(3000 * attempt);
  }
  throw lastError;
}

async function chatAnthropic(llm, { system, messages, maxTokens = 4096 }) {
  const data = await postJson(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': llm.apiKey, 'anthropic-version': '2023-06-01' },
    { model: llm.model, max_tokens: maxTokens, system, messages, temperature: 0.2 },
    llm.apiKey,
  );
  const text = (data?.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
  if (!text.trim()) {
    throw new Error('Resposta do LLM sem conteúdo de texto (Anthropic Messages).');
  }
  return text;
}

// llm: { provider, baseUrl, apiKey, model } (ver src/config.js).
// messages: [{ role: 'user' | 'assistant', content: string }] — alternados,
// começando com 'user'. O system prompt vai separado.
export async function chat(llm, { system, messages, maxTokens }) {
  if (llm.provider === 'anthropic') {
    return chatAnthropic(llm, { system, messages, maxTokens });
  }
  return chatOpenAiCompatible(llm, { system, messages, maxTokens });
}
