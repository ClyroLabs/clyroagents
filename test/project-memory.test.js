import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  normalizeRepoUrl, validateProjectMemories, selectProjectMemories,
  memoryPrompt, containsSecret, parseLearnings, dedupeLearnings,
  extractLearnings, MAX_PROJECT_MEMORIES,
} from '../src/memory.js';
import { runTeam } from '../src/team.js';
import { MissionStore, enqueueMission } from '../src/missions.js';

const REPO = 'https://github.com/ClyroLabs/clyromed.git';

test('normalizeRepoUrl: https/git@/www/.git/barra/caixa viram a mesma chave', () => {
  const expected = 'github.com/clyrolabs/clyromed';
  assert.equal(normalizeRepoUrl('https://github.com/ClyroLabs/ClyroMed.git'), expected);
  assert.equal(normalizeRepoUrl('https://www.github.com/clyrolabs/clyromed/'), expected);
  assert.equal(normalizeRepoUrl('git@github.com:ClyroLabs/clyromed.git'), expected);
  assert.equal(normalizeRepoUrl('ssh://git@github.com/ClyroLabs/clyromed.git'), expected);
  assert.equal(normalizeRepoUrl('http://github.com/clyrolabs/clyromed'), expected);
  assert.equal(normalizeRepoUrl(''), '');
  assert.equal(normalizeRepoUrl(null), '');
  assert.notEqual(normalizeRepoUrl('https://github.com/ClyroLabs/outro'), expected);
});

test('containsSecret: barra padrões de chave/token, não menções legítimas', () => {
  assert.equal(containsSecret(`chave sk-${'a'.repeat(24)} no código`), true);
  assert.equal(containsSecret(`token ghp_${'b'.repeat(30)}`), true);
  assert.equal(containsSecret(`github_pat_${'c'.repeat(30)}`), true);
  assert.equal(containsSecret(`AKIA${'D'.repeat(16)}`), true);
  assert.equal(containsSecret(`Authorization: Bearer ${'e'.repeat(24)}`), true);
  assert.equal(containsSecret('api_key=valor-secreto-123'), true);
  assert.equal(containsSecret('senha: hunter2hunter'), true);
  assert.equal(containsSecret('password=abc12345'), true);
  assert.equal(containsSecret(`eyJ${'f'.repeat(12)}.${'g'.repeat(12)}.${'h'.repeat(8)}`), true);
  // Menções sem valor não são segredo.
  assert.equal(containsSecret('Nunca commitar a api_key nem a senha do banco'), false);
  assert.equal(containsSecret('Usar Bearer token via header de autorização'), false);
  assert.equal(containsSecret('Trocar a senha periodicamente e usar RLS no Supabase'), false);
  assert.equal(containsSecret(''), false);
});

test('validateProjectMemories: formas aceitas, descarte de inválidos/segredos', () => {
  assert.deepEqual(validateProjectMemories(undefined), { enabled: true, memories: [] });
  assert.deepEqual(validateProjectMemories(false), { enabled: false, memories: [] });

  const direct = validateProjectMemories([
    { type: 'convention', content: '  Usar   pt-BR nos relatórios  ', repo_url: REPO },
    { type: 'decision', content: 'Next.js + FastAPI + Supabase' },
    { type: 'invalido', content: 'tipo desconhecido é descartado' },
    { type: 'lesson', content: `vazou sk-${'a'.repeat(24)}` },
    { type: 'lesson', content: 'x'.repeat(501) },
    { type: 'architecture', content: '' },
    'lixo',
    { type: 'convention', content: 'Usar pt-BR nos relatórios', repo_url: REPO }, // duplicada
  ]);
  assert.equal(direct.enabled, true);
  assert.equal(direct.memories.length, 2);
  assert.equal(direct.memories[0].content, 'Usar pt-BR nos relatórios');
  assert.equal(direct.memories[0].repo_url, 'github.com/clyrolabs/clyromed');

  const wrapped = validateProjectMemories({ enabled: true, memories: [{ type: 'lesson', content: 'Lição válida' }] });
  assert.equal(wrapped.memories.length, 1);

  // Toggle desligado: nada entra, mesmo com memórias enviadas.
  const off = validateProjectMemories({ enabled: false, memories: [{ type: 'lesson', content: 'Não usar' }] });
  assert.deepEqual(off, { enabled: false, memories: [] });
});

