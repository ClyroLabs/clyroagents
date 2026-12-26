import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { StrataState } from '../src/strata-state.js';
import {
  fireTrigger, dispatchEvent, parseSchedule, evaluateDueTriggers, runDueTriggers,
} from '../src/trigger-engine.js';
import {
  executorStatus, setExecutorConfig, markChannelProven, runExecutor,
} from '../src/connector-executor.js';

const actor = { type: 'panel', userId: 'u1', email: 'master@clyro', role: 'master' };
async function freshOrg() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-trigger-'));
  const state = new StrataState(dir, null);
  await state.load();
  return { state, org: state.org('org1') };
}
const auditCollector = () => {
  const entries = [];
  return { entries, audit: (action, target, detail) => entries.push({ action, target, detail }) };
};

test('gatilho ligado dispara e cria ação pendente de aprovação (sem enviar)', async () => {
  const { state, org } = await freshOrg();
  const connector = await state.createConnector('org1',
    { name: 'WhatsApp', type: 'whatsapp', enabled: true }, actor);
  const trigger = await state.createTrigger('org1', {
    name: 'Nova mensagem', type: 'event', event: 'message.received',
    connectorId: connector.id, enabled: true,
    instructions: 'Preparar resposta para aprovação.',
  }, actor);
  const { entries, audit } = auditCollector();
  const result = fireTrigger(org, trigger.id, {
    eventKey: 'msg-1', payload: { from: 'cliente' }, actor, audit,
  });
  assert.equal(result.fired, true);
  assert.equal(result.action.status, 'pending_approval');
  assert.equal(result.action.type, 'message.send');
  assert.equal(result.action.connectorId, connector.id);
  assert.equal(result.action.origin.kind, 'trigger');
  assert.ok(entries.some((e) => e.action === 'trigger.fire'));
});

test('idempotência: mesma chave de evento não duplica ação', async () => {
  const { state, org } = await freshOrg();
  const trigger = await state.createTrigger('org1',
    { name: 'Manual', type: 'manual', enabled: true }, actor);
  const first = fireTrigger(org, trigger.id, { eventKey: 'evt-42', actor });
  const second = fireTrigger(org, trigger.id, { eventKey: 'evt-42', actor });
  assert.equal(first.fired, true);
  assert.equal(second.fired, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.action.id, first.action.id);
  assert.equal(org.businessActions.length, 1);
  // Sem chave, cada disparo manual é um evento novo.
  assert.equal(fireTrigger(org, trigger.id, { actor }).fired, true);
  assert.equal(org.businessActions.length, 2);
});

test('trava: gatilho desligado não dispara; conector apagado falha fechado', async () => {
  const { state, org } = await freshOrg();
  const off = await state.createTrigger('org1',
    { name: 'Desligado', type: 'manual', enabled: false }, actor);
  const blocked = fireTrigger(org, off.id, { eventKey: 'x', actor });
  assert.equal(blocked.fired, false);
  assert.equal(blocked.reason, 'trigger_disabled');
  assert.equal(org.businessActions.length, 0);

  const orphan = await state.createTrigger('org1', {
    name: 'Órfão', type: 'manual', enabled: true, connectorId: 'apagado',
  }, actor);
  const orphanResult = fireTrigger(org, orphan.id, { actor });
  assert.equal(orphanResult.fired, false);
  assert.equal(orphanResult.reason, 'connector_missing');
  assert.equal(org.businessActions.length, 0);
  assert.throws(() => fireTrigger(org, 'inexistente', { actor }), /não encontrado/);
  assert.throws(
    () => fireTrigger(org, off.id, { payload: { token: 'x' }, actor }), /segredo/);
});

test('dispatchEvent dispara só os ligados que casam com o evento', async () => {
  const { state, org } = await freshOrg();
  await state.createTrigger('org1', {
    name: 'Lead A', type: 'event', event: 'lead.created', enabled: true,
  }, actor);
  await state.createTrigger('org1', {
    name: 'Lead B desligado', type: 'event', event: 'lead.created', enabled: false,
  }, actor);
  await state.createTrigger('org1', {
    name: 'Outro evento', type: 'event', event: 'order.paid', enabled: true,
  }, actor);
  const result = dispatchEvent(org, 'lead.created', { eventKey: 'lead-1', actor });
  assert.equal(result.matched, 2);
  assert.equal(result.results.filter((r) => r.fired).length, 1);
  assert.equal(result.results.find((r) => !r.fired).reason, 'trigger_disabled');
  const again = dispatchEvent(org, 'lead.created', { eventKey: 'lead-1', actor });
  assert.equal(again.results.filter((r) => r.duplicate).length, 1);
  assert.equal(org.businessActions.length, 1);
});

test('schedule: parse dos formatos aceitos e rejeição do resto', () => {
  assert.deepEqual(parseSchedule('dias úteis 09:00'),
    { kind: 'weekly', days: [1, 2, 3, 4, 5], hour: 9, minute: 0 });
  assert.deepEqual(parseSchedule('segunda 08:00'),
    { kind: 'weekly', days: [1], hour: 8, minute: 0 });
  assert.deepEqual(parseSchedule('every:2h'), { kind: 'interval', minutes: 120 });
  assert.equal(parseSchedule('quando der'), null);
  assert.equal(parseSchedule(''), null);
});

