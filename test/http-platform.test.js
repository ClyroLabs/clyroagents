import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Integração HTTP local (sem rede externa): sobe o server.js em modo
// aberto de desenvolvimento explícito, com LLM falso e notificação
// desativada, e exercita as rotas novas + o escopo notify:send.
// Nenhum envio real acontece: notify sem configuração responde
// sent:false/reason=desativado, e o executor é dry-run.

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function bootServer() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-http-'));
  const port = 20000 + (process.pid % 15000);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port), HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ALLOW_OPEN_DEV: 'true',
      LLM_API_KEY: 'dummy-local-test',
      TEAM_API_KEY: '',
      SUPABASE_URL: '', SUPABASE_SERVICE_KEY: '',
      WHATSAPP_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '', WHATSAPP_TO: '',
      STRATA_STATE_BACKEND: 'tables-shadow',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return { child, base, logs: () => logs };
    } catch { /* ainda subindo */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill('SIGKILL');
  throw new Error(`Servidor não subiu. Logs:\n${logs}`);
}

async function call(base, method, route, { body, headers = {} } = {}) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* texto puro */ }
  return { status: res.status, json, text };
}

test('rotas novas da v2.6.0 respondem com as travas certas', async (t) => {
  const { child, base } = await bootServer();
  t.after(() => child.kill('SIGKILL'));

  const health = await call(base, 'GET', '/health');
  assert.equal(health.json.version, '2.6.0');

  // Onboarding/evals/memória/ferramentas/grafo/concorrência.
  const onboarding = await call(base, 'GET', '/onboarding');
  assert.equal(onboarding.status, 200);
  assert.equal(onboarding.json.onboarding.nextStep, 'llm_key');

  const evals = await call(base, 'GET', '/evals');
  assert.equal(evals.json.report.failed, 0);

  const memory = await call(base, 'POST', '/memory/search', {
    body: {
      query: 'cobrança de boleto',
      memories: [
        { id: 1, content: 'lembrete de cobrança de boleto vencido' },
        { id: 2, content: 'deploy do frontend no vercel' },
      ],
    },
  });
  assert.equal(memory.json.provider, 'tfidf-local');
  assert.equal(memory.json.results[0].memory.id, 1);

  const tools = await call(base, 'GET', '/tools');
  assert.equal(tools.json.tools.find((x) => x.id === 'web_search').enabled, false);
  const calc = await call(base, 'POST', '/tools/calculator/run',
    { body: { input: { expression: '2 * (3 + 4)' } } });
  assert.equal(calc.json.result.result, 14);
  const web = await call(base, 'POST', '/tools/web_search/run',
    { body: { input: { query: 'x' } } });
  assert.equal(web.status, 403);

  const graph = await call(base, 'POST', '/platform/task-graph/validate', {
    body: { nodes: [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }] },
  });
  assert.deepEqual(graph.json.order, ['a', 'b']);
  const concurrency = await call(base, 'GET', '/platform/concurrency');
  assert.equal(concurrency.json.concurrency.maxConcurrentMissions, 1);
  assert.equal(concurrency.json.queue, 'serial');

  // Observabilidade: alertas só registro + flag de backend reportada.
  const observability = await call(base, 'GET', '/observability');
  assert.equal(observability.json.stateBackend.requested, 'tables-shadow');
  assert.equal(observability.json.stateBackend.effective, 'tables-shadow');
  assert.equal(observability.json.stateBackend.runtime.mode, 'tables-shadow');
  const alerts = await call(base, 'GET', '/observability/alerts');
  assert.equal(alerts.status, 200);
  assert.match(alerts.json.note, /nenhum alerta externo/);

  // Motor de gatilhos + executor dry-run de ponta a ponta.
  const connector = await call(base, 'POST', '/business/connectors', {
    body: { name: 'CRM', type: 'crm', enabled: true },
  });
  assert.equal(connector.status, 201);
  const connectorId = connector.json.connector.id;
  const trigger = await call(base, 'POST', '/business/triggers', {
    body: {
      name: 'Novo lead', type: 'event', event: 'lead.created',
      connectorId, enabled: true, instructions: 'Preparar abordagem.',
    },
  });
  const triggerId = trigger.json.trigger.id;

  const fired = await call(base, 'POST', '/business/events', {
    body: { event: 'lead.created', eventKey: 'lead-1', payload: { nome: 'Teste' } },
  });
  assert.equal(fired.json.results[0].fired, true);
  assert.equal(fired.json.sent, false);
  const duplicate = await call(base, 'POST', '/business/events', {
    body: { event: 'lead.created', eventKey: 'lead-1' },
  });
  assert.equal(duplicate.json.results[0].duplicate, true);

  const actions = await call(base, 'GET', '/business/actions?status=pending_approval');
  assert.equal(actions.json.actions.length, 1);
  const actionId = actions.json.actions[0].id;
  const approved = await call(base, 'POST', `/business/actions/${actionId}/approve`,
    { body: { note: 'ok' } });
  assert.equal(approved.json.sent, false);

  // Executor desligado por padrão: aguarda com motivo.
  const blockedRun = await call(base, 'POST', '/business/executor/run', { body: {} });
  assert.equal(blockedRun.json.report.blocked[0].reason, 'executor_disabled');
  assert.equal(blockedRun.json.report.sent, false);

  // Liga flag + marca canal provado: simula, não envia.
  await call(base, 'PUT', '/business/executor', { body: { enabled: true } });
  const noChannel = await call(base, 'POST', '/business/executor/run', { body: {} });
  assert.equal(noChannel.json.report.blocked[0].reason, 'channel_not_proven');
  await call(base, 'POST', `/business/connectors/${connectorId}/channel`,
    { body: { proven: true, note: 'teste controlado' } });
  const simulated = await call(base, 'POST', '/business/executor/run', { body: {} });
  assert.equal(simulated.json.report.simulated.length, 1);
  assert.equal(simulated.json.report.sent, false);
  const runs = await call(base, 'GET', '/business/executor/runs');
  assert.equal(runs.json.runs[0].status, 'simulated');
  assert.equal(runs.json.runs[0].sent, false);

  const due = await call(base, 'POST', '/business/triggers/evaluate-due', { body: {} });
  assert.equal(due.status, 200);
  const manualFire = await call(base, 'POST', `/business/triggers/${triggerId}/fire`,
    { body: { eventKey: 'manual-1' } });
  assert.equal(manualFire.json.fired, true);
});