test('validateProjectMemories: tipo errado do contêiner e excesso dão erro claro', () => {
  assert.throws(() => validateProjectMemories('memórias'), /project_memory inválido/);
  assert.throws(() => validateProjectMemories(42), /project_memory inválido/);
  assert.throws(() => validateProjectMemories({ enabled: 'sim', memories: [] }), /enabled inválido/);
  assert.throws(() => validateProjectMemories({ memories: 'não-lista' }), /memories inválido/);
  const many = Array.from({ length: MAX_PROJECT_MEMORIES + 1 }, (_, i) => (
    { type: 'lesson', content: `Lição número ${i} do projeto` }
  ));
  assert.throws(() => validateProjectMemories(many), /máximo de 8 memórias/);
});

test('selectProjectMemories: isolamento por repo, relevância, recência, top-k e teto', () => {
  const all = [
    { type: 'convention', content: 'CSS usa variáveis do tema escuro', repo_url: REPO, created_at: '2026-12-10T00:00:00Z' },
    { type: 'architecture', content: 'Login usa Supabase Auth com RLS', repo_url: REPO, created_at: '2026-11-01T00:00:00Z' },
    { type: 'decision', content: 'Login do outro projeto usa Firebase', repo_url: 'https://github.com/outro/projeto', created_at: '2026-12-11T00:00:00Z' },
    { type: 'convention', content: 'Relatórios sempre em pt-BR', created_at: '2026-12-09T00:00:00Z' }, // workspace
  ];
  const selected = selectProjectMemories(all, 'git@github.com:ClyroLabs/clyromed.git', 'Corrigir o login com Supabase');
  assert.equal(selected.length, 3); // outro repo fora
  assert.match(selected[0].content, /Supabase Auth/); // relevância vence recência
  assert.ok(!selected.some((m) => /Firebase/.test(m.content)));

  // Empate de relevância: mais recente primeiro.
  const tie = selectProjectMemories([
    { type: 'lesson', content: 'Primeira lição antiga registrada', created_at: '2026-01-01T00:00:00Z' },
    { type: 'lesson', content: 'Segunda lição recente registrada', created_at: '2026-12-01T00:00:00Z' },
  ], REPO, 'missão sem palavras em comum');
  assert.match(tie[0].content, /recente/);

  // Top-k.
  assert.equal(selectProjectMemories(all, REPO, 'login supabase', 2).length, 2);

  // Teto de caracteres: pula a que não cabe e tenta uma menor depois.
  const capped = selectProjectMemories([
    { type: 'lesson', content: `login ${'a'.repeat(494)}` },
    { type: 'lesson', content: `login ${'b'.repeat(494)}` },
    { type: 'lesson', content: 'login curto' },
  ], REPO, 'login', 8, 1000);
  assert.equal(capped.length, 2);
  assert.match(capped[1].content, /curto/);

  // Segredo nunca é selecionado, mesmo vindo direto sem validate.
  const secret = selectProjectMemories(
    [{ type: 'lesson', content: `login com sk-${'a'.repeat(24)}` }], REPO, 'login',
  );
  assert.equal(secret.length, 0);
});

test('memoryPrompt: bloco pt-BR com tipos, vazio sem memórias, teto respeitado', () => {
  assert.equal(memoryPrompt([]), '');
  assert.equal(memoryPrompt(null), '');
  const prompt = memoryPrompt([
    { type: 'convention', content: 'Commits em pt-BR' },
    { type: 'lesson', content: `não usar sk-${'a'.repeat(24)}` },
  ]);
  assert.match(prompt, /Memória do projeto/);
  assert.match(prompt, /\[convenção\] Commits em pt-BR/);
  assert.ok(!prompt.includes('sk-'));

  const many = Array.from({ length: 8 }, (_, i) => ({ type: 'lesson', content: `${i} ${'x'.repeat(490)}` }));
  assert.ok(memoryPrompt(many).length <= 4000);
});

