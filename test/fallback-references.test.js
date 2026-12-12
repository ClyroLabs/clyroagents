import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveMissionLlmChain, sanitizeSecrets } from '../src/config.js';
import { chat, createLlmChain, llmChainInfo, isRecoverableLlmError } from '../src/llm.js';
import { validateReferences, writeReferences, sanitizeReferenceName } from '../src/references.js';
import { resolveDurationDays, MissionStore } from '../src/missions.js';

const b64 = (s) => Buffer.from(s).toString('base64');

test('cadeia de motores valida cada item e limita o tamanho', () => {
  const chain = resolveMissionLlmChain([
    { provider: 'groq', api_key: 'k1' },
    { provider: 'gemini', api_key: 'k2' },
  ]);
  assert.equal(chain.length, 2);
  assert.equal(chain[0].providerKey, 'groq');
  assert.deepEqual(resolveMissionLlmChain(undefined), []);
  assert.throws(() => resolveMissionLlmChain([{ provider: 'groq' }]), /api_key/);
  assert.throws(
    () => resolveMissionLlmChain(Array.from({ length: 8 }, () => ({ provider: 'groq', api_key: 'k' }))),
    /máximo de 7/,
  );
  assert.equal(sanitizeSecrets('a k1 b k2', ['k1', 'k2']), 'a [chave omitida] b [chave omitida]');
});

test('fallback troca de motor no 429 e registra sem chave', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (String(url).includes('groq')) {
      return {
        ok: false, status: 429,
        text: async () => 'rate limit, try again in 0.1s',
      };
    }
    return {
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: '{"action":"finish","result":{}}' } }] }),
    };
  };
  try {
    const engines = resolveMissionLlmChain([
      { provider: 'groq', api_key: 'chave-groq-secreta' },
      { provider: 'gemini', api_key: 'chave-gemini-secreta' },
    ]);
    const llm = createLlmChain(engines);
    const out = await chat(llm, { system: 's', messages: [{ role: 'user', content: 'oi' }] });
    assert.match(out, /finish/);
    const info = llmChainInfo(llm);
    assert.equal(info.active_index, 1);
    assert.equal(info.switches.length, 1);
    assert.equal(info.switches[0].reason, 'HTTP 429');
    assert.ok(!JSON.stringify(info).includes('secreta'), 'chave vazou no registro de troca');
    assert.ok(calls >= 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('erro não recuperável não troca de motor', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false, status: 400, text: async () => 'bad request',
  });
  try {
    const llm = createLlmChain(resolveMissionLlmChain([
      { provider: 'groq', api_key: 'k1' },
      { provider: 'gemini', api_key: 'k2' },
    ]));
    await assert.rejects(
      () => chat(llm, { system: 's', messages: [{ role: 'user', content: 'oi' }] }),
      /HTTP 400/,
    );
    assert.equal(llm._active, 0);
    assert.equal(isRecoverableLlmError(Object.assign(new Error('x'), { status: 429 })), true);
    assert.equal(isRecoverableLlmError(Object.assign(new Error('x'), { status: 400 })), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('referências: sanitiza, limita e bloqueia tipos perigosos', () => {
  assert.equal(sanitizeReferenceName('../../etc/passwd.md'), 'passwd.md');
  assert.equal(sanitizeReferenceName('relatório final (v2).pdf'), 'relatorio-final-v2-.pdf');
  const refs = validateReferences([
    { name: 'spec.md', type: 'text/markdown', content_base64: b64('# spec') },
    { name: 'spec.md', content_base64: b64('# outra') },
    { name: 'mockup.png', content_base64: b64('pngfake') },
  ]);
  assert.equal(refs.length, 3);
  assert.equal(refs[1].name, 'spec-2.md');
  assert.throws(
    () => validateReferences([{ name: '.env', content_base64: b64('SEGREDO=1') }]),
    /inválido|não aceito/,
  );
  assert.throws(
    () => validateReferences([{ name: 'malware.exe', content_base64: b64('x') }]),
    /não aceito/,
  );
  assert.throws(
    () => validateReferences(Array.from({ length: 6 }, (_, i) => (
      { name: `a${i}.md`, content_base64: b64('x') }
    ))),
    /Máximo de 5/,
  );
  assert.deepEqual(validateReferences(undefined), []);
});

test('referências são gravadas no clone e excluídas do git', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'refs-'));
  await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true });
  const refs = validateReferences([{ name: 'guia.md', content_base64: b64('conteúdo') }]);
  const meta = await writeReferences(dir, refs);
  assert.deepEqual(meta, [{ name: 'guia.md', type: '', size: Buffer.byteLength('conteúdo') }]);
  assert.equal(
    await fs.readFile(path.join(dir, '.strata-referencias', 'guia.md'), 'utf8'),
    'conteúdo',
  );
  const exclude = await fs.readFile(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /\.strata-referencias\//);
});

test('prazo: opções fechadas e deadline gravado na missão', async () => {
  assert.equal(resolveDurationDays(1), 1);
  assert.equal(resolveDurationDays('90'), 90);
  assert.equal(resolveDurationDays(undefined), null);
  assert.throws(() => resolveDurationDays(7), /duration_days/);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'deadline-'));
  const store = new MissionStore(dir);
  await store.load();
  const rec = store.create({
    mission: 'x', repo_url: 'https://github.com/a/b', branch: 'main',
    durationDays: 3, referencesMeta: [{ name: 'a.md', type: '', size: 10 }],
  });
  const diffDays = (new Date(rec.deadlineAt) - new Date(rec.createdAt)) / 86400000;
  assert.ok(Math.abs(diffDays - 3) < 0.01);
  const listed = store.list()[0];
  assert.equal(listed.durationDays, 3);
  assert.equal(listed.references[0].name, 'a.md');
});
