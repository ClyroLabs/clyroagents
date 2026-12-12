import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  EFFORT_LEVELS, resolveEffortLevel, effortLevelInfo, combinedEstimatePct,
} from '../src/modes.js';
import { runTeam, budgetFor } from '../src/team.js';
import { MissionStore } from '../src/missions.js';

test('catálogo de dedicação: multiplicadores e reparos por nível', () => {
  assert.equal(EFFORT_LEVELS.prototype.multiplier, 0.45);
  assert.equal(EFFORT_LEVELS.medium.multiplier, 1);
  assert.equal(EFFORT_LEVELS.full.multiplier, 1.75);
  assert.equal(EFFORT_LEVELS.prototype.repairRounds, 0);
  assert.equal(EFFORT_LEVELS.medium.repairRounds, 1);
  assert.equal(EFFORT_LEVELS.full.repairRounds, 2);
  assert.equal(resolveEffortLevel(undefined), 'medium');
  assert.equal(resolveEffortLevel(''), 'medium');
  assert.equal(resolveEffortLevel('FULL'), 'full');
  assert.equal(resolveEffortLevel(' Prototype '), 'prototype');
  assert.throws(() => resolveEffortLevel('turbo'), /effort_level inválido/);
  assert.equal(effortLevelInfo(null).id, 'medium');
});

test('matriz team_mode × dedicação (estimativa combinada)', () => {
  // Referência: time completo em nível médio = 100%.
  assert.equal(combinedEstimatePct('full', 'medium'), 100);
  assert.equal(combinedEstimatePct('full', 'prototype'), 45);
  assert.equal(combinedEstimatePct('full', 'full'), 175);
  assert.equal(combinedEstimatePct('planning', 'prototype'), 7);
  assert.equal(combinedEstimatePct('planning', 'medium'), 15);
  assert.equal(combinedEstimatePct('planning', 'full'), 26);
  assert.equal(combinedEstimatePct('quick-fix', 'prototype'), 14);
  assert.equal(combinedEstimatePct('frontend', 'full'), 79);
  assert.equal(combinedEstimatePct('review', 'prototype'), 11);
  // Ausente = medium (compatível com missões antigas).
  assert.equal(combinedEstimatePct('backend', undefined), 45);
});

test('orçamentos escalam com o nível (passos, tokens, contexto)', () => {
  const base = { maxSteps: 50, maxTokens: 4096, contextChars: 100000 };
  const proto = budgetFor(base, 50, EFFORT_LEVELS.prototype);
  const med = budgetFor(base, 50, EFFORT_LEVELS.medium);
  const full = budgetFor(base, 50, EFFORT_LEVELS.full);
  assert.deepEqual(med, base);
  assert.ok(proto.maxSteps < med.maxSteps && med.maxSteps < full.maxSteps);
  assert.ok(proto.maxTokens < med.maxTokens && med.maxTokens < full.maxTokens);
  assert.ok(proto.contextChars < med.contextChars && med.contextChars < full.contextChars);
  assert.equal(proto.maxSteps, 28); // 50 × 0,55
  assert.equal(full.maxSteps, 75); // 50 × 1,5
  // Sem esforço: comportamento anterior (teto global).
  assert.equal(budgetFor(base, 30).maxSteps, 30);
});