test('parseLearnings + dedupeLearnings: JSON cercado, objeto, inválidos e similares', () => {
  const fenced = parseLearnings('```json\n[{"type":"decision","content":"Usar Supabase com RLS em todas as tabelas"}]\n```');
  assert.equal(fenced.length, 1);
  assert.equal(fenced[0].type, 'decision');

  const wrapped = parseLearnings('Segue: {"learnings":[{"type":"lesson","content":"Build quebra sem a variável pública do Supabase"}]}');
  assert.equal(wrapped.length, 1);

  assert.deepEqual(parseLearnings('sem json aqui'), []);
  assert.deepEqual(parseLearnings('[{"type":"x","content":"inválido"}]'), []);
  assert.deepEqual(parseLearnings(null), []);

  const deduped = dedupeLearnings([
    { type: 'convention', content: 'Usar Supabase com RLS em todas as tabelas do painel' },
    { type: 'convention', content: 'Usar Supabase com RLS em todas as tabelas!' }, // quase igual
    { type: 'decision', content: 'Frontend em Next.js com App Router' },
  ], ['Frontend em Next.js com App Router e Tailwind']); // já existe algo similar
  assert.equal(deduped.length, 1);
  assert.match(deduped[0].content, /Supabase/);
});

test('extractLearnings: 1 chamada enxuta, filtra, deduplica e nunca lança', async () => {
  const calls = [];
  const usages = [];
  const chatFn = async (llm, args) => {
    calls.push(args);
    args.onUsage({ provider: 'fake', model: 'm', promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false });
    return JSON.stringify([
      { type: 'architecture', content: 'API clínica em FastAPI com JWT nas rotas' },
      { type: 'lesson', content: `chave sk-${'a'.repeat(24)} vazou no log` },
      { type: 'decision', content: 'Usar Supabase com RLS em todas as tabelas do painel' },
      { type: 'invalido', content: 'descartar' },
    ]);
  };
  const learnings = await extractLearnings({
    llm: {}, mission: 'Missão X', reportText: 'Relatório...', diffSummary: '1 file changed',
    effortLevel: 'prototype', teamMode: 'planning', chatFn,
    onUsage: (u) => usages.push(u),
    existingContents: ['Usar Supabase com RLS em todas as tabelas'],
    repoUrl: REPO,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].maxTokens, 512); // prototype
  assert.match(calls[0].system, /planejamento\/revisão/); // planning extrai decisões
  assert.equal(usages.length, 1);
  assert.deepEqual(learnings, [{
    type: 'architecture',
    content: 'API clínica em FastAPI com JWT nas rotas',
    repo_url: 'github.com/clyrolabs/clyromed',
  }]);

  for (const [effortLevel, maxTokens] of [['medium', 768], ['full', 1024]]) {
    let seen;
    await extractLearnings({
      llm: {}, mission: 'M', reportText: 'R', effortLevel,
      chatFn: async (llm, args) => { seen = args.maxTokens; return '[]'; },
    });
    assert.equal(seen, maxTokens);
  }

  // Falha do LLM → [] sem lançar; sem relatório/diff nem chama.
  const events = [];
  const failed = await extractLearnings({
    llm: {}, mission: 'M', reportText: 'R',
    chatFn: async () => { throw new Error('provedor fora do ar'); },
    onEvent: (e) => events.push(e),
  });
  assert.deepEqual(failed, []);
  assert.equal(events[0].type, 'memory_extraction_failed');

  let called = false;
  const empty = await extractLearnings({
    llm: {}, mission: 'M', reportText: '', diffSummary: '',
    chatFn: async () => { called = true; return '[]'; },
  });
  assert.deepEqual(empty, []);
  assert.equal(called, false);
});

// LLM falso via fetch (mesmo padrão de team-modes.test.js), capturando os
// prompts de usuário para conferir onde a memória entrou (e onde não).
function fakeLlm(captured) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const system = body.messages?.[0]?.content || '';
    const user = body.messages?.[1]?.content || '';
    captured.push({ system, user });
    let result;
    if (/SOMENTE PLANEJAMENTO/.test(system)) {
      result = { plan: '## Plano', tasks: [], risks: [], estimate: '1 dia', recommended_mode: 'backend' };
    } else if (/AUDITORIA/.test(system)) {
      result = { passed: true, summary: 'Auditoria ok', findings: [], blockers: [] };
    } else if (/Arquiteto/.test(system)) {
      result = { tasks: [{ id: '1', title: 'T', track: 'A', files: [], done_when: 'ok' }], notes: '' };
    } else if (/Revisor/.test(system)) {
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
const MEMORY = { type: 'convention', content: 'MARCADOR-MEMORIA: commits sempre em pt-BR', repo_url: REPO };

async function tempWorkdir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-memory-'));
  await fs.writeFile(path.join(dir, 'index.js'), 'export {};\n');
  return dir;
}

