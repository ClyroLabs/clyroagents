// Regressão QuantumX (15/12/2026): a missão morreu em ~23s num 429 da
// Groq gratuita (TPM 8000) porque a cadeia de fallback só tentava 2 vezes
// curtas por motor e desistia, sem esperar a janela de 1 minuto liberar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveMissionLlmChain } from '../src/config.js';
import {
  chat, createLlmChain, parseRetryAfterMs, trimMessagesForBudget, _resetPacingForTests,
} from '../src/llm.js';

const okResponse = (content = '{"action":"finish","result":{}}') => ({
  ok: true, status: 200,
  json: async () => ({ choices: [{ message: { content } }] }),
});
const rateLimited = (body = 'Rate limit reached. Please try again in 0.01s.') => ({
  ok: false, status: 429,
  headers: { get: () => null },
  text: async () => body,
});

test('parseRetryAfterMs entende os formatos da Groq e o header', () => {
  assert.equal(parseRetryAfterMs('Please try again in 8.61s.'), 8610);
  assert.equal(parseRetryAfterMs('try again in 1m30s'), 90000);
  assert.equal(parseRetryAfterMs('try again in 500ms'), 500);
  assert.equal(parseRetryAfterMs('sem sugestão'), 0);
  assert.equal(parseRetryAfterMs('', { get: () => '12' }), 12000);
});

test('cadeia inteira em 429 espera a janela e tenta de novo (não mata a missão)', async () => {
  const originalFetch = globalThis.fetch;
  _resetPacingForTests();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    // 2 motores × 2 tentativas rápidas = 4 recusas; depois a janela libera.
    if (calls <= 4) return rateLimited();
    return okResponse();
  };
  try {
    const llm = createLlmChain(resolveMissionLlmChain([
      { provider: 'groq', api_key: 'k1' },
      { provider: 'groq', api_key: 'k2' },
    ]));
    const out = await chat(llm, { system: 's', messages: [{ role: 'user', content: 'oi' }] });
    assert.match(out, /finish/);
    assert.ok(calls >= 5, `esperava nova rodada após o 429, calls=${calls}`);
  } finally {
    globalThis.fetch = originalFetch;
    _resetPacingForTests();
  }
});

test('prompt gigante é cortado para caber no TPM da Groq', async () => {
  const originalFetch = globalThis.fetch;
  _resetPacingForTests();
  let sentBody = null;
  globalThis.fetch = async (url, init) => {
    sentBody = JSON.parse(init.body);
    return okResponse();
  };
  try {
    const llm = createLlmChain(resolveMissionLlmChain([
      { provider: 'groq', api_key: 'k1' },
    ]));
    const messages = [
      { role: 'user', content: 'MISSÃO ORIGINAL' },
      ...Array.from({ length: 40 }, (_, i) => ({
        role: i % 2 ? 'user' : 'assistant',
        content: `troca ${i} ` + 'x'.repeat(5000),
      })),
      { role: 'user', content: 'ÚLTIMA TROCA' },
    ];
    await chat(llm, { system: 'sistema', messages });
    const sentChars = sentBody.messages.reduce((s, m) => s + m.content.length, 0);
    assert.ok(sentChars <= 26000, `prompt enviado com ${sentChars} chars`);
    assert.match(JSON.stringify(sentBody.messages), /MISSÃO ORIGINAL/);
    assert.match(JSON.stringify(sentBody.messages), /ÚLTIMA TROCA/);
    assert.ok(sentBody.max_tokens <= 6144, `max_tokens=${sentBody.max_tokens}`);
  } finally {
    globalThis.fetch = originalFetch;
    _resetPacingForTests();
  }
});

test('trimMessagesForBudget mantém primeira e recentes dentro do teto', () => {
  const messages = [
    { role: 'user', content: 'primeira' },
    ...Array.from({ length: 10 }, (_, i) => ({ role: 'user', content: `${i}` + 'y'.repeat(4000) })),
  ];
  const trimmed = trimMessagesForBudget('sys', messages, 12000);
  const total = trimmed.reduce((s, m) => s + m.content.length, 0);
  assert.ok(total <= 12000, `total=${total}`);
  assert.equal(trimmed[0].content, 'primeira');
  assert.match(trimmed[trimmed.length - 1].content, /^9/);
});