// LLM falso: verificador reprova nas N primeiras verificações (retryable),
// depois aprova — para contar rodadas de reparo por nível.
function fakeLlm(calls, { failVerifications = 0 } = {}) {
  const originalFetch = globalThis.fetch;
  let verifications = 0;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const system = body.messages?.[0]?.content || body.system || '';
    const user = body.messages?.[1]?.content || '';
    calls.push({ system, user, maxTokens: body.max_tokens });
    let result;
    if (/SOMENTE PLANEJAMENTO/.test(system)) {
      result = { plan: '## Plano', tasks: [], risks: [], estimate: '', recommended_mode: 'full' };
    } else if (/Arquiteto/.test(system)) {
      result = { tasks: [{ id: '1', title: 'T', track: 'A', files: [], done_when: 'ok' }], notes: '' };
    } else if (/^Você é o (Revisor|Verificação leve|Revisão leve)/.test(system)) {
      verifications += 1;
      result = verifications <= failVerifications
        ? { passed: false, retryable: true, feedback: 'corrigir X', blockers: [] }
        : { passed: true, retryable: false, feedback: 'ok', blockers: [] };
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-effort-'));
  await fs.writeFile(path.join(dir, 'index.js'), 'export {};\n');
  return dir;
}

test('reparo por nível: prototype não repara, medium 1 rodada, full até 2', async () => {
  // quick-fix: engenheiro + verificação leve por rodada.
  for (const [level, failVerifications, expectedCalls, expectedStatus] of [
    ['prototype', 1, 2, 'blocked'], // reprova e não há reparo
    ['medium', 1, 4, 'completed'], // 1 reparo + 2ª verificação aprova
    ['medium', 2, 4, 'blocked'], // só 1 rodada: 2ª reprovação bloqueia
    ['full', 2, 6, 'completed'], // 2 reparos + 3ª verificação aprova
  ]) {
    const calls = [];
    const restore = fakeLlm(calls, { failVerifications });
    try {
      const report = await runTeam({
        llm: LLM, mission: 'Corrigir erro', workdir: await tempWorkdir(),
        teamMode: 'quick-fix', effortLevel: level,
      });
      assert.equal(calls.length, expectedCalls, `${level} fail=${failVerifications}`);
      assert.equal(report.status, expectedStatus, `${level} fail=${failVerifications}`);
      assert.equal(report.effort_level, level);
    } finally { restore(); }
  }
});

test('prompt e relatório registram o nível; estimativa combinada no relatório', async () => {
  const calls = [];
  const restore = fakeLlm(calls);
  try {
    const report = await runTeam({
      llm: LLM, mission: 'Planejar X', workdir: await tempWorkdir(),
      teamMode: 'planning', effortLevel: 'prototype',
    });
    assert.match(calls[0].user, /NÍVEL DE DEDICAÇÃO: PROTOTIPAL/);
    assert.match(calls[0].user, /plano enxuto/);
    assert.equal(report.effort_level, 'prototype');
    assert.equal(report.estimate_pct, 7);
    assert.match(report.report_text, /Nível de dedicação:\*\* Prototipal/);
    assert.match(report.report_text, /estimativa combinada ~7%/);
  } finally { restore(); }

  const calls2 = [];
  const restore2 = fakeLlm(calls2);
  try {
    const report = await runTeam({
      llm: LLM, mission: 'Planejar X', workdir: await tempWorkdir(),
      teamMode: 'planning', effortLevel: 'full',
    });
    assert.match(calls2[0].user, /NÍVEL DE DEDICAÇÃO: COMPLETO/);
    assert.match(calls2[0].user, /plano mais detalhado possível/);
    assert.equal(report.estimate_pct, 26);
    // max_tokens do planejador escala: 4096 × 1,5.
    assert.equal(calls2[0].maxTokens, 6144);
  } finally { restore2(); }
});

test('registro guarda effortLevel e lista expõe estimativa combinada', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-effort-store-'));
  const store = new MissionStore(dir);
  const m = store.create({
    mission: 'Tela', repo_url: 'https://github.com/a/b',
    teamMode: 'frontend', effortLevel: 'full',
  });
  assert.equal(m.effortLevel, 'full');
  const listed = store.list()[0];
  assert.equal(listed.effortLevel, 'full');
  assert.equal(listed.estimatePct, 79);
  const old = store.create({ mission: 'Antiga', repo_url: 'https://github.com/a/b' });
  assert.equal(old.effortLevel, 'medium');
  assert.throws(
    () => store.create({ mission: 'X', repo_url: 'https://github.com/a/b', effortLevel: 'turbo' }),
    /effort_level/,
  );
});
