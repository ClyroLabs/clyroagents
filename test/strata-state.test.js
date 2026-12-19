// Strata AI v2: tipos de agente, permissões, chaves de API, rate limit,
// estado derivado, webhook assinado e copiloto de personas.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  StrataState, RateLimiter, seedAgentTypes, effectiveTools, deriveAgentStatus,
  signWebhook, verifyWebhookSignature, sha256Hex, validateWebhookUrl,
  OPERATOR_DEFAULT_PERMISSIONS,
} from '../src/strata-state.js';
import { validatePersonaSuggestion, validateCopilotBrief } from '../src/copilot.js';
import { createTools } from '../src/tools.js';

async function tempState() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-state-'));
  const state = new StrataState(dir, null);
  await state.load();
  return { state, dir };
}

const master = { type: 'panel', role: 'master', userId: 'u-master', email: 'master@clyro.tech' };

test('seed traz o time padrão e operador não aprova por padrão', async () => {
  const { state } = await tempState();
  const types = state.listAgentTypes('org-1');
  assert.deepEqual(types.map((t) => t.id),
    ['arquiteto', 'dados', 'plataforma', 'frontend', 'revisor-qa', 'generalista', 'documentacao']);
  assert.ok(!OPERATOR_DEFAULT_PERMISSIONS.includes('missions:approve'));
  assert.ok(state.permissionsFor('org-1', 'u1', 'master').includes('missions:approve'));
  assert.deepEqual(state.permissionsFor('org-1', 'u1', 'operador'), OPERATOR_DEFAULT_PERMISSIONS);
});

test('CRUD de tipo de agente persiste e audita; padrão não remove', async () => {
  const { state, dir } = await tempState();
  const created = await state.createAgentType('org-1', {
    name: 'Analista de SEO', role: 'SEO técnico', instructions: 'Analise e relate.',
    tools: ['list_files', 'read_file'], permissions: ['repo:read'],
  }, master);
  assert.equal(created.builtin, false);
  const updated = await state.updateAgentType('org-1', created.id, { active: false }, master);
  assert.equal(updated.active, false);
  await assert.rejects(() => state.removeAgentType('org-1', 'arquiteto', master), /não pode ser removido/);
  await state.removeAgentType('org-1', created.id, master);
  assert.equal(state.getAgentType('org-1', created.id), null);
  const actions = state.org('org-1').audit.map((a) => a.action);
  assert.ok(actions.includes('agent_type.create'));
  assert.ok(actions.includes('agent_type.update'));
  assert.ok(actions.includes('agent_type.delete'));
  // Persiste em disco e recarrega.
  const again = new StrataState(dir, null);
  await again.load();
  assert.equal(again.org('org-1').audit.length, state.org('org-1').audit.length);
});

test('validação rejeita ferramenta/permissão fora da lista', async () => {
  const { state } = await tempState();
  await assert.rejects(
    () => state.createAgentType('org-1', { name: 'X', tools: ['rm_rf'] }, master),
    /valor inválido/,
  );
  await assert.rejects(
    () => state.setUserPermissions('org-1', 'u1', ['tudo'], master),
    /Permissão inválida/,
  );
});

test('permissões customizadas substituem o padrão do operador', async () => {
  const { state } = await tempState();
  await state.setUserPermissions('org-1', 'u-op', ['missions:read'], master);
  assert.deepEqual(state.permissionsFor('org-1', 'u-op', 'operador'), ['missions:read']);
  // Master ignora matriz: sempre tudo.
  assert.ok(state.permissionsFor('org-1', 'u-op', 'master').includes('deploy'));
});

test('chave de API: só hash guardado, revogação barra, escopo validado', async () => {
  const { state } = await tempState();
  const { record, secret } = await state.createApiKey('org-1', {
    name: 'Integração teste', scopes: ['missions:read', 'agents:read'],
  }, master);
  assert.ok(secret.startsWith('strata_live_'));
  assert.equal(record.hash, sha256Hex(secret));
  assert.ok(!JSON.stringify(state.data).includes(secret), 'segredo não pode persistir');
  assert.equal(state.publicApiKey(record).hash, undefined);
  const found = state.findApiKey(secret);
  assert.equal(found.orgId, 'org-1');
  assert.equal(state.findApiKey('strata_live_errada'), null);
  await state.revokeApiKey('org-1', record.id, master);
  assert.equal(state.findApiKey(secret), null);
  await assert.rejects(
    () => state.createApiKey('org-1', { name: 'X', scopes: ['admin'] }, master),
    /Escopo inválido/,
  );
});

