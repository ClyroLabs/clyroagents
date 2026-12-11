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

async function postJson(url, headers, body) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      lastError = new Error(`Falha de rede ao chamar o LLM (${url}): ${err.message}`);
      if (attempt < 3) {
        await sleep(2000 * attempt);
        continue;
      }
      throw lastError;
    }
    if (res.ok) return res.json();
    const text = (await res.text().catch(() => '')).slice(0, 500);
    lastError = new Error(`LLM respondeu HTTP ${res.status}: ${text || '(sem corpo)'}`);
    if (isRetryableStatus(res.status) && attempt < 3) {
      await sleep(2000 * attempt);
      continue;
    }
    throw lastError;
  }
  throw lastError;
}

async function chatOpenAiCompatible(llm, { system, messages, maxTokens = 8192 }) {
  const url = `${llm.baseUrl.replace(/\/$/, '')}/chat/completions`;
  // Modelos de raciocínio (ex.: gpt-oss) às vezes devolvem `content` vazio
  // (quirk conhecido de parsing no lado do provedor). Reduzir o esforço de
  // raciocínio e tentar de novo resolve na maioria dos casos.
  const isReasoningModel = /gpt-oss|deepseek-r1|qwen3/i.test(llm.model || '');
  let lastError = new Error('Resposta do LLM sem conteúdo de texto (chat/completions).');
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const data = await postJson(
      url,
      { Authorization: `Bearer ${llm.apiKey}` },
      {
        model: llm.model,
        messages: [{ role: 'system', content: system }, ...messages],
        temperature: 0.2,
        max_tokens: maxTokens,
        ...(isReasoningModel ? { reasoning_effort: 'low' } : {}),
      },
    );
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string' && content.trim()) return content;
    lastError = new Error('Resposta do LLM sem conteúdo de texto (chat/completions).');
    if (attempt < 3) await sleep(2000 * attempt);
  }
  throw lastError;
}

async function chatAnthropic(llm, { system, messages, maxTokens = 8192 }) {
  const data = await postJson(
    'https://api.anthropic.com/v1/messages',
    { 'x-api-key': llm.apiKey, 'anthropic-version': '2023-06-01' },
    { model: llm.model, max_tokens: maxTokens, system, messages, temperature: 0.2 },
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
