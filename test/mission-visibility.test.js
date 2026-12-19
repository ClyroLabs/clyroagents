import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missionVisible } from '../src/mission-visibility.js';
import { validatePersonaSuggestion } from '../src/copilot.js';

const legacy = { orgId: 'org-clyro', ownerEmails: ['brunomarsicano@clyrolabs.tech'] };
const legacyMission = { id: 'm-legada', orgId: null, status: 'awaiting_review' };

test('missão legada: tenant novo (Master) não vê; Clyro vê', () => {
  const novoMaster = { type: 'panel', role: 'master', orgId: 'org-teste', email: 'teste@exemplo.com' };
  assert.equal(missionVisible(novoMaster, legacyMission, legacy), false);
  const clyroMaster = { type: 'panel', role: 'master', orgId: 'org-clyro', email: 'outro@clyrolabs.tech' };
  assert.equal(missionVisible(clyroMaster, legacyMission, legacy), true);
  const dono = { type: 'panel', role: 'master', orgId: 'org-qualquer', email: 'BrunoMarsicano@clyrolabs.tech' };
  assert.equal(missionVisible(dono, legacyMission, legacy), true);
  assert.equal(missionVisible({ type: 'team-key', orgId: 'legacy' }, legacyMission, legacy), true);
  const operadorClyro = { type: 'panel', role: 'operador', orgId: 'org-clyro', email: 'brunomarsicano@clyrolabs.tech' };
  assert.equal(missionVisible(operadorClyro, legacyMission, legacy), false);
  // Sem config legada, painel nenhum vê (falha fechado).
  assert.equal(missionVisible(clyroMaster, legacyMission, {}), false);
});

test('missão com org: só a própria org', () => {
  const m = { id: 'm1', orgId: 'org-a' };
  assert.equal(missionVisible({ type: 'panel', role: 'master', orgId: 'org-a' }, m, legacy), true);
  assert.equal(missionVisible({ type: 'panel', role: 'master', orgId: 'org-b' }, m, legacy), false);
  assert.equal(missionVisible({ type: 'api-key', orgId: 'org-b' }, m, legacy), false);
});

test('copiloto: persona de atendimento não recebe escrita/exec/git', () => {
  const s = validatePersonaSuggestion({
    name: 'Atendente', role: 'atendimento ao cliente',
    instructions: 'Responda clientes com cordialidade.',
    tools: ['list_files', 'read_file', 'write_file', 'edit_file', 'exec', 'git'],
    permissions: ['messages:send'],
  }, ['repo:read', 'repo:write', 'messages:send', 'deploy']);
  assert.deepEqual(s.permissions, ['messages:send']);
  assert.deepEqual(s.tools, []);
  assert.deepEqual(s.effectiveTools, []);
});

test('copiloto: leitura não traz git; escrita exige repo:write', () => {
  const leitura = validatePersonaSuggestion({
    name: 'Revisor', role: 'revisão', instructions: 'Revise.',
    tools: ['list_files', 'read_file', 'write_file', 'exec', 'git'],
    permissions: ['repo:read'],
  }, ['repo:read', 'repo:write']);
  assert.deepEqual(leitura.tools, ['list_files', 'read_file']);
  const semFerramenta = validatePersonaSuggestion({
    name: 'Analista', role: 'análise', instructions: 'Analise.',
    tools: [], permissions: ['repo:read'],
  }, ['repo:read']);
  assert.deepEqual(semFerramenta.tools, []); // nunca "todas" por padrão
});