test('runTeam: memória injeta no header (planning), relatório registra contagem', async () => {
  const captured = [];
  const restore = fakeLlm(captured);
  try {
    const report = await runTeam({
      llm: LLM, mission: 'Planejar commits', workdir: await tempWorkdir(),
      teamMode: 'planning', projectMemories: [MEMORY], memoryEnabled: true, repoUrl: REPO,
    });
    assert.match(captured[0].user, /MARCADOR-MEMORIA/);
    assert.deepEqual(report.project_memory, { enabled: true, used_count: 1, learnings: [] });
    assert.match(report.report_text, /Memória do projeto:\*\* 1 memória\(s\) utilizada\(s\)/);
    // Conteúdo da memória não vaza para o relatório.
    assert.ok(!report.report_text.includes('MARCADOR-MEMORIA'));
  } finally { restore(); }
});

test('runTeam: toggle desligado não injeta; verificador não recebe memória', async () => {
  const offCaptured = [];
  let restore = fakeLlm(offCaptured);
  try {
    const report = await runTeam({
      llm: LLM, mission: 'Planejar commits', workdir: await tempWorkdir(),
      teamMode: 'planning', projectMemories: [MEMORY], memoryEnabled: false, repoUrl: REPO,
    });
    assert.ok(!offCaptured[0].user.includes('MARCADOR-MEMORIA'));
    assert.deepEqual(report.project_memory, { enabled: false, used_count: 0, learnings: [] });
    assert.match(report.report_text, /Memória do projeto:\*\* desativada/);
  } finally { restore(); }

  const captured = [];
  restore = fakeLlm(captured);
  try {
    await runTeam({
      llm: LLM, mission: 'Nova tela de commits', workdir: await tempWorkdir(),
      teamMode: 'frontend', projectMemories: [MEMORY], memoryEnabled: true, repoUrl: REPO,
    });
    assert.equal(captured.length, 3); // arquiteto, engenheiro, revisor
    assert.match(captured[0].user, /MARCADOR-MEMORIA/);
    assert.match(captured[1].user, /MARCADOR-MEMORIA/);
    assert.ok(!captured[2].user.includes('MARCADOR-MEMORIA')); // verificador sem header
  } finally { restore(); }
});

test('runTeam: modo review também recebe a memória via header', async () => {
  const captured = [];
  const restore = fakeLlm(captured);
  try {
    const report = await runTeam({
      llm: LLM, mission: 'Auditar commits', workdir: await tempWorkdir(),
      teamMode: 'review', projectMemories: [MEMORY], memoryEnabled: true, repoUrl: REPO,
    });
    assert.equal(captured.length, 1);
    assert.match(captured[0].user, /MARCADOR-MEMORIA/);
    assert.equal(report.project_memory.used_count, 1);
  } finally { restore(); }
});

test('MissionStore: registro guarda só metadados da memória', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-memory-store-'));
  const store = new MissionStore(dir);
  const record = store.create({
    mission: 'X', repo_url: REPO,
    memoryEnabled: true, memoryUsedCount: 2, memoryTypes: ['convention', 'lesson', 'convention'],
  });
  assert.equal(record.memoryEnabled, true);
  assert.equal(record.memoryUsedCount, 2);
  assert.deepEqual(record.memoryTypes, ['convention', 'lesson']);
  assert.ok(!JSON.stringify(record).includes('MARCADOR'));
  assert.equal(store.list()[0].memoryUsedCount, 2);

  const off = store.create({ mission: 'Y', repo_url: REPO, memoryEnabled: false, memoryUsedCount: 5, memoryTypes: ['lesson'] });
  assert.equal(off.memoryUsedCount, 0);
  assert.deepEqual(off.memoryTypes, []);
});

function git(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' },
    }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
  });
}