test('schedule vencido dispara uma vez por slot; varredura repetida não duplica', async () => {
  const { state, org } = await freshOrg();
  // 2026-12-28 é segunda-feira.
  const monday10h = new Date(2026, 11, 28, 10, 0, 0);
  assert.equal(monday10h.getDay(), 1);
  await state.createTrigger('org1', {
    name: 'Relatório', type: 'schedule', schedule: 'segunda 08:00', enabled: true,
  }, actor);
  await state.createTrigger('org1', {
    name: 'Futuro', type: 'schedule', schedule: 'segunda 18:00', enabled: true,
  }, actor);
  await state.createTrigger('org1', {
    name: 'Desligado', type: 'schedule', schedule: 'segunda 08:00', enabled: false,
  }, actor);
  await state.createTrigger('org1', {
    name: 'Ilegível', type: 'schedule', schedule: 'de vez em quando', enabled: true,
  }, actor);

  const evaluation = evaluateDueTriggers(org, { now: monday10h });
  assert.equal(evaluation.due.length, 1);
  assert.equal(evaluation.unparsed.length, 1);

  const run = runDueTriggers(org, { now: monday10h, actor });
  assert.equal(run.results.filter((r) => r.fired).length, 1);
  assert.equal(org.businessActions.length, 1);
  assert.equal(org.businessActions[0].status, 'pending_approval');

  const rerun = runDueTriggers(org, { now: monday10h, actor });
  assert.equal(rerun.due, 0);
  assert.equal(org.businessActions.length, 1);
});

async function approvedAction(state, org) {
  const connector = await state.createConnector('org1',
    { name: 'CRM', type: 'crm', enabled: true }, actor);
  const action = await state.proposeBusinessAction('org1', {
    type: 'crm.update', summary: 'Atualizar lead', connectorId: connector.id,
    payload: { stage: 'contato' },
  }, actor);
  await state.decideBusinessAction('org1', action.id, 'approve', actor, 'ok');
  return { connector, action: org.businessActions.find((a) => a.id === action.id) };
}

test('executor nasce desligado: ação aprovada aguarda e motivo é reportado', async () => {
  const { state, org } = await freshOrg();
  const { action } = await approvedAction(state, org);
  assert.equal(executorStatus(org).config.enabled, false);
  const report = runExecutor(org, { actor });
  assert.equal(report.sent, false);
  assert.equal(report.simulated.length, 0);
  assert.equal(report.blocked[0].reason, 'executor_disabled');
  assert.equal(action.status, 'approved_awaiting_executor');
});

test('flag ligada sem canal provado continua aguardando (channel_not_proven)', async () => {
  const { state, org } = await freshOrg();
  await approvedAction(state, org);
  setExecutorConfig(org, { enabled: true }, actor);
  const report = runExecutor(org, { actor });
  assert.equal(report.simulated.length, 0);
  assert.equal(report.blocked[0].reason, 'channel_not_proven');
});

test('dry-run provado: flag + canal provado simula, registra e NÃO envia', async () => {
  const { state, org } = await freshOrg();
  const { connector, action } = await approvedAction(state, org);
  setExecutorConfig(org, { enabled: true }, actor);
  const channel = markChannelProven(org, connector.id,
    { proven: true, note: 'teste controlado' }, actor);
  assert.equal(channel.proven, true);
  const { entries, audit } = auditCollector();
  const report = runExecutor(org, { actor, audit });
  assert.equal(report.sent, false);
  assert.equal(report.simulated.length, 1);
  assert.equal(report.simulated[0].wouldSend.actionType, 'crm.update');
  assert.deepEqual(report.simulated[0].wouldSend.payload, { stage: 'contato' });
  // Simulação não é execução: continua aguardando executor real.
  assert.equal(action.status, 'approved_awaiting_executor');
  assert.equal(action.execution.status, 'simulated');
  assert.equal(action.execution.sent, false);
  assert.equal(org.executorRuns[0].status, 'simulated');
  assert.ok(entries.some((e) => e.action === 'executor.simulate'));
  // Idempotente: segunda rodada não simula de novo.
  const again = runExecutor(org, { actor });
  assert.equal(again.simulated.length, 0);
  assert.equal(again.blocked[0].reason, 'already_simulated');
});

test('modo real é rejeitado; teto de lote e trava de falha funcionam', async () => {
  const { state, org } = await freshOrg();
  assert.throws(() => setExecutorConfig(org, { mode: 'real' }, actor), /dry-run/);
  const { connector } = await approvedAction(state, org);
  for (let i = 0; i < 3; i += 1) {
    const a = await state.proposeBusinessAction('org1', {
      type: 'crm.update', summary: `Lead ${i}`, connectorId: connector.id,
    }, actor);
    await state.decideBusinessAction('org1', a.id, 'approve', actor);
  }
  setExecutorConfig(org, { enabled: true, batchLimit: 2, maxFailures: 1 }, actor);
  markChannelProven(org, connector.id, { proven: true }, actor);
  const limited = runExecutor(org, { actor });
  assert.equal(limited.simulated.length, 2);
  assert.ok(limited.blocked.some((b) => b.reason === 'batch_limit'));

  // Falha simulada aciona a trava e para o lote.
  const { state: state2, org: org2 } = await freshOrg();
  const setup = await approvedAction(state2, org2);
  const extra = await state2.proposeBusinessAction('org1', {
    type: 'crm.update', summary: 'Outro', connectorId: setup.connector.id,
  }, actor);
  await state2.decideBusinessAction('org1', extra.id, 'approve', actor);
  setExecutorConfig(org2, { enabled: true, maxFailures: 1 }, actor);
  markChannelProven(org2, setup.connector.id, { proven: true }, actor);
  const failed = runExecutor(org2, {
    actor,
    simulate: () => { throw new Error('canal caiu (simulado)'); },
  });
  assert.equal(failed.failed.length, 1);
  assert.equal(failed.stoppedByFailureTrap, true);
  assert.ok(failed.blocked.some((b) => b.reason === 'failure_trap'));
  assert.equal(failed.sent, false);
});