test('pacing serializa e espaça chamadas ao mesmo balde Groq', async () => {
  const originalFetch = globalThis.fetch;
  _resetPacingForTests();
  process.env.LLM_TPM_BUDGET = '2000';
  process.env.LLM_TPM_WINDOW_MS = '400';
  let inFlight = 0;
  let maxInFlight = 0;
  globalThis.fetch = async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 30));
    inFlight -= 1;
    return okResponse();
  };
  try {
    const llm = createLlmChain(resolveMissionLlmChain([
      { provider: 'groq', api_key: 'k1' },
    ]));
    // Cada prompt estima ~1800 tokens: o segundo precisa esperar a janela.
    const big = 'z'.repeat(4000);
    const started = Date.now();
    await Promise.all([
      chat(llm, { system: 's', messages: [{ role: 'user', content: big }] }),
      chat(llm, { system: 's', messages: [{ role: 'user', content: big }] }),
    ]);
    assert.equal(maxInFlight, 1, 'chamadas ao mesmo balde devem ser serializadas');
    assert.ok(Date.now() - started >= 350, 'segunda chamada deveria esperar a janela');
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.LLM_TPM_BUDGET;
    delete process.env.LLM_TPM_WINDOW_MS;
    _resetPacingForTests();
  }
});

test('HTTP 413 (TPM) troca para o próximo motor da cadeia (Gemini)', async () => {
  const originalFetch = globalThis.fetch;
  _resetPacingForTests();
  globalThis.fetch = async (url) => {
    if (String(url).includes('groq')) {
      return { ok: false, status: 413, headers: { get: () => null },
        text: async () => 'Request too large for model on tokens per minute (TPM): Limit 8000, Requested 25637' };
    }
    return okResponse();
  };
  try {
    const llm = createLlmChain(resolveMissionLlmChain([
      { provider: 'groq', api_key: 'k1' },
      { provider: 'gemini', api_key: 'k2' },
      { provider: 'openrouter', api_key: 'k3' },
    ]));
    const out = await chat(llm, { system: 's', messages: [{ role: 'user', content: 'x'.repeat(60000) }] });
    assert.match(out, /finish/);
    assert.equal(llm._active, 1);
    assert.equal(llm._switches[0].reason, 'HTTP 413');
  } finally { globalThis.fetch = originalFetch; _resetPacingForTests(); }
});

test('mensagem única gigante é truncada dentro do teto', () => {
  const trimmed = trimMessagesForBudget('sys', [
    { role: 'user', content: 'MISSÃO ' + 'a'.repeat(50000) },
    { role: 'user', content: 'RESULTADO ' + 'b'.repeat(80000) },
  ]);
  const total = trimmed.reduce((s, m) => s + m.content.length, 0);
  assert.ok(total <= 14000, `total=${total}`);
});

test('413 sem cadeia: corta contexto e tenta de novo no mesmo motor', async () => {
  const originalFetch = globalThis.fetch;
  _resetPacingForTests();
  let calls = 0; const sizes = [];
  globalThis.fetch = async (url, init) => {
    calls += 1;
    sizes.push(JSON.parse(init.body).messages.reduce((s, m) => s + m.content.length, 0));
    if (calls === 1) return { ok: false, status: 413, headers: { get: () => null },
      text: async () => 'Request too large on tokens per minute (TPM)' };
    return okResponse();
  };
  try {
    const llm = createLlmChain(resolveMissionLlmChain([{ provider: 'groq', api_key: 'k1' }]));
    const out = await chat(llm, { system: 's', messages: [{ role: 'user', content: 'x'.repeat(60000) }] });
    assert.match(out, /finish/);
    assert.ok(sizes[1] < sizes[0], `segundo pedido deveria ser menor: ${sizes}`);
  } finally { globalThis.fetch = originalFetch; _resetPacingForTests(); }
});
