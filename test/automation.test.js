import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_AUTOMATION_RULES, validateAutomationRules, evaluateMission,
  shouldAutoArchive, attemptsToday,
} from '../src/automation.js';

const now = new Date('2026-12-19T12:00:00Z');
const base = (over = {}) => ({
  id: 'm1', mission: 'Corrigir o layout do card', repo_url: 'https://github.com/ClyroLabs/x',
  status: 'completed', orgId: 'org1', createdAt: '2026-12-19T10:00:00Z',
  finishedAt: '2026-12-19T11:00:00Z', usage: { totalTokens: 1000 },
  patch: '--- a/a.js\n+++ b/a.js\n-old\n+new\n',
  report: {
    files_changed: ['src/a.js'], report_text: 'ok',
    verification: { passed: true, retryable: false, feedback: 'ok', blockers: [] },
  },
  automation: { rootId: 'm1', attempt: 1 },
  ...over,
});
const rules = { ...DEFAULT_AUTOMATION_RULES };

test('regras: valida tipos/faixas e ignora chave desconhecida', () => {
  const r = validateAutomationRules({ maxAttemptsPerDay: 2, enabled: true, hacker: 1 });
  assert.equal(r.maxAttemptsPerDay, 2);
  assert.equal(r.hacker, undefined);
  assert.throws(() => validateAutomationRules({ maxAttemptsPerDay: 99 }));
  assert.throws(() => validateAutomationRules({ enabled: 'sim' }));
  assert.throws(() => validateAutomationRules({ deployTarget: 'ftp' }));
});

test('concluída verificada dentro do escopo: publica automaticamente', () => {
  const d = evaluateMission(base(), { rules, missions: [base()], now });
  assert.equal(d.action, 'publish');
});

test('caminho sensível, segredo e envio a terceiro escalam para humano', () => {
  const sens = base({ report: { files_changed: ['supabase/migrations/001.sql'], verification: { passed: true } } });
  assert.equal(evaluateMission(sens, { rules, missions: [sens], now }).action, 'escalate');
  const third = base({ mission: 'Enviar email para os clientes avisando a novidade' });
  const d = evaluateMission(third, { rules, missions: [third], now });
  assert.equal(d.action, 'escalate');
  assert.equal(d.category, 'terceiro');
});

test('falha comum redispara; na 2ª tentativa do dia aborta e escala', () => {
  const failed = base({ status: 'failed', error: 'teste quebrou', report: null });
  assert.equal(evaluateMission(failed, { rules, missions: [failed], now }).action, 'retry');
  const retry = base({
    id: 'm2', status: 'failed', error: 'quebrou de novo', report: null,
    automation: { rootId: 'm1', attempt: 2 },
  });
  const d = evaluateMission(retry, { rules, missions: [failed, retry], now });
  assert.equal(d.action, 'escalate');
  assert.equal(d.category, 'limite-tentativas');
  assert.equal(attemptsToday([failed, retry], retry, now), 2);
});

test('gargalo de acesso/limite não redispara: escala sem gastar token', () => {
  const blocked = base({ status: 'failed', error: 'HTTP 403 permission denied', report: null });
  const d = evaluateMission(blocked, { rules, missions: [blocked], now });
  assert.equal(d.action, 'escalate');
  assert.equal(d.category, 'acesso-ou-limite');
});

test('orçamento estourado corta redisparo e publicação automática', () => {
  const failed = base({ status: 'failed', error: 'x', report: null, usage: { totalTokens: 999999 } });
  assert.equal(evaluateMission(failed, { rules, missions: [failed], now }).category, 'orcamento');
  const done = base({ usage: { totalTokens: 999999 } });
  assert.equal(evaluateMission(done, { rules, missions: [done], now }).action, 'escalate');
});

test('automação desligada e missão rodando: nenhuma ação', () => {
  assert.equal(evaluateMission(base(), { rules: { ...rules, enabled: false }, missions: [], now }).action, 'none');
  assert.equal(evaluateMission(base({ status: 'running' }), { rules, missions: [], now }).action, 'none');
});

test('arquivamento: publicada arquiva; pendente antiga sem decisão não some', () => {
  const pub = base({ publish: { status: 'published' } });
  assert.equal(evaluateMission(pub, { rules, missions: [pub], now }).action, 'archive');
  const old = base({ finishedAt: '2026-12-01T11:00:00Z' });
  assert.equal(shouldAutoArchive(old, rules, now), false);
  const decided = base({ finishedAt: '2026-12-01T11:00:00Z', review: { decision: 'rejected' } });
  assert.equal(shouldAutoArchive(decided, rules, now), true);
});

import { classifyMission, deployDecision } from '../src/automation.js';

test('categoria: ferramenta front/back deploya; geral só publica', () => {
  const tool = base({ mission: 'Construir dashboard de agentes', report: { files_changed: ['src/App.tsx'], verification: { passed: true } } });
  const d = evaluateMission(tool, { rules, missions: [tool], now });
  assert.equal(d.action, 'publish');
  assert.equal(d.category, 'ferramenta');
  assert.equal(d.deploy, true);
  assert.equal(d.deployTarget, 'vercel');
  const doc = base({ mission: 'Atualizar o documento de regras', report: { files_changed: ['docs/regras.md'], verification: { passed: true } } });
  const g = evaluateMission(doc, { rules, missions: [doc], now });
  assert.equal(g.action, 'publish');
  assert.equal(g.category, 'geral');
  assert.equal(g.deploy, false);
  assert.equal(g.deployTarget, 'none');
});

test('categoria: treinamento QuantumX deploya no destino configurado', () => {
  const q = base({
    mission: 'QuantumX: treinamento com benchmark honesto',
    repo_url: 'https://github.com/ClyroLabs/quantumx',
    report: { files_changed: ['benchmark/RESULTADOS.md', 'benchmark/train.py'], verification: { passed: true } },
  });
  assert.equal(classifyMission(q).category, 'treinamento-quantumx');
  const d = evaluateMission(q, { rules: { ...rules, deployTarget: 'render' }, missions: [q], now });
  assert.equal(d.deploy, true);
  assert.equal(d.deployTarget, 'render');
  // Desligar nas regras volta a só publicar.
  const off = deployDecision(q, { ...rules, autoDeployTrainingMissions: false });
  assert.equal(off.deploy, false);
  assert.equal(off.deployTarget, 'none');
});

test('regras de deploy: valida booleanos e destino render', () => {
  const r = validateAutomationRules({ deployTarget: 'render', autoDeployToolMissions: false });
  assert.equal(r.deployTarget, 'render');
  assert.equal(r.autoDeployToolMissions, false);
  assert.equal(r.autoDeployTrainingMissions, true);
  assert.throws(() => validateAutomationRules({ autoDeployTrainingMissions: 'sim' }));
});
