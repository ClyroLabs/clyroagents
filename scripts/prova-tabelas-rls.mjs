// Prova da migração das tabelas RLS em Postgres real local (26/12/2026).
// Não é parte do runtime nem da suíte: exige `embedded-postgres` e `pg`
// instalados num diretório scratch e execução como usuário NÃO-root
// (Postgres recusa root), com PG_PROOF_DIR gravável por esse usuário.
// Espelho sintético (2 orgs, incl. legacy, itens malformados); nenhum
// dado real, nenhum acesso ao Supabase de produção.
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import { rowsToState, STATE_TABLES } from '../src/state-tables.js';

const sql = await fs.readFile(new URL('../../painel-time-agentico/supabase-estrutura-v6-strata-state.sql', import.meta.url), 'utf8');

const orgFull = {
  agentTypes: [{ id: 'arquiteto', name: 'Arquiteto', updatedAt: '2026-12-26T10:00:00.000Z' }, { name: 'sem id (malformado)' }],
  userPermissions: { u1: ['missions:read', 'business:approve'], u2: 'nao-array' },
  apiKeys: [
    { id: 'k1', prefix: 'strata_live_ab', hash: 'hash-ativo', scopes: ['notify:send'], revokedAt: null },
    { id: 'k2', prefix: 'strata_live_cd', hash: 'hash-revogado', scopes: [], revokedAt: '2026-12-20T00:00:00.000Z' },
    { id: 'k3', prefix: 'sem-hash' },
  ],
  audit: [{ id: 'au1', action: 'connector.create', target: 'c1', at: '2026-12-26T11:00:00.000Z' }],
  apiLogs: [{ id: 'log1', apiKeyId: 'k1', at: 'timestamp-invalido' }],
  automationRules: { enabled: true },
  connectors: [{ id: 'c1', type: 'whatsapp', enabled: true, updatedAt: '2026-12-26T10:00:00.000Z' }],
  triggers: [{ id: 't1', type: 'event', connectorId: 'c1', enabled: false, updatedAt: null }],
  businessActions: [{ id: 'a1', type: 'message.send', status: 'pending_approval', connectorId: 'c1', proposedAt: '2026-12-26T11:30:00.000Z' }],
  workspaceSettings: { llmProvider: 'gemini', tokenBudgetPerDay: 1000 },
  triggerEvents: [{ id: 'ev1', triggerId: 't1', eventKey: 'k1', source: 'manual', actionId: 'a1', at: '2026-12-26T11:30:00.000Z', actor: null }],
  executorRuns: [{ id: 'run1', actionId: 'a1', connectorId: 'c1', mode: 'dry-run', status: 'simulated', sent: false, at: '2026-12-26T12:00:00.000Z', actor: null }],
  connectorChannels: { c1: { connectorId: 'c1', proven: true, mode: 'dry-run', note: 'teste', markedAt: '2026-12-26T10:00:00.000Z', markedBy: 'master@clyro' } },
  executorConfig: { enabled: false, mode: 'dry-run', batchLimit: 10, maxFailures: 3 },
  toolSettings: { calculator: { enabled: true, allowedAgentTypes: [], updatedAt: '2026-12-26T10:00:00.000Z', updatedBy: 'master@clyro' } },
  missionConcurrency: { maxConcurrentMissions: 2 },
};
const mirror = { version: 1, orgs: { 'org-uuid-1': orgFull, legacy: { agentTypes: [], userPermissions: {}, apiKeys: [], audit: [], apiLogs: [], automationRules: null, workspaceSettings: null } } };

