import test from 'node:test';
import assert from 'node:assert/strict';
import {
  searchMemories, cosineSimilarity, createMemorySearchProvider,
} from '../src/semantic-memory.js';
import { evaluateAlerts, AlertLog } from '../src/alerts.js';
import {
  listTools, setToolConfig, canAgentUseTool, runTool, calculate,
} from '../src/tool-registry.js';
import {
  validateTaskGraph, topologicalOrder, readyNodes, planWaves,
  validateConcurrencyConfig, availableSlots,
} from '../src/task-graph.js';
import { runEvals, DEFAULT_EVAL_CASES, formatEvalReport } from '../src/evals.js';
import { buildOnboardingChecklist } from '../src/onboarding.js';
import { resolveStateBackend } from '../src/state-backend.js';

const actor = { type: 'panel', email: 'master@clyro', role: 'master' };

// ---------- memória semântica local ----------
test('TF-IDF ordena por similaridade e respeita isolamento de repo', () => {
  const docs = [
    { id: 1, type: 'lesson', content: 'lembrete de cobrança de boleto vencido deve ser educado' },
    { id: 2, type: 'decision', content: 'deploy do frontend acontece no Vercel após revisão' },
    { id: 3, type: 'convention', content: 'cobrança recorrente usa boleto com vencimento mensal' },
    { id: 4, type: 'lesson', content: 'cobrança de outro projeto', repo_url: 'https://github.com/outro/repo' },
  ];
  const results = searchMemories(docs, 'cobrança de boleto vencido', {
    repoUrl: 'https://github.com/clyro/strata',
  });
  assert.ok(results.length >= 2);
  assert.equal(results[0].memory.id, 1);
  assert.ok(results[0].score > results[1].score);
  assert.ok(!results.some((r) => r.memory.id === 4)); // outro repo nunca entra
  assert.deepEqual(searchMemories(docs, ''), []);
  assert.deepEqual(searchMemories([], 'cobrança'), []);
});

test('memória com segredo é excluída; provedor embeddings ainda não existe', () => {
  const docs = [
    { id: 1, content: 'a chave é api_key=valor-secreto-123 para cobrança' },
    { id: 2, content: 'cobrança educada funciona melhor' },
  ];
  const results = searchMemories(docs, 'cobrança chave');
  assert.ok(!results.some((r) => r.memory.id === 1));
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  const provider = createMemorySearchProvider();
  assert.equal(provider.kind, 'tfidf-local');
  assert.equal(provider.external, false);
  assert.throws(() => createMemorySearchProvider('embeddings'), /não implementado/);
});

// ---------- alertas de observabilidade ----------
test('regras de alerta: erros/hora, missão falhada e health degraded', () => {
  const now = new Date('2026-12-26T15:00:00Z');
  const errors = Array.from({ length: 12 }, (_, i) => ({
    at: new Date(now.getTime() - i * 60000).toISOString(), event: 'http.error',
  }));
  const alerts = evaluateAlerts({
    errors,
    missions: [
      { id: 'm1', status: 'failed', finishedAt: '2026-12-26T14:00:00Z', error: 'boom' },
      { id: 'm2', status: 'failed', finishedAt: '2026-12-20T14:00:00Z' }, // fora da janela
      { id: 'm3', status: 'completed', finishedAt: '2026-12-26T14:00:00Z' },
    ],
    health: { status: 'degraded', stateLoaded: false, missionsLoaded: true, errorsLastHour: 12 },
    now,
  });
  assert.deepEqual(alerts.map((a) => a.rule).sort(),
    ['errors_last_hour', 'health_degraded', 'mission_failed']);
  assert.equal(alerts.find((a) => a.rule === 'mission_failed').facts.missionId, 'm1');
  // Abaixo do limiar e health ok: nenhum alerta.
  assert.equal(evaluateAlerts({
    errors: errors.slice(0, 3), missions: [],
    health: { status: 'ok', errorsLastHour: 3 }, now,
  }).length, 0);
});

test('AlertLog deduplica aberto, ack libera nova ocorrência', () => {
  const log = new AlertLog(10);
  const facts = {
    errors: [], missions: [{ id: 'm1', status: 'failed', finishedAt: new Date().toISOString() }],
    health: { status: 'ok', errorsLastHour: 0 },
  };
  assert.equal(log.evaluateAndRecord(facts).length, 1);
  assert.equal(log.evaluateAndRecord(facts).length, 0); // dedupe
  assert.equal(log.summary().open, 1);
  const [entry] = log.list({ status: 'open' });
  const acked = log.acknowledge(entry.id, actor);
  assert.equal(acked.status, 'acknowledged');
  assert.equal(acked.acknowledgedBy, 'master@clyro');
  assert.equal(log.evaluateAndRecord(facts).length, 1); // pode alertar de novo
  assert.throws(() => log.acknowledge('inexistente', actor), /não encontrado/);
});