// Integração da fila: missão planning em repo local, LLM falso que também
// responde a extração. Confere learnings, usage 'Memória do projeto',
// isolamento do conteúdo enviado e toggle/falha sem extração.
test('enqueueMission: extrai learnings, mede usage e não persiste o conteúdo enviado', async () => {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-memory-repo-'));
  await git(repoDir, ['init', '-b', 'main']);
  await fs.writeFile(path.join(repoDir, 'index.js'), 'export {};\n');
  await git(repoDir, ['add', '-A']);
  await git(repoDir, ['commit', '-m', 'base']);
  const repoUrl = `file://${repoDir}`;

  let extractionCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    const system = body.messages?.[0]?.content || '';
    const usage = { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 };
    if (/destila a memória/.test(system)) {
      extractionCalls += 1;
      const learnings = [
        { type: 'decision', content: 'Plano adotou FastAPI com JWT nas rotas clínicas' },
        { type: 'lesson', content: `segredo sk-${'a'.repeat(24)} fora` },
      ];
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(learnings) } }], usage }) };
    }
    const user = body.messages?.[1]?.content || '';
    if (user.includes('BLOQUEAR')) {
      // Arquiteto sem plano válido → relatório blocked (ainda extrai).
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ action: 'finish', result: {} }) } }], usage }) };
    }
    const result = { plan: '## Plano\nUsar FastAPI com JWT.', tasks: [], risks: [], estimate: '1 dia', recommended_mode: 'backend' };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ action: 'finish', result }) } }], usage }) };
  };

  const config = {
    llm: LLM, allowLocalRepos: true, maxAgentSteps: 10,
    gitUserName: 'T', gitUserEmail: 't@t', notify: {}, publish: {},
  };
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-memory-data-'));
  const store = new MissionStore(dataDir);
  await store.load();
  try {
    const sent = [{ type: 'convention', content: 'MARCADOR-MEMORIA: commits sempre em pt-BR' }];
    const record = store.create({
      mission: 'Planejar API clínica', repo_url: repoUrl, teamMode: 'planning',
      memoryEnabled: true, memoryUsedCount: 1, memoryTypes: ['convention'],
    });
    await store.save();
    await enqueueMission(store, config, record.id, null, [], { enabled: true, memories: sent });

    const done = store.get(record.id);
    assert.equal(done.status, 'completed');
    assert.equal(extractionCalls, 1);
    assert.equal(done.report.project_memory.enabled, true);
    assert.equal(done.report.project_memory.used_count, 1);
    assert.equal(done.report.project_memory.learnings.length, 1); // segredo filtrado
    assert.match(done.report.project_memory.learnings[0].content, /FastAPI/);
    const memoryUsage = done.report.usage.byAgent.find((a) => a.role === 'Memória do projeto');
    assert.ok(memoryUsage, 'usage da extração como agente próprio');
    assert.equal(memoryUsage.calls, 1);
    assert.equal(memoryUsage.totalTokens, 150);
    // Conteúdo enviado não persiste no registro (só metadados + learnings).
    assert.ok(!JSON.stringify(done).includes('MARCADOR-MEMORIA'));
    assert.match(done.report.report_text, /aprendizado\(s\) novo\(s\)/);

    // Toggle desligado: sem injeção e sem extração.
    const off = store.create({
      mission: 'Planejar de novo', repo_url: repoUrl, teamMode: 'planning', memoryEnabled: false,
    });
    await store.save();
    await enqueueMission(store, config, off.id, null, [], { enabled: false, memories: sent });
    assert.equal(extractionCalls, 1); // não chamou de novo
    assert.deepEqual(store.get(off.id).report.project_memory, { enabled: false, used_count: 0, learnings: [] });

    // Falha de clone: sem extração.
    const broken = store.create({
      mission: 'Repo inexistente', repo_url: 'file:///tmp/strata-repo-que-nao-existe-xyz',
      teamMode: 'planning', memoryEnabled: true,
    });
    await store.save();
    await enqueueMission(store, config, broken.id, null, [], { enabled: true, memories: sent });
    assert.equal(store.get(broken.id).status, 'failed');
    assert.equal(extractionCalls, 1);

    // Missão blocked com relatório: extrai aprendizados mesmo assim.
    const blocked = store.create({
      mission: 'BLOQUEAR o planejamento', repo_url: repoUrl, teamMode: 'planning', memoryEnabled: true,
    });
    await store.save();
    await enqueueMission(store, config, blocked.id, null, [], { enabled: true, memories: [] });
    assert.equal(store.get(blocked.id).status, 'blocked');
    assert.equal(extractionCalls, 2);
    assert.equal(store.get(blocked.id).report.project_memory.learnings.length, 1);
    assert.match(store.get(blocked.id).report.report_text, /Memória do projeto/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
