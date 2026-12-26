import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StrataState, USER_PERMISSIONS } from '../src/strata-state.js';
import {
  validateConnectorInput, validateTriggerInput, validateWorkspaceSettings,
  BUSINESS_TEMPLATES,
} from '../src/business-automation.js';

const actor = { type: 'panel', userId: 'u1', email: 'master@clyro', role: 'master' };
async function freshState() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-business-'));
  const state = new StrataState(dir, null);
  await state.load();
  return state;
}

test('permissões de negócio existem e operador não as ganha por padrão', async () => {
  assert.ok(USER_PERMISSIONS.includes('business:manage'));
  assert.ok(USER_PERMISSIONS.includes('business:approve'));
  const state = await freshState();
  assert.ok(!state.permissionsFor('org1', 'op1', 'operator').includes('business:approve'));
  assert.ok(state.permissionsFor('org1', 'm1', 'master').includes('business:manage'));
});

test('conector nasce desligado, com aprovação, e segredo é rejeitado', async () => {
  const state = await freshState();
  const c = await state.createConnector('org1', { name: 'WhatsApp', type: 'whatsapp' }, actor);
  assert.equal(c.enabled, false);
  assert.equal(c.requiresApproval, true);
  assert.throws(() => validateConnectorInput(
    { name: 'X', type: 'email', config: { apiKey: 'abc' } }), /segredo/);
  assert.throws(() => validateConnectorInput({ name: 'X', type: 'fax' }), /type inválido/);
});

test('gatilho exige schedule/event conforme o tipo', () => {
  assert.throws(() => validateTriggerInput({ name: 'T', type: 'schedule' }), /schedule/);
  assert.throws(() => validateTriggerInput({ name: 'T', type: 'event' }), /event/);
  assert.equal(validateTriggerInput({ name: 'T', type: 'manual' }).type, 'manual');
});

test('template instancia conector+gatilho desligados e auditados', async () => {
  const state = await freshState();
  assert.ok(BUSINESS_TEMPLATES.length >= 3);
  const { connector, trigger } = await state.instantiateTemplate('org1', 'atendimento-whatsapp', actor);
  assert.equal(connector.enabled, false);
  assert.equal(trigger.enabled, false);
  assert.equal(trigger.connectorId, connector.id);
  assert.ok(state.org('org1').audit.some((a) => a.action === 'business_template.instantiate'));
  await assert.rejects(() => state.instantiateTemplate('org1', 'inexistente', actor), /não encontrado/);
});

test('ação nasce pendente; aprovar não envia e decisão não reabre', async () => {
  const state = await freshState();
  const c = await state.createConnector('org1', { name: 'CRM', type: 'crm' }, actor);
  const action = await state.proposeBusinessAction('org1',
    { type: 'crm.update', summary: 'Atualizar lead', connectorId: c.id, payload: { stage: 'contato' } }, actor);
  assert.equal(action.status, 'pending_approval');
  const decided = await state.decideBusinessAction('org1', action.id, 'approve', actor, 'ok');
  assert.equal(decided.status, 'approved_awaiting_executor');
  assert.equal(decided.decidedBy, 'master@clyro');
  await assert.rejects(() => state.decideBusinessAction('org1', action.id, 'reject', actor), /já decidida/);
  assert.ok(state.org('org1').audit.some((a) => a.action === 'business_action.approve'
    && /nenhum envio/.test(a.detail)));
});

test('ação com conector de outro workspace ou segredo no payload é negada', async () => {
  const state = await freshState();
  await assert.rejects(() => state.proposeBusinessAction('org1',
    { type: 'message.send', summary: 'Oi', connectorId: 'de-outra-org' }, actor), /não encontrado/);
  await assert.rejects(() => state.proposeBusinessAction('org1',
    { type: 'message.send', summary: 'Oi', payload: { token: 'x' } }), /segredo/);
});

test('configurações do workspace validam tetos e aprovação padrão ligada', async () => {
  const state = await freshState();
  assert.equal(state.workspaceSettings('org1').requireApprovalForExternalActions, true);
  const s = await state.setWorkspaceSettings('org1',
    { llmProvider: 'Gemini', tokenBudgetPerDay: 500000, maxAttemptsPerDay: 2 }, actor);
  assert.equal(s.llmProvider, 'gemini');
  assert.equal(s.tokenBudgetPerDay, 500000);
  assert.throws(() => validateWorkspaceSettings({ maxAttemptsPerDay: 99 }), /entre 0 e 10/);
  assert.throws(() => validateWorkspaceSettings({ llmProvider: 'desconhecido' }), /llmProvider/);
});

test('isolamento: conectores/ações de uma org não vazam para outra', async () => {
  const state = await freshState();
  await state.createConnector('org1', { name: 'A', type: 'email' }, actor);
  assert.equal(state.listConnectors('org2').length, 0);
  assert.equal(state.listBusinessActions('org2').length, 0);
});
