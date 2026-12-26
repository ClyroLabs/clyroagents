// tables-shadow e tables (runbook §4): fake PostgREST em memória,
// nenhum envio real. Shadow lê do espelho, grava nas tabelas e mede
// divergência sem mudar o resultado para o cliente; tables é fonte
// com espelho de backup e falha fechada.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StrataState } from '../src/strata-state.js';
import {
  STATE_TABLES, TABLE_PRIMARY_KEYS, stateToRows, normalizeRows,
  validateStateRows, compareRows,
} from '../src/state-tables.js';

const actor = { type: 'panel', userId: 'u1', email: 'master@clyro', role: 'master' };
const supabase = { url: 'https://supabase.test', serviceKey: 'service-role-de-teste' };

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => structuredClone(body),
  };
}

function unquoteEq(raw) {
  const value = raw.replace(/^eq\./, '');
  if (value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return value;
}

// PostgREST mínimo: espelho panel_missions + 16 tabelas strata_*,
// com upsert por PK, delete por filtros eq, paginação e timestamps
// devolvidos em +00:00 (como o Postgres) para provar a normalização.
class FakeSupabase {
  constructor() {
    this.mirror = null;
    this.tables = Object.fromEntries(STATE_TABLES.map((t) => [t, []]));
    this.calls = [];
    this.failTables = false;
    this.afterUpsert = null;
    this.fetch = async (url, options = {}) => {
      const parsed = new URL(url);
      const table = parsed.pathname.split('/').pop();
      const method = options.method || 'GET';
      this.calls.push({ table, method });
      const body = options.body ? JSON.parse(options.body) : null;

      if (table === 'panel_missions') {
        if (method === 'GET') {
          return response(200, this.mirror ? [{ record: this.mirror }] : []);
        }
        this.mirror = structuredClone(body[0].record);
        return response(201, []);
      }
      if (!STATE_TABLES.includes(table)) return response(404, { message: 'not found' });
      if (this.failTables) return response(500, { message: 'falha simulada' });

      const pk = TABLE_PRIMARY_KEYS[table];
      const sameId = (a, b) => pk.every((c) => String(a[c]) === String(b[c]));

      if (method === 'GET') {
        const select = parsed.searchParams.get('select') || '*';
        const limit = Number(parsed.searchParams.get('limit') || 1000);
        const offset = Number(parsed.searchParams.get('offset') || 0);
        const sorted = [...this.tables[table]].sort((a, b) =>
          pk.map((c) => String(a[c])).join('|')
            .localeCompare(pk.map((c) => String(b[c])).join('|')));
        const page = sorted.slice(offset, offset + limit).map((row) => {
          const out = select === '*'
            ? structuredClone(row)
            : Object.fromEntries(select.split(',').map((c) => [c, row[c] ?? null]));
          for (const column of ['updated_at', 'revoked_at', 'created_at', 'proposed_at', 'at', 'marked_at']) {
            if (typeof out[column] === 'string' && out[column].endsWith('Z')) {
              out[column] = out[column].replace(/Z$/, '+00:00');
            }
          }
          return out;
        });
        return response(200, page);
      }
      if (method === 'POST') {
        for (const row of body) {
          const index = this.tables[table].findIndex((r) => sameId(r, row));
          if (index >= 0) this.tables[table][index] = structuredClone(row);
          else this.tables[table].push(structuredClone(row));
        }
        if (this.afterUpsert) this.afterUpsert(table, this);
        return response(201, []);
      }
      if (method === 'DELETE') {
        const filters = pk.map((c) => [c, unquoteEq(parsed.searchParams.get(c) || '')]);
        this.tables[table] = this.tables[table]
          .filter((row) => !filters.every(([c, v]) => String(row[c]) === v));
        return response(204, null);
      }
      return response(405, {});
    };
  }
}

async function makeState(fake, backend, { withSupabase = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-shadow-'));
  const alerts = [];
  const errors = [];
  const state = new StrataState(dir, withSupabase ? supabase : null, fake.fetch, {
    backend,
    logger: { info() {}, warn() {}, error() {} },
    errorLog: { record: (event, fields) => errors.push({ event, ...fields }) },
    alertLog: { record: (list) => alerts.push(...list) },
    retryDelayMs: 0,
    mirrorRetryDelayMs: 0,
    tablePageSize: 2, // força paginação nas leituras das tabelas
  });
  return { state, dir, alerts, errors };
}

test('shadow: lê do espelho, grava nas tabelas e fecha sem divergência', async () => {
  const fake = new FakeSupabase();
  const { state, alerts } = await makeState(fake, 'tables-shadow');
  await state.load();
  assert.equal(state.loadSource, 'vazio');

  const connector = await state.createConnector('org1',
    { name: 'CRM', type: 'crm', enabled: true }, actor);
  await state.createTrigger('org1', {
    name: 'Novo lead', type: 'event', event: 'lead.created',
    connectorId: connector.id, enabled: true,
  }, actor);
  await state.createApiKey('org1', { name: 'integracao', scopes: ['missions:read'] }, actor);
  await state.setUserPermissions('org1', 'u-op', ['missions:read'], actor);

  // Espelho continua a fonte e recebeu tudo.
  assert.equal(fake.mirror.orgs.org1.connectors.length, 1);
  // Tabelas fiéis ao estado (seed de agentes paginado inclusive).
  assert.equal(fake.tables.strata_business_connectors.length, 1);
  assert.equal(fake.tables.strata_business_triggers.length, 1);
  assert.equal(fake.tables.strata_api_keys.length, 1);
  assert.ok(fake.tables.strata_agent_types.length >= 7);
  const status = state.backendStatus();
  assert.equal(status.mode, 'tables-shadow');
  assert.equal(status.lastShadowOk, true);
  assert.deepEqual(status.lastDivergences, []);
  assert.equal(status.shadowFailures, 0);
  assert.equal(alerts.length, 0);

  // Remoção no estado apaga a linha obsoleta nas tabelas.
  await state.removeConnector('org1', connector.id, actor);
  assert.equal(fake.tables.strata_business_connectors.length, 0);
  assert.equal(state.backendStatus().lastShadowOk, true);
});

test('shadow: falha nas tabelas não muda o resultado, mas loga e alerta', async () => {
  const fake = new FakeSupabase();
  const { state, alerts, errors } = await makeState(fake, 'tables-shadow');
  await state.load();
  fake.failTables = true;

  const connector = await state.createConnector('org1',
    { name: 'WhatsApp', type: 'whatsapp' }, actor);
  assert.ok(connector.id, 'operação do cliente conclui');
  assert.equal(fake.mirror.orgs.org1.connectors.length, 1, 'espelho gravou');

  const status = state.backendStatus();
  assert.equal(status.lastShadowOk, false);
  assert.ok(status.shadowFailures >= 1);
  assert.match(status.lastError, /HTTP 500/);
  assert.ok(errors.some((e) => e.event === 'state.shadow_failed'));
  assert.ok(alerts.some((a) => a.rule === 'state_tables_shadow_failed'));
});

test('shadow: divergência é medida, alertada e curada no próximo save', async () => {
  const fake = new FakeSupabase();
  const { state, alerts } = await makeState(fake, 'tables-shadow');
  await state.load();
  // Escritor externo injeta linha extra logo após o upsert.
  fake.afterUpsert = (table, db) => {
    if (table !== 'strata_business_connectors') return;
    if (db.tables[table].some((r) => r.id === 'externo')) return;
    db.tables[table].push({
      organization_id: 'org1', id: 'externo', type: 'crm',
      enabled: false, record: { id: 'externo' }, updated_at: null,
    });
  };

  await state.createConnector('org1', { name: 'CRM', type: 'crm' }, actor);
  let status = state.backendStatus();
  assert.equal(status.lastShadowOk, false);
  assert.equal(status.divergenceRuns, 1);
  assert.deepEqual(status.lastDivergences, [{
    table: 'strata_business_connectors', expected: 1, actual: 2,
    missing: 0, extra: 1, changed: 0,
  }]);
  assert.ok(alerts.some((a) => a.rule === 'state_tables_divergence'));

  // Sem o escritor externo, o retrato inteiro regrava e apaga o extra.
  fake.afterUpsert = null;
  await state.save();
  status = state.backendStatus();
  assert.equal(status.lastShadowOk, true);
  assert.deepEqual(status.lastDivergences, []);
  assert.equal(fake.tables.strata_business_connectors.length, 1);
});

test('shadow: estado inválido não vira escrita parcial nas tabelas', async () => {
  const fake = new FakeSupabase();
  const { state, alerts } = await makeState(fake, 'tables-shadow');
  await state.load();
  await state.createConnector('org1', { name: 'CRM', type: 'crm' }, actor);
  const before = structuredClone(fake.tables);
  const callsBefore = fake.calls.filter((c) => STATE_TABLES.includes(c.table)).length;

  state.org('org1').apiKeys.push({ id: 'quebrada', hash: '', scopes: [] });
  await state.save(); // espelho grava; shadow recusa antes de escrever

  assert.deepEqual(fake.tables, before);
  assert.equal(
    fake.calls.filter((c) => STATE_TABLES.includes(c.table)).length, callsBefore);
  assert.equal(state.backendStatus().lastShadowOk, false);
  assert.match(state.backendStatus().lastError, /key_hash/);
  assert.ok(alerts.some((a) => a.rule === 'state_tables_shadow_failed'));
});

test('tables: fonte nas tabelas, espelho de backup e round-trip', async () => {
  const fake = new FakeSupabase();
  const seed = await makeState(fake, 'tables-shadow');
  await seed.state.load();
  const connector = await seed.state.createConnector('org1',
    { name: 'CRM', type: 'crm', enabled: true }, actor);
  const { record: key } = await seed.state.createApiKey('org1',
    { name: 'integracao', scopes: ['missions:read', 'notify:send'] }, actor);
  await seed.state.setWorkspaceSettings('org1',
    { llmProvider: 'gemini', tokenBudgetPerDay: 1000 }, actor);

  const { state } = await makeState(fake, 'tables');
  await state.load();
  assert.equal(state.loadSource, 'tables');
  assert.equal(state.listConnectors('org1')[0].id, connector.id);
  assert.equal(state.org('org1').apiKeys[0].hash, key.hash);
  assert.equal(state.workspaceSettings('org1').llmProvider, 'gemini');
  assert.deepEqual(state.listAgentTypes('org1').map((t) => t.id),
    ['arquiteto', 'dados', 'plataforma', 'frontend', 'revisor-qa', 'generalista', 'documentacao']);

  const trigger = await state.createTrigger('org1', {
    name: 'Novo lead', type: 'event', event: 'lead.created',
    connectorId: connector.id, enabled: true,
  }, actor);
  assert.equal(fake.tables.strata_business_triggers.length, 1);
  assert.equal(fake.mirror.orgs.org1.triggers[0].id, trigger.id, 'backup no espelho');
  assert.equal(state.backendStatus().lastTablesOk, true);
  assert.equal(state.backendStatus().lastBackupOk, true);

  const again = await makeState(fake, 'tables');
  await again.state.load();
  assert.equal(again.state.listTriggers('org1')[0].id, trigger.id);
  assert.deepEqual(again.state.org('org1').apiKeys, state.org('org1').apiKeys);
});

test('tables: falha ao gravar fecha a operação e não toca o backup', async () => {
  const fake = new FakeSupabase();
  const seed = await makeState(fake, 'tables-shadow');
  await seed.state.load();
  await seed.state.createConnector('org1', { name: 'CRM', type: 'crm' }, actor);

  const { state, alerts } = await makeState(fake, 'tables');
  await state.load();
  fake.failTables = true;
  await assert.rejects(
    () => state.createConnector('org1', { name: 'E-mail', type: 'email' }, actor),
    /tabelas próprias.*sem cair para o espelho velho/s,
  );
  assert.equal(fake.mirror.orgs.org1.connectors.length, 1,
    'backup não fingiu a gravação que a fonte recusou');
  assert.equal(state.backendStatus().lastTablesOk, false);
  assert.ok(alerts.some((a) => a.rule === 'state_tables_failed'
    && a.severity === 'critical'));
});

test('tables: falha ao carregar não cai para o espelho velho', async () => {
  const fake = new FakeSupabase();
  const seed = await makeState(fake, 'mirror');
  await seed.state.load();
  await seed.state.createConnector('org1', { name: 'CRM', type: 'crm' }, actor);
  assert.ok(fake.mirror.orgs.org1, 'espelho populado');

  fake.failTables = true;
  const { state, alerts } = await makeState(fake, 'tables');
  await assert.rejects(() => state.load(), /sem cair para o espelho velho/);
  assert.equal(state.loaded, false);
  assert.deepEqual(state.data.orgs, {}, 'estado velho não foi carregado');
  assert.ok(alerts.some((a) => a.rule === 'state_tables_failed'));

  const semSupabase = await makeState(fake, 'tables', { withSupabase: false });
  await assert.rejects(() => semSupabase.state.load(), /exige SUPABASE_URL/);
  assert.equal(semSupabase.state.loaded, false);
});

test('compareRows/validateStateRows: contagem, conteúdo e malformados', () => {
  const rows = normalizeRows(stateToRows({
    orgs: {
      org1: {
        agentTypes: [{ id: 'a1', name: 'A', updatedAt: '2026-12-26T10:00:00.000Z' }],
        userPermissions: {}, apiKeys: [], audit: [], apiLogs: [],
      },
    },
  }));
  assert.equal(validateStateRows(rows), true);

  // Mesmo instante em outro formato não é divergência.
  const actual = structuredClone(rows);
  actual.strata_agent_types[0].updated_at = '2026-12-26T10:00:00+00:00';
  assert.deepEqual(compareRows(rows, actual), []);

  actual.strata_agent_types[0].record = { id: 'a1', name: 'Mudou' };
  actual.strata_api_logs.push({
    organization_id: 'org1', id: 'extra', api_key_id: null,
    created_at: '2026-12-26T10:00:00.000Z', record: { id: 'extra' },
  });
  const divergences = compareRows(rows, actual);
  assert.deepEqual(divergences, [
    {
      table: 'strata_agent_types', expected: 1, actual: 1,
      missing: 0, extra: 0, changed: 1,
    },
    {
      table: 'strata_api_logs', expected: 0, actual: 1,
      missing: 0, extra: 1, changed: 0,
    },
  ]);

  const broken = normalizeRows(stateToRows({
    orgs: {
      org1: {
        agentTypes: [], userPermissions: {},
        apiKeys: [{ id: 'k1', hash: '', scopes: [] }, { id: 'k1', hash: 'x', scopes: [] }],
        audit: [{ id: 'e1', action: '', at: 'não é data' }], apiLogs: [],
      },
    },
  }));
  assert.throws(() => validateStateRows(broken),
    /key_hash.*identidade duplicada|identidade duplicada.*key_hash/s);
  assert.throws(() => validateStateRows(broken), /action vazia/);
});
