import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stateToRows, rowsToState, STATE_TABLES } from '../src/state-tables.js';
import { StrataState, API_SCOPES, validateScopesInput } from '../src/strata-state.js';

const actor = { type: 'panel', userId: 'u1', email: 'master@clyro', role: 'master' };

test('mapeamento cobre as 10 tabelas do SQL v6 (6 originais + 4 de negócio)', () => {
  assert.equal(STATE_TABLES.length, 10);
  for (const table of [
    'strata_business_connectors', 'strata_business_triggers',
    'strata_business_actions', 'strata_workspace_settings',
  ]) assert.ok(STATE_TABLES.includes(table), table);
});

test('round-trip sem perda: conectores, gatilhos, ações e settings', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-tables-'));
  const state = new StrataState(dir, null);
  await state.load();
  const connector = await state.createConnector('org1',
    { name: 'WhatsApp', type: 'whatsapp', enabled: true, config: { numero: 'comercial' } }, actor);
  const trigger = await state.createTrigger('org1', {
    name: 'Nova mensagem', type: 'event', event: 'message.received',
    connectorId: connector.id, enabled: true, instructions: 'Preparar resposta.',
  }, actor);
  const action = await state.proposeBusinessAction('org1', {
    type: 'message.send', summary: 'Responder cliente',
    connectorId: connector.id, payload: { texto: 'olá' },
  }, actor);
  await state.decideBusinessAction('org1', action.id, 'approve', actor, 'ok');
  await state.setWorkspaceSettings('org1',
    { llmProvider: 'gemini', tokenBudgetPerDay: 1000 }, actor);

  const rows = stateToRows(state.data);
  assert.deepEqual(Object.keys(rows).sort(), [...STATE_TABLES].sort());
  assert.equal(rows.strata_business_connectors[0].type, 'whatsapp');
  assert.equal(rows.strata_business_connectors[0].enabled, true);
  assert.equal(rows.strata_business_triggers[0].connector_id, connector.id);
  assert.equal(rows.strata_business_actions[0].status, 'approved_awaiting_executor');
  assert.equal(rows.strata_business_actions[0].connector_id, connector.id);
  assert.equal(rows.strata_workspace_settings[0].settings.llmProvider, 'gemini');

  const back = rowsToState(rows);
  const original = state.org('org1');
  assert.deepEqual(back.orgs.org1.connectors, original.connectors);
  assert.deepEqual(back.orgs.org1.triggers, original.triggers);
  assert.deepEqual(back.orgs.org1.businessActions, original.businessActions);
  assert.deepEqual(back.orgs.org1.workspaceSettings, original.workspaceSettings);
  assert.equal(back.orgs.org1.triggers[0].id, trigger.id);
});

test('org antiga sem coleções de negócio mapeia vazio sem quebrar', () => {
  const rows = stateToRows({
    orgs: { legacy: { agentTypes: [], userPermissions: {}, apiKeys: [], audit: [], apiLogs: [] } },
  });
  assert.deepEqual(rows.strata_business_connectors, []);
  assert.deepEqual(rows.strata_workspace_settings, []);
  const back = rowsToState(rows);
  // Org sem nenhuma linha não é inventada na volta.
  assert.equal(back.orgs.legacy, undefined);
});

test('escopo notify:send existe, valida e chave escopada é criada', async () => {
  assert.ok(API_SCOPES.includes('notify:send'));
  assert.deepEqual(validateScopesInput(['notify:send']), ['notify:send']);
  assert.throws(() => validateScopesInput(['notify:tudo']), /Escopo inválido/);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-notify-'));
  const state = new StrataState(dir, null);
  await state.load();
  const { record, secret } = await state.createApiKey('org1',
    { name: 'clyroagents-notify', scopes: ['notify:send'] }, actor);
  assert.deepEqual(record.scopes, ['notify:send']);
  const found = state.findApiKey(secret);
  assert.equal(found.orgId, 'org1');
  assert.ok(found.record.scopes.includes('notify:send'));
});
