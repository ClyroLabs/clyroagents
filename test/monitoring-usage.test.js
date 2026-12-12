import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractUsage, callUsage, aggregateUsage, estimateTokens } from '../src/usage.js';
import { detectAnomalies, summarizeMonitoring } from '../src/monitoring.js';
import { runTeam } from '../src/team.js';
import { MissionStore } from '../src/missions.js';

test('usage real OpenAI-compatível e Anthropic; ausência vira estimativa marcada', () => {
  assert.deepEqual(
    extractUsage({ usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 } }),
    { promptTokens: 100, completionTokens: 40, totalTokens: 140, estimated: false });
  assert.deepEqual(
    extractUsage({ usage: { input_tokens: 10, output_tokens: 5 } }),
    { promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false });
  assert.equal(extractUsage({}), null);
  const est = callUsage({}, { system: 'abcd'.repeat(25), messages: [{ content: 'x'.repeat(40) }], outputText: 'y'.repeat(20) });
  assert.equal(est.estimated, true);
  assert.equal(est.promptTokens, 35);
  assert.equal(est.completionTokens, 5);
  assert.equal(estimateTokens(''), 0);
});

test('aggregateUsage soma agentes e preserva eventos sem chaves', () => {
  const agg = aggregateUsage([
    { role: 'Arquiteto', calls: 2, promptTokens: 100, completionTokens: 50, totalTokens: 150, estimatedCalls: 0, measuredCalls: 2, providers: ['groq/m'] },
    { role: 'Revisor/QA', calls: 1, promptTokens: 30, completionTokens: 10, totalTokens: 40, estimatedCalls: 1, measuredCalls: 0, providers: [] },
  ], [{ type: 'http_429', role: 'Arquiteto' }]);
  assert.equal(agg.totalTokens, 190);
  assert.equal(agg.calls, 3);
  assert.equal(agg.estimated, true);
  assert.equal(agg.byAgent.length, 2);
  assert.equal(agg.events[0].type, 'http_429');
  assert.ok(!JSON.stringify(agg).includes('apiKey'));
});

test('anomalias: falha, troca de motor, vazia, 429, rejeitada, custo e duração', () => {
  const base = { id: 'a', status: 'completed', startedAt: '2026-12-11T10:00:00Z', finishedAt: '2026-12-11T10:01:00Z', usage: { calls: 1, totalTokens: 100, estimatedCalls: 0, measuredCalls: 1, events: [] } };
  const others = [
    { ...base, id: 'b' }, { ...base, id: 'c' },
  ];
  const bad = {
    id: 'x', status: 'failed', error: 'boom',
    startedAt: '2026-12-11T10:00:00Z', finishedAt: '2026-12-11T10:10:00Z',
    review: { decision: 'rejected', reason: 'não' },
    report: { llm_engines: { switches: [{ from: 'groq/m', to: 'gemini/g', reason: 'HTTP 429' }] } },
    usage: { calls: 3, totalTokens: 1000, estimatedCalls: 0, measuredCalls: 3,
      events: [{ type: 'empty_response' }, { type: 'http_429' }, { type: 'invalid_json' }] },
  };
  const types = detectAnomalies(bad, [bad, ...others]).map((a) => a.type);
  for (const t of ['failed', 'rejected', 'engine_switch', 'empty_response', 'rate_limit', 'invalid_json', 'high_cost', 'long_duration']) {
    assert.ok(types.includes(t), t);
  }
  assert.deepEqual(detectAnomalies(base, [base, ...others]), []);
  const interrupted = detectAnomalies({ id: 'i', status: 'failed', error: 'Missão interrompida por reinício' }, []);
  assert.equal(interrupted[0].type, 'interrupted');
  const sum = summarizeMonitoring([base, bad]);
  assert.equal(sum.totalTokens, 1100);
  assert.ok(sum.anomalies >= 6);
});

test('missão planning registra usage por agente (real do provedor) no relatório', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({
      choices: [{ message: { content: JSON.stringify({ action: 'finish', result: { plan: 'P', tasks: [], risks: [], estimate: '', recommended_mode: 'docs' } }) } }],
      usage: { prompt_tokens: 321, completion_tokens: 123, total_tokens: 444 },
    }),
  });
  const workdir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-usage-'));
  await fs.writeFile(path.join(workdir, 'index.js'), 'export {};\n');
  try {
    const report = await runTeam({
      llm: { provider: 'openai-compatible', providerKey: 'groq', baseUrl: 'https://example.invalid/v1', apiKey: 'segredo-teste', model: 'm' },
      mission: 'Planejar', workdir, teamMode: 'planning',
    });
    assert.equal(report.usage.totalTokens, 444);
    assert.equal(report.usage.promptTokens, 321);
    assert.equal(report.usage.byAgent[0].role, 'Arquiteto');
    assert.deepEqual(report.usage.byAgent[0].providers, ['groq/m']);
    assert.match(report.report_text, /Consumo de tokens/);
    assert.ok(!JSON.stringify(report).includes('segredo-teste'));
  } finally { globalThis.fetch = originalFetch; }
});

test('lista de missões expõe usage, motor e anomalias (antigas sem medição = null)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-store-'));
  const store = new MissionStore(dir);
  const rec = store.create({ mission: 'X', repo_url: 'https://github.com/a/b', llmMeta: { provider: 'groq', model: 'm' } });
  await store.update(rec.id, {
    status: 'failed', error: 'boom', finishedAt: new Date().toISOString(),
    usage: { calls: 1, promptTokens: 10, completionTokens: 5, totalTokens: 15, estimatedCalls: 0, measuredCalls: 1, byAgent: [], events: [] },
  });
  const old = store.create({ mission: 'antiga', repo_url: 'https://github.com/a/b' });
  const list = store.list();
  const item = list.find((m) => m.id === rec.id);
  assert.equal(item.usage.totalTokens, 15);
  assert.equal(item.llm.provider, 'groq');
  assert.ok(item.anomalies.some((a) => a.type === 'failed'));
  assert.equal(list.find((m) => m.id === old.id).usage, null);
});
