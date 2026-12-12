import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { TEAM_MODES, resolveTeamMode, suggestTeamMode, teamModeInfo } from '../src/modes.js';
import { runTeam } from '../src/team.js';
import { approveAndPublish, hasPublishableChanges } from '../src/publish.js';
import { MissionStore } from '../src/missions.js';

test('catálogo de modos: estimativas relativas e quem altera código', () => {
  assert.equal(TEAM_MODES.full.estimatePct, 100);
  assert.equal(TEAM_MODES.planning.estimatePct, 15);
  assert.equal(TEAM_MODES.review.estimatePct, 25);
  assert.equal(TEAM_MODES.frontend.estimatePct, 45);
  assert.equal(TEAM_MODES.backend.estimatePct, 45);
  assert.equal(TEAM_MODES['quick-fix'].estimatePct, 30);
  assert.equal(TEAM_MODES.docs.estimatePct, 30);
  assert.equal(TEAM_MODES.planning.modifiesCode, false);
  assert.equal(TEAM_MODES.review.modifiesCode, false);
  for (const mode of Object.values(TEAM_MODES)) {
    assert.ok(mode.agents.length >= 1, mode.id);
    assert.ok(mode.estimatePct <= 100, mode.id);
    if (mode.id !== 'full') assert.ok(mode.estimatePct < 100, mode.id);
  }
  assert.equal(resolveTeamMode(undefined), 'full');
  assert.equal(resolveTeamMode(''), 'full');
  assert.equal(resolveTeamMode('FRONTEND'), 'frontend');
  assert.throws(() => resolveTeamMode('turbo'), /team_mode inválido/);
  assert.equal(teamModeInfo(null).id, 'full');
});

test('sugestão automática por palavras-chave (zero tokens)', () => {
  assert.equal(suggestTeamMode('Planejar a migração do banco'), 'planning');
  assert.equal(suggestTeamMode('Revisar o código de autenticação'), 'review');
  assert.equal(suggestTeamMode('Atualizar o README e a documentação'), 'docs');
  assert.equal(suggestTeamMode('Mudar o layout da tela de login e o CSS'), 'frontend');
  assert.equal(suggestTeamMode('Criar endpoint da API com Supabase'), 'backend');
  assert.equal(suggestTeamMode('Corrigir o bug do botão salvar'), 'frontend'); // botão = domínio frontend
  assert.equal(suggestTeamMode('Corrigir erro no cálculo de frete'), 'quick-fix');
  assert.equal(suggestTeamMode('Construir a plataforma inteira'), 'full');
  assert.equal(suggestTeamMode(''), 'full');
});

// LLM falso via fetch: responde finish conforme o papel no system prompt
// e conta quantos agentes foram chamados.
function fakeLlm(calls) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const system = body.messages?.[0]?.content || body.system || '';
    calls.push(system.slice(0, 120));
    let result;
    if (/SOMENTE PLANEJAMENTO/.test(system)) {
      result = { plan: '## Plano\n1. Passo um', tasks: [{ id: '1', title: 'T', track: 'Geral', files: [], done_when: 'ok' }], risks: ['risco'], estimate: '2 dias', recommended_mode: 'backend' };
    } else if (/AUDITORIA/.test(system)) {
      result = { passed: true, summary: 'Auditoria ok', findings: [{ severity: 'baixa', file: 'a.js', evidence: 'ev', fix: 'corrigir' }], blockers: [] };
    } else if (/Arquiteto/.test(system)) {
      result = { tasks: [
        { id: '1', title: 'T1', track: 'A', files: [], done_when: 'ok' },
        { id: '2', title: 'T2', track: 'B', files: [], done_when: 'ok' },
        { id: '3', title: 'T3', track: 'C', files: [], done_when: 'ok' },
      ], notes: '' };
    } else if (/Revisor|Verificação leve|Revisão leve/.test(system)) {
      result = { passed: true, retryable: false, feedback: 'ok', blockers: [] };
    } else {
      result = { files_changed: [], summary: 'feito', blockers: [] };
    }
    return {
      ok: true, status: 200,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ action: 'finish', result }) } }] }),
    };
  };
  return () => { globalThis.fetch = originalFetch; };
}

const LLM = { provider: 'openai-compatible', baseUrl: 'https://example.invalid/v1', apiKey: 'k', model: 'm' };

async function tempWorkdir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-modes-'));
  await fs.writeFile(path.join(dir, 'index.js'), 'export {};\n');
  return dir;
}