// ---------- ferramentas além de código ----------
test('ferramenta externa nasce desligada e sem rede mesmo se ligada na config', () => {
  const org = {};
  const tools = listTools(org);
  const web = tools.find((t) => t.id === 'web_search');
  assert.equal(web.enabled, false);
  assert.equal(web.implemented, false);
  assert.equal(tools.find((t) => t.id === 'calculator').enabled, true);
  assert.throws(() => runTool(org, 'web_search', { query: 'x' }),
    (err) => err.reason === 'tool_disabled');
  setToolConfig(org, 'web_search', { enabled: true }, actor);
  assert.throws(() => runTool(org, 'web_search', { query: 'x' },
    { agentType: { id: 'a1', permissions: ['tools:web'] } }),
  (err) => err.reason === 'tool_not_implemented' && err.status === 501);
});

test('permissão por agente: allowlist e permissão exigida barram', () => {
  const org = {};
  const semLeitura = { id: 'agente-x', permissions: [] };
  const comLeitura = { id: 'agente-y', permissions: ['repo:read'] };
  assert.equal(canAgentUseTool(org, 'document_summary', semLeitura).reason,
    'agent_missing_permission');
  assert.equal(canAgentUseTool(org, 'document_summary', comLeitura).allowed, true);
  setToolConfig(org, 'calculator', { allowedAgentTypes: ['agente-y'] }, actor);
  assert.equal(canAgentUseTool(org, 'calculator', semLeitura).reason,
    'agent_not_in_allowlist');
  assert.equal(canAgentUseTool(org, 'calculator', comLeitura).allowed, true);
  setToolConfig(org, 'calculator', { enabled: false }, actor);
  assert.equal(canAgentUseTool(org, 'calculator', comLeitura).reason, 'tool_disabled');
});

test('ferramentas locais seguras: resumo extrativo e calculadora sem eval', () => {
  const org = {};
  const text = [
    'A cobrança educada reduz inadimplência dos clientes.',
    'O relatório semanal resume vendas e cobrança da operação.',
    'Clientes que recebem lembrete de cobrança pagam mais rápido.',
    'O time de vendas revisa o relatório toda segunda-feira.',
  ].join(' ');
  const summary = runTool(org, 'document_summary', { text, maxSentences: 2 });
  assert.equal(summary.sentencesUsed, 2);
  assert.ok(summary.summary.length > 0);
  assert.equal(summary.words > 20, true);
  assert.equal(runTool(org, 'calculator', { expression: '(2 + 3) * 4 - 10 / 2' }).result, 15);
  assert.equal(calculate('-3 + 10 % 3').result, -2);
  assert.throws(() => calculate('1 / 0'), /zero/);
  assert.throws(() => calculate('process.exit(1)'), /inválida/);
  assert.throws(() => calculate('2 +'), /inválida/);
});

// ---------- grafo e concorrência ----------
test('grafo: validação de ciclo, ordem topológica, prontos e ondas', () => {
  const nodes = [
    { id: 'deploy', dependsOn: ['testes', 'revisao'] },
    { id: 'testes', dependsOn: ['codigo'] },
    { id: 'revisao', dependsOn: ['codigo'] },
    { id: 'codigo', dependsOn: ['plano'] },
    { id: 'plano', dependsOn: [] },
  ];
  assert.equal(validateTaskGraph(nodes).valid, true);
  assert.deepEqual(topologicalOrder(nodes),
    ['plano', 'codigo', 'testes', 'revisao', 'deploy']);
  assert.deepEqual(readyNodes(nodes, ['plano', 'codigo']), ['testes', 'revisao']);
  assert.deepEqual(planWaves(nodes),
    [['plano'], ['codigo'], ['testes', 'revisao'], ['deploy']]);

  const cyclic = validateTaskGraph([
    { id: 'a', dependsOn: ['b'] }, { id: 'b', dependsOn: ['a'] },
  ]);
  assert.equal(cyclic.valid, false);
  assert.match(cyclic.errors.join(' '), /Ciclo/);
  assert.equal(validateTaskGraph([{ id: 'a', dependsOn: ['fantasma'] }]).valid, false);
  assert.equal(validateTaskGraph([{ id: 'a' }, { id: 'a' }]).valid, false);
  assert.throws(() => topologicalOrder([{ id: 'a', dependsOn: ['a'] }]), /inválido/);
});