const epg = new EmbeddedPostgres({ databaseDir: process.env.PG_PROOF_DIR || '/var/tmp/strata-pg-proof/data', user: 'postgres', password: 'proof', port: 55433, persistent: false });
await epg.initialise();
await epg.start();
await epg.createDatabase('strata_proof');
const client = new pg.Client({ host: 'localhost', port: 55433, user: 'postgres', password: 'proof', database: 'strata_proof' });
const notices = [];
client.on('notice', (n) => notices.push(n.message));
await client.connect();
try {
  const ver = (await client.query('select version() as v')).rows[0].v;
  console.log('POSTGRES:', ver.split(' ').slice(0, 2).join(' '));
  // Papéis como no Supabase
  await client.query(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;`);
  await client.query(`grant usage on schema public to anon, authenticated, service_role;
    grant all on all tables in schema public to service_role;
    alter default privileges in schema public grant all on tables to service_role;`);
  await client.query(`create table public.panel_missions (id text primary key, organization_id text, record jsonb, updated_at timestamptz)`);
  await client.query(`insert into public.panel_missions (id, organization_id, record, updated_at) values ('__strata_state__', null, $1::jsonb, now())`, [JSON.stringify(mirror)]);

  await client.query(sql);
  console.log('SQL 1a vez: OK | notices:', JSON.stringify(notices));
  notices.length = 0;
  await client.query(sql);
  console.log('SQL 2a vez (idempotencia): OK | notices:', JSON.stringify(notices));

  // Contagens
  const counts = {};
  for (const t of STATE_TABLES) counts[t] = Number((await client.query(`select count(*)::int as n from public.${t}`)).rows[0].n);
  console.log('CONTAGENS:', JSON.stringify(counts));
  const expected = { strata_agent_types: 1, strata_user_permissions: 1, strata_api_keys: 2, strata_audit_log: 1, strata_api_logs: 1, strata_automation_rules: 1, strata_business_connectors: 1, strata_business_triggers: 1, strata_business_actions: 1, strata_workspace_settings: 1, strata_trigger_events: 1, strata_executor_runs: 1, strata_connector_channels: 1, strata_executor_config: 1, strata_tool_settings: 1, strata_mission_concurrency: 1 };
  assert.deepEqual(counts, expected, 'contagens divergem do esperado (malformados pulados: agentType sem id, permissao nao-array, chave sem hash)');

  // RLS ligado, 0 policies
  const rls = (await client.query(`select c.relname, c.relrowsecurity as rls,
    (select count(*)::int from pg_policies p where p.schemaname='public' and p.tablename=c.relname) as policies
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and c.relname like 'strata\\_%' order by 1`)).rows;
  console.log('RLS:', rls.length, 'tabelas, todas rls=true:', rls.every(r => r.rls), ', policies total:', rls.reduce((a, r) => a + r.policies, 0));
  assert.equal(rls.length, 16); assert.ok(rls.every(r => r.rls && r.policies === 0));

  // Cliente (anon/authenticated) nao le; service_role le
  for (const role of ['anon', 'authenticated']) {
    await client.query(`set role ${role}`);
    let denied = false;
    try { await client.query('select * from public.strata_api_keys'); } catch (e) { denied = /permission denied/.test(e.message); }
    await client.query('reset role');
    console.log(`ROLE ${role}: leitura negada =`, denied);
    assert.ok(denied, `${role} conseguiu ler strata_api_keys`);
  }
  await client.query('set role service_role');
  const svc = (await client.query('select count(*)::int as n from public.strata_api_keys')).rows[0].n;
  await client.query('reset role');
  console.log('ROLE service_role: le', svc, 'chaves');
  assert.equal(svc, 2);

  // Espelho intacto (rollback)
  const mirrorBack = (await client.query(`select record from public.panel_missions where id='__strata_state__'`)).rows[0].record;
  assert.deepEqual(mirrorBack, mirror);
  console.log('ESPELHO: intacto apos migracao');

  // Round-trip: linhas do Postgres -> estado, comparado ao espelho (sem malformados)
  const rows = {};
  for (const t of STATE_TABLES) rows[t] = (await client.query(`select * from public.${t}`)).rows;
  const back = rowsToState(rows).orgs['org-uuid-1'];
  assert.equal(back.agentTypes.length, 1);
  assert.deepEqual(back.userPermissions, { u1: ['missions:read', 'business:approve'] });
  assert.equal(back.apiKeys.length, 2);
  assert.equal(back.connectors[0].id, 'c1');
  assert.equal(back.businessActions[0].status, 'pending_approval');
  assert.deepEqual(back.workspaceSettings, orgFull.workspaceSettings);
  assert.deepEqual(back.triggerEvents, orgFull.triggerEvents);
  assert.deepEqual(back.executorRuns, orgFull.executorRuns);
  assert.deepEqual(back.connectorChannels, orgFull.connectorChannels);
  assert.deepEqual(back.executorConfig, orgFull.executorConfig);
  assert.deepEqual(back.toolSettings, orgFull.toolSettings);
  assert.deepEqual(back.missionConcurrency, orgFull.missionConcurrency);
  console.log('ROUND-TRIP Postgres -> rowsToState: OK (16 colecoes)');
  console.log('PROVA COMPLETA: OK');
} finally {
  await client.end();
  await epg.stop();
}