test('rate limit barra acima do teto e libera depois da janela', () => {
  const limiter = new RateLimiter();
  const now = 1_000_000;
  assert.equal(limiter.check('k', 2, now).ok, true);
  assert.equal(limiter.check('k', 2, now + 1000).ok, true);
  const blocked = limiter.check('k', 2, now + 2000);
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfterSec >= 1);
  assert.equal(limiter.check('k', 2, now + 61000).ok, true);
});

test('ferramenta negada pela permissão é barrada no servidor', async () => {
  const type = { tools: ['list_files', 'read_file', 'write_file', 'exec'], permissions: ['repo:read'] };
  assert.deepEqual(effectiveTools(type), ['list_files', 'read_file']);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-tools-'));
  const tools = createTools(dir, effectiveTools(type));
  const denied = await tools.write_file({ path: 'x.txt', content: 'oi' });
  assert.equal(denied.ok, false);
  assert.match(denied.error, /não permitida/);
  const allowed = await tools.list_files({ path: '.' });
  assert.equal(allowed.ok, true);
});

test('estado derivado: rodando/ocioso/desativado; revisão pendente é indicador, não estado', () => {
  const types = seedAgentTypes();
  types.find((t) => t.id === 'documentacao').active = false;
  const missions = [
    { id: 'm1', mission: 'rodando', status: 'running', phase: 'implement', teamMode: 'full', updatedAt: '2026-12-19T10:00:00Z' },
    { id: 'm2', mission: 'revisar', status: 'completed', phase: 'report', teamMode: 'planning', updatedAt: '2026-12-17T09:00:00Z', finishedAt: '2026-12-17T09:00:00Z' },
    { id: 'm3', mission: 'falhou', status: 'failed', phase: 'error', teamMode: 'review', updatedAt: '2026-12-19T11:00:00Z', finishedAt: '2026-12-19T11:00:00Z' },
    // Arquivada sem decisão NÃO é pendência (arquivar é a saída).
    { id: 'm4', mission: 'arquivada', status: 'completed', phase: 'report', teamMode: 'planning', updatedAt: '2026-12-16T09:00:00Z', finishedAt: '2026-12-16T09:00:00Z', archivedAt: '2026-12-18T09:00:00Z' },
    // Rejeitada (review) e publicada também não são pendência.
    { id: 'm5', mission: 'rejeitada', status: 'completed', phase: 'report', teamMode: 'planning', updatedAt: '2026-12-16T10:00:00Z', finishedAt: '2026-12-16T10:00:00Z', review: { decision: 'rejected' } },
  ];
  const status = Object.fromEntries(deriveAgentStatus(types, missions).map((a) => [a.id, a]));
  assert.equal(status.frontend.state, 'running');
  // Pendência antiga não prende o selo: arquiteto está ocioso, com
  // 1 pendência visível (a arquivada/rejeitada não contam).
  assert.equal(status.arquiteto.state, 'idle');
  assert.equal(status.arquiteto.pendingReview.count, 1);
  assert.equal(status.arquiteto.pendingReview.oldestAt, '2026-12-17T09:00:00Z');
  assert.equal(status.arquiteto.pendingReview.missions[0].id, 'm2');
  assert.equal(status.arquiteto.currentMission, null);
  // Falha é histórico/contador, não estado permanente.
  assert.equal(status['revisor-qa'].state, 'idle');
  assert.equal(status['revisor-qa'].missionsFailed, 1);
  assert.equal(status.generalista.state, 'idle');
  assert.equal(status.documentacao.state, 'disabled');
  assert.equal(status.frontend.currentMission.id, 'm1');
});

