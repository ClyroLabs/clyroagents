import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveMissionLlm, sanitizeSecret } from '../src/config.js';
import { MissionStore, enqueueMission } from '../src/missions.js';

const SECRET = 'chave-secreta-do-cliente-123';

test('sem llm retorna null (usa o provedor do ambiente)', () => {
  assert.equal(resolveMissionLlm(undefined), null);
  assert.equal(resolveMissionLlm(null), null);
});

test('presets gratuitos e pagos resolvem base/modelo padrão', () => {
  const groq = resolveMissionLlm({ provider: 'groq', api_key: SECRET });
  assert.equal(groq.baseUrl, 'https://api.groq.com/openai/v1');
  assert.equal(groq.model, 'openai/gpt-oss-120b');
  const gemini = resolveMissionLlm({ provider: 'gemini', api_key: SECRET });
  assert.match(gemini.baseUrl, /generativelanguage\.googleapis\.com/);
  const or = resolveMissionLlm({ provider: 'openrouter', api_key: SECRET, model: 'x/y:free' });
  assert.equal(or.model, 'x/y:free');
  const ant = resolveMissionLlm({ provider: 'anthropic', api_key: SECRET, base_url: 'https://evil.example.com' });
  assert.equal(ant.provider, 'anthropic');
  assert.equal(ant.baseUrl, 'https://api.anthropic.com'); // base forçada
  const xai = resolveMissionLlm({ provider: 'xai', api_key: SECRET });
  assert.equal(xai.baseUrl, 'https://api.x.ai/v1');
});

test('custom exige base_url https pública e modelo (anti-SSRF)', () => {
  for (const bad of [
    'http://api.exemplo.com/v1',
    'https://localhost:11434/v1',
    'https://127.0.0.1/v1',
    'https://10.0.0.5/v1',
    'https://172.16.0.1/v1',
    'https://192.168.1.10/v1',
    'https://169.254.169.254/latest',
    'https://[::1]/v1',
    'https://user:pass@api.exemplo.com/v1',
    'não-é-url',
  ]) {
    assert.throws(
      () => resolveMissionLlm({ provider: 'custom', api_key: SECRET, model: 'm', base_url: bad }),
      /llm\.base_url/,
      bad,
    );
  }
  const ok = resolveMissionLlm({ provider: 'custom', api_key: SECRET, model: 'meu-modelo', base_url: 'https://api.exemplo.com/v1/' });
  assert.equal(ok.baseUrl, 'https://api.exemplo.com/v1');
  assert.throws(() => resolveMissionLlm({ provider: 'custom', api_key: SECRET }), /base_url|model/);
  assert.throws(() => resolveMissionLlm({ provider: 'groq' }), /api_key/);
  assert.throws(() => resolveMissionLlm({ provider: 'desconhecido', api_key: SECRET }), /provider/);
});

test('sanitizeSecret remove a chave de erros', () => {
  assert.equal(sanitizeSecret(`erro com ${SECRET} no meio`, SECRET), 'erro com [chave omitida] no meio');
  assert.equal(sanitizeSecret('sem chave', ''), 'sem chave');
});

test('chave do cliente nunca persiste no registro nem no disco', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'llm-override-'));
  const store = new MissionStore(dir);
  await store.load();
  const override = resolveMissionLlm({ provider: 'groq', api_key: SECRET });
  const record = store.create({
    mission: 'teste', repo_url: 'https://github.com/a/b', branch: 'main',
    llmMeta: { provider: override.providerKey, model: override.model },
  });
  await store.save();
  assert.deepEqual(record.llm, { provider: 'groq', model: 'openai/gpt-oss-120b' });
  const onDisk = await fs.readFile(path.join(dir, 'missions.json'), 'utf8');
  assert.ok(!onDisk.includes(SECRET), 'chave vazou para missions.json');

  // Missão com repo inválido falha no clone; erro e registro sem a chave.
  const config = {
    allowLocalRepos: false,
    llm: { provider: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'ambiente', model: 'x' },
    maxAgentSteps: 1, rulesOverride: '', gitUserName: 't', gitUserEmail: 't@t',
    notify: {},
  };
  const bad = store.create({ mission: 'x', repo_url: 'https://invalido', branch: null, llmMeta: record.llm });
  await enqueueMission(store, config, bad.id, override);
  const done = store.get(bad.id);
  assert.equal(done.status, 'failed');
  assert.ok(!JSON.stringify(done).includes(SECRET), 'chave vazou para o registro da missão');
  const onDisk2 = await fs.readFile(path.join(dir, 'missions.json'), 'utf8');
  assert.ok(!onDisk2.includes(SECRET), 'chave vazou para o disco após execução');
});