test('notify:send: chave escopada passa, sem escopo 403, sem credencial 401, rota legada intacta', async (t) => {
  const { child, base } = await bootServer();
  t.after(() => child.kill('SIGKILL'));

  const created = await call(base, 'POST', '/api-keys', {
    body: { name: 'clyroagents-notify', scopes: ['notify:send'] },
  });
  assert.equal(created.status, 201);
  const secret = created.json.secret;
  assert.ok(secret.startsWith('strata_live_'));

  // Com escopo: autentica e chega ao notify (desativado neste ambiente,
  // logo sent:false sem rede). 502 = auth ok, canal não configurado.
  const allowed = await call(base, 'POST', '/api/v1/notify/whatsapp', {
    body: { title: 'teste', summary: 'smoke' },
    headers: { Authorization: `Bearer ${secret}` },
  });
  assert.equal(allowed.status, 502);
  assert.equal(allowed.json.sent, false);
  assert.equal(allowed.json.reason, 'desativado');

  const noScope = await call(base, 'POST', '/api-keys', {
    body: { name: 'so-leitura', scopes: ['missions:read'] },
  });
  const denied = await call(base, 'POST', '/api/v1/notify/whatsapp', {
    body: { title: 'teste' },
    headers: { Authorization: `Bearer ${noScope.json.secret}` },
  });
  assert.equal(denied.status, 403);

  const anonymous = await call(base, 'POST', '/api/v1/notify/whatsapp',
    { body: { title: 'teste' } });
  assert.equal(anonymous.status, 401);

  // Chave escopada fora da /api/v1 continua barrada (rota legada não muda).
  const legacyWithApiKey = await call(base, 'POST', '/notify/whatsapp', {
    body: { title: 'teste' },
    headers: { Authorization: `Bearer ${secret}` },
  });
  assert.equal(legacyWithApiKey.status, 401);

  // Rota legada segue viva para Master/chave legada (aqui, open-dev master).
  const legacy = await call(base, 'POST', '/notify/whatsapp',
    { body: { title: 'teste', summary: 'legado' } });
  assert.equal(legacy.status, 502);
  assert.equal(legacy.json.sent, false);
});