test('contadores e lista do agente usam a mesma definição (card × abas)', () => {
  const types = seedAgentTypes();
  const missions = [];
  for (let i = 0; i < 25; i += 1) {
    missions.push({
      id: `f${i}`, mission: `falha ${i}`, status: 'failed', phase: 'error',
      teamMode: 'review', updatedAt: `2026-12-${String(1 + (i % 18)).padStart(2, '0')}T10:00:00Z`,
      finishedAt: '2026-12-18T10:00:00Z', error: 'boom',
    });
  }
  missions.push(
    { id: 'b1', mission: 'bloqueada', status: 'blocked', phase: 'verify', teamMode: 'review', updatedAt: '2026-12-18T11:00:00Z', finishedAt: '2026-12-18T11:00:00Z' },
    { id: 'c1', mission: 'ok', status: 'completed', phase: 'report', teamMode: 'review', updatedAt: '2026-12-18T12:00:00Z', finishedAt: '2026-12-18T12:00:00Z', review: { decision: 'approved' } },
  );
  const qa = deriveAgentStatus(types, missions).find((a) => a.id === 'revisor-qa');
  assert.equal(qa.missionsTotal, 27);
  assert.equal(qa.missionsFailed, 25);
  assert.equal(qa.missionsBlocked, 1);
  assert.equal(qa.missionsCompleted, 1);
  // Lista completa (sem corte de 20): a aba Falhas enxerga as 25.
  assert.equal(qa.missions.length, qa.missionsTotal);
  assert.equal(qa.missions.filter((m) => m.status === 'failed').length, qa.missionsFailed);
  assert.equal(qa.missions.filter((m) => m.status === 'blocked').length, qa.missionsBlocked);
});

test('webhook: assinatura verifica com a chave e rejeita adulteração', () => {
  const secret = 'strata_live_exemplo';
  const body = JSON.stringify({ event: 'mission.finished' });
  const signature = `sha256=${signWebhook(sha256Hex(secret), body)}`;
  assert.equal(verifyWebhookSignature(secret, body, signature), true);
  assert.equal(verifyWebhookSignature(secret, `${body} `, signature), false);
  assert.equal(verifyWebhookSignature('strata_live_outra', body, signature), false);
  assert.throws(() => validateWebhookUrl('http://exemplo.com/hook'), /https/);
  assert.throws(() => validateWebhookUrl('https://127.0.0.1/hook'), /rede privada/);
  assert.equal(validateWebhookUrl('https://exemplo.com/hook'), 'https://exemplo.com/hook');
});

test('copiloto: saída do LLM validada, privilégio mínimo e teto do solicitante', () => {
  const brief = validateCopilotBrief({ niche: 'turismo', goal: 'revisar SEO' });
  assert.equal(brief.niche, 'turismo');
  assert.throws(() => validateCopilotBrief({}), /Descreva/);
  const suggestion = validatePersonaSuggestion({
    name: 'Analista de SEO',
    role: 'SEO técnico',
    instructions: 'Analise o repositório e relate achados. Nunca leia .env.',
    skills: ['SEO', 'performance', 'x'.repeat(200)],
    tools: ['list_files', 'read_file', 'write_file', 'ferramenta_inventada'],
    // LLM pede demais: deploy/supabase fora do teto do operador somem.
    permissions: ['repo:read', 'repo:write', 'deploy', 'supabase:write', 'admin'],
    provider: 'provedor-inventado',
    model: '',
    rationale: 'Só leitura basta.',
  }, ['repo:read']);
  assert.deepEqual(suggestion.permissions, ['repo:read']);
  assert.ok(!suggestion.tools.includes('ferramenta_inventada'));
  assert.deepEqual(suggestion.effectiveTools, ['list_files', 'read_file']);
  assert.equal(suggestion.provider, '');
  assert.ok(suggestion.skills.every((s) => s.length <= 80));
  assert.throws(() => validatePersonaSuggestion(null, ['repo:read']), /não entregou/);
  assert.throws(() => validatePersonaSuggestion({ name: '' }, ['repo:read']), /obrigatório/);
});