test('roteamento real: planning chama só o Arquiteto e não altera código', async () => {
  const calls = [];
  const restore = fakeLlm(calls);
  const workdir = await tempWorkdir();
  try {
    const report = await runTeam({ llm: LLM, mission: 'Planejar X', workdir, teamMode: 'planning' });
    assert.equal(calls.length, 1);
    assert.equal(report.status, 'completed');
    assert.equal(report.team_mode, 'planning');
    assert.equal(report.estimate_pct, 15);
    assert.deepEqual(report.files_changed, []);
    assert.match(report.report_text, /Só planejamento/);
    assert.match(report.report_text, /Plano detalhado/);
    await assert.rejects(fs.stat(path.join(workdir, 'RELATORIO-MISSAO.md')));
  } finally { restore(); }
});

test('roteamento real: review chama só o Revisor/QA', async () => {
  const calls = [];
  const restore = fakeLlm(calls);
  const workdir = await tempWorkdir();
  try {
    const report = await runTeam({ llm: LLM, mission: 'Auditar o repo', workdir, teamMode: 'review' });
    assert.equal(calls.length, 1);
    assert.match(calls[0], /Revisor\/QA/);
    assert.equal(report.team_mode, 'review');
    assert.deepEqual(report.files_changed, []);
    assert.match(report.report_text, /Achados da auditoria/);
  } finally { restore(); }
});

test('roteamento real: frontend = arquiteto enxuto + 1 engenheiro + revisor (3 chamadas)', async () => {
  const calls = [];
  const restore = fakeLlm(calls);
  const workdir = await tempWorkdir();
  try {
    const report = await runTeam({ llm: LLM, mission: 'Nova tela', workdir, teamMode: 'frontend' });
    assert.equal(calls.length, 3);
    assert.match(calls[0], /Arquiteto \(enxuto\)/);
    assert.match(calls[1], /Engenheiro Frontend/);
    assert.match(calls[2], /Revisor\/QA/);
    assert.equal(report.estimate_pct, 45);
  } finally { restore(); }
});

test('roteamento real: quick-fix pula o Arquiteto (2 chamadas)', async () => {
  const calls = [];
  const restore = fakeLlm(calls);
  const workdir = await tempWorkdir();
  try {
    const report = await runTeam({ llm: LLM, mission: 'Corrigir erro X', workdir, teamMode: 'quick-fix' });
    assert.equal(calls.length, 2);
    assert.match(calls[0], /Engenheiro generalista/);
    assert.match(calls[1], /Verificação leve/);
    assert.equal(report.team_mode, 'quick-fix');
  } finally { restore(); }
});

test('roteamento real: full mantém arquiteto + 3 engenheiros + revisor (5 chamadas)', async () => {
  const calls = [];
  const restore = fakeLlm(calls);
  const workdir = await tempWorkdir();
  try {
    const report = await runTeam({ llm: LLM, mission: 'Missão grande', workdir });
    assert.equal(calls.length, 5);
    assert.equal(report.team_mode, 'full');
    assert.equal(report.estimate_pct, 100);
  } finally { restore(); }
});

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' } },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
  });
}

test('diff vazio: aprovar registra sem push nem deploy', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-publish-'));
  await git(dir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(dir, 'a.txt'), 'oi\n');
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-m', 'base']);
  const baseSha = await git(dir, ['rev-parse', 'HEAD']);

  const store = new MissionStore(dir);
  const record = store.create({ mission: 'Planejar', repo_url: 'https://github.com/ClyroLabs/clyroagents', teamMode: 'planning' });
  record.workdir = dir;
  record.baseSha = baseSha;
  record.baseBranch = 'main';
  record.status = 'completed';

  assert.equal(await hasPublishableChanges(record), false);
  // Sem GIT_PUSH_TOKEN: se tentasse push, falharia — diff vazio não tenta.
  const publish = await approveAndPublish(store, { publish: {} }, record.id, {});
  assert.equal(publish.status, 'approved-no-changes');
  assert.equal(publish.git, null);
  assert.equal(store.get(record.id).review.decision, 'approved');
  // Idempotente.
  const again = await approveAndPublish(store, { publish: {} }, record.id, {});
  assert.equal(again.status, 'approved-no-changes');

  // Com alteração pendente, há o que publicar.
  await fs.writeFile(path.join(dir, 'b.txt'), 'novo\n');
  assert.equal(await hasPublishableChanges(record), true);
});

test('registro da missão guarda o modo e lista expõe (missões antigas = full)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-store-'));
  const store = new MissionStore(dir);
  const m = store.create({ mission: 'Tela nova', repo_url: 'https://github.com/a/b', teamMode: 'frontend' });
  assert.equal(m.teamMode, 'frontend');
  assert.equal(store.list()[0].teamMode, 'frontend');
  const old = store.create({ mission: 'Antiga', repo_url: 'https://github.com/a/b' });
  assert.equal(old.teamMode, 'full');
  assert.throws(() => store.create({ mission: 'X', repo_url: 'https://github.com/a/b', teamMode: 'turbo' }), /team_mode/);
});
