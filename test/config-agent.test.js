import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveLlmConfig } from '../src/config.js';
import { parseAction } from '../src/agent.js';

test('sem nenhuma chave, a resolução do LLM falha com mensagem clara', () => {
  assert.throws(
    () => resolveLlmConfig({}),
    (err) => {
      assert.match(err.message, /Nenhuma chave de LLM configurada/);
      assert.match(err.message, /LLM_API_KEY/);
      assert.match(err.message, /ANTHROPIC_API_KEY/);
      assert.match(err.message, /Groq/);
      return true;
    },
  );
});

test('só com LLM_API_KEY, usa Groq como padrão', () => {
  const cfg = resolveLlmConfig({ LLM_API_KEY: 'chave-fake' });
  assert.equal(cfg.provider, 'openai-compatible');
  assert.equal(cfg.baseUrl, 'https://api.groq.com/openai/v1');
  assert.equal(cfg.model, 'openai/gpt-oss-120b');
});

test('base e modelo do Gemini são respeitados', () => {
  const cfg = resolveLlmConfig({
    LLM_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    LLM_API_KEY: 'chave-fake',
    LLM_MODEL: 'gemini-2.5-flash',
  });
  assert.equal(cfg.provider, 'openai-compatible');
  assert.equal(cfg.baseUrl, 'https://generativelanguage.googleapis.com/v1beta/openai/');
  assert.equal(cfg.model, 'gemini-2.5-flash');
});

test('ANTHROPIC_API_KEY seleciona o provedor Anthropic', () => {
  const cfg = resolveLlmConfig({ ANTHROPIC_API_KEY: 'chave-fake' });
  assert.equal(cfg.provider, 'anthropic');
  assert.equal(cfg.model, 'claude-sonnet-4-20250514');
});

test('LLM_PROVIDER inválido é rejeitado', () => {
  assert.throws(() => resolveLlmConfig({ LLM_PROVIDER: 'inexistente' }), /LLM_PROVIDER inválido/);
});

test('parseAction extrai JSON de cercas e de texto ao redor', () => {
  assert.deepEqual(parseAction('```json\n{"action":"read_file","path":"a.js"}\n```'), {
    action: 'read_file',
    path: 'a.js',
  });
  assert.deepEqual(parseAction('Claro! {"action":"finish","result":{"a":1}}'), {
    action: 'finish',
    result: { a: 1 },
  });
  assert.equal(parseAction('sem json aqui'), null);
});