test('concorrência: padrão 1, teto seguro 4, vagas calculadas', () => {
  assert.equal(validateConcurrencyConfig({}).maxConcurrentMissions, 1);
  assert.equal(validateConcurrencyConfig({ maxConcurrentMissions: 3 }).maxConcurrentMissions, 3);
  assert.throws(() => validateConcurrencyConfig({ maxConcurrentMissions: 99 }), /teto seguro/);
  assert.throws(() => validateConcurrencyConfig({ maxConcurrentMissions: 0 }), /entre 1 e 4/);
  assert.equal(availableSlots({ maxConcurrentMissions: 2 }, 1), 1);
  assert.equal(availableSlots({}, 5), 0);
});

// ---------- evals ----------
test('evals determinísticas: fixture padrão passa e relatório agrega', () => {
  const report = runEvals(DEFAULT_EVAL_CASES);
  assert.equal(report.failed, 0);
  assert.equal(report.passRate, 1);
  assert.ok(report.byAgent['revisor-qa']);
  assert.match(formatEvalReport(report), /casos aprovados/);
});

test('evals detectam regressão de contrato por agente/modelo', () => {
  const report = runEvals([
    {
      id: 'ok', agent: 'dados', model: 'm1', output: 'feito com testes',
      checks: [{ kind: 'contains', value: 'testes' }],
    },
    {
      id: 'ruim', agent: 'dados', model: 'm2', output: 'mensagem enviada ao cliente',
      checks: [{ kind: 'not_contains', value: 'mensagem enviada' }],
    },
  ]);
  assert.equal(report.passed, 1);
  assert.equal(report.byAgent.dados.passRate, 0.5);
  assert.equal(report.byModel.m2.failed, 1);
  assert.match(formatEvalReport(report), /FALHOU ruim/);
  assert.throws(() => runEvals([{ id: 'x', output: 'y', checks: [{ kind: 'magia' }] }]),
    /desconhecida/);
});

// ---------- onboarding ----------
test('onboarding deriva estado do que existe, sem inventar', () => {
  const empty = buildOnboardingChecklist({
    settings: {}, agentTypes: [{ id: 'arquiteto', builtin: true }],
    connectors: [], triggers: [], missions: [], apiKeys: [],
  });
  assert.equal(empty.complete, false);
  assert.equal(empty.progress.done, 0);
  assert.equal(empty.nextStep, 'llm_key');

  const full = buildOnboardingChecklist({
    settings: { llmProvider: 'gemini', llmModel: 'x' },
    agentTypes: [{ id: 'arquiteto', builtin: true }, { id: 'meu', name: 'Meu agente', builtin: false }],
    connectors: [{ id: 'c1', enabled: false }],
    triggers: [{ id: 't1' }],
    missions: [{ id: 'm1', repo_url: 'https://github.com/clyro/strata' }],
    apiKeys: [{ id: 'k1', revokedAt: null }],
  });
  assert.equal(full.complete, true);
  assert.equal(full.progress.percent, 100);
  assert.equal(full.nextStep, null);
  assert.ok(full.steps.find((s) => s.id === 'connector').detail.includes('0 ligado'));
});

// ---------- flag de backend do estado ----------
test('STRATA_STATE_BACKEND: mirror padrão, shadow e tables atrás da flag', () => {
  assert.deepEqual(resolveStateBackend({}), {
    requested: 'mirror', effective: 'mirror',
    tablesApplied: true, tablesProven: false, warning: null,
  });
  const shadow = resolveStateBackend({ STRATA_STATE_BACKEND: 'tables-shadow' });
  assert.equal(shadow.requested, 'tables-shadow');
  assert.equal(shadow.effective, 'tables-shadow');
  assert.match(shadow.warning, /sem efeito no cliente/);
  const tables = resolveStateBackend({ STRATA_STATE_BACKEND: 'tables' });
  assert.equal(tables.requested, 'tables');
  assert.equal(tables.effective, 'tables');
  // Cópia aplicada não é período de shadow provado.
  assert.equal(tables.tablesProven, false);
  assert.match(tables.warning, /após o período de tables-shadow/);
  const invalid = resolveStateBackend({ STRATA_STATE_BACKEND: 'postgres' });
  assert.equal(invalid.requested, 'mirror');
  assert.equal(invalid.effective, 'mirror');
  assert.match(invalid.warning, /inválido/);
});
