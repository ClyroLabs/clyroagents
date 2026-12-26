import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  TEAM_KEY_PERMISSIONS, teamKeyActor, actorHasPermission, openDevAllowed,
} from '../src/team-key.js';
import { missionVisible } from '../src/mission-visibility.js';
import {
  redactFields, formatLogLine, ErrorLog, healthSummary,
} from '../src/observability.js';
import { isBlockedPath, isBlockedCommand } from '../src/guardrails.js';
import { createTools, buildSafeEnv, sandboxHomeFor } from '../src/tools.js';
import { runAgent } from '../src/agent.js';
import { stateToRows, rowsToState, STATE_TABLES } from '../src/state-tables.js';
import { loadConfig } from '../src/config.js';

// ---------- 1. TEAM_API_KEY com escopo mínimo ----------
test('chave legada: só notificar e ler missões, nunca master', () => {
  const actor = teamKeyActor();
  assert.equal(actor.role, 'service');
  assert.deepEqual(actor.permissions, TEAM_KEY_PERMISSIONS);
  assert.equal(actorHasPermission(actor, 'messages:send'), true);
  assert.equal(actorHasPermission(actor, 'missions:read'), true);
  for (const perm of ['missions:create', 'missions:approve', 'missions:reject',
    'agents:manage', 'permissions:manage', 'api_keys:manage', 'deploy',
    'repo:write', 'supabase:write']) {
    assert.equal(actorHasPermission(actor, perm), false, perm);
  }
});

test('chave legada não vê missão de tenant, só legada/sem org', () => {
  const actor = teamKeyActor();
  assert.equal(missionVisible(actor, { id: 'a', orgId: null }), true);
  assert.equal(missionVisible(actor, { id: 'b', orgId: 'legacy' }), true);
  assert.equal(missionVisible(actor, { id: 'c', orgId: 'org-cliente' }), false);
});

test('modo aberto só com ALLOW_OPEN_DEV=true explícito', () => {
  assert.equal(openDevAllowed({}), false);
  assert.equal(openDevAllowed({ ALLOW_OPEN_DEV: 'false' }), false);
  assert.equal(openDevAllowed({ ALLOW_OPEN_DEV: 'true' }), true);
  const cfg = loadConfig({ LLM_API_KEY: 'x' });
  assert.equal(cfg.allowOpenDev, false);
  assert.equal(cfg.missionTimeoutMs, 4 * 60 * 60 * 1000);
  assert.equal(cfg.execTimeoutMs, 120000);
  const cfg2 = loadConfig({ LLM_API_KEY: 'x', MISSION_TIMEOUT_MS: '0', EXEC_TIMEOUT_MS: '5000' });
  assert.equal(cfg2.missionTimeoutMs, 0);
  assert.equal(cfg2.execTimeoutMs, 5000);
});

// ---------- 3. Observabilidade ----------
test('log estruturado redige segredo por nome de campo', () => {
  const line = formatLogLine('info', 'http.request', {
    method: 'POST', path: '/notify/whatsapp', status: 200,
    authorization: 'Bearer segredo', apiKey: 'strata_live_x',
    nested: { token: 'abc', ok: 1 },
  }, new Date('2026-12-26T12:00:00Z'));
  const parsed = JSON.parse(line);
  assert.equal(parsed.level, 'info');
  assert.equal(parsed.event, 'http.request');
  assert.equal(parsed.authorization, '[redigido]');
  assert.equal(parsed.apiKey, '[redigido]');
  assert.equal(parsed.nested.token, '[redigido]');
  assert.equal(parsed.nested.ok, 1);
  assert.ok(!line.includes('segredo'));
  assert.deepEqual(redactFields({ senha: 'x' }), { senha: '[redigido]' });
});

test('registro de erros é anel limitado e consultável', () => {
  const log = new ErrorLog(3);
  for (let i = 0; i < 5; i += 1) log.record('mission.failed', { missionId: `m${i}` });
  assert.equal(log.list(50).length, 3);
  assert.equal(log.list(1)[0].missionId, 'm4'); // mais recente primeiro
  assert.equal(log.countSince(60 * 1000), 3);
});

test('health real: degradado sem estado carregado, ok com contagens', () => {
  const degraded = healthSummary({ version: '2.3.0', stateLoaded: false, missionsLoaded: true });
  assert.equal(degraded.status, 'degraded');
  const ok = healthSummary({
    version: '2.3.0', provider: 'groq', model: 'm',
    stateLoaded: true, missionsLoaded: true,
    missions: [{ status: 'queued' }, { status: 'failed' }, { status: 'failed' }],
    startedAtMs: Date.now() - 5000,
  });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.missions.total, 3);
  assert.equal(ok.missions.byStatus.failed, 2);
  assert.ok(ok.uptimeSec >= 5);
});

// ---------- 4. Sandbox / guardrails ----------
test('caminhos de credencial são bloqueados', () => {
  for (const p of ['.ssh/id_rsa', 'certs/prod.pem', 'chave.key',
    '.aws/credentials', 'config/credentials.json', '.netrc', 'id_ed25519']) {
    assert.equal(isBlockedPath(p), true, p);
  }
  assert.equal(isBlockedPath('src/secret-manager.js'), false);
  assert.equal(isBlockedPath('docs/credentials-guide.md'), false);
});

test('comandos que vazam ambiente/segredo são bloqueados', () => {
  for (const cmd of ['printenv', 'env', 'ls && printenv | grep KEY',
    'cat /proc/self/environ', 'cat ~/.ssh/id_rsa', 'echo $API_KEY',
    'echo ${TEAM_API_KEY}', 'cat /etc/passwd', 'head -5 /home/user/.aws/credentials']) {
    assert.equal(isBlockedCommand(cmd), true, cmd);
  }
  for (const cmd of ['npm test', 'npm run env', 'node -e "console.log(1)"',
    'git status', 'ls src']) {
    assert.equal(isBlockedCommand(cmd), false, cmd);
  }
});

test('ambiente do agente não carrega segredo e HOME é isolado por missão', () => {
  const env = buildSafeEnv('/usr/bin:/bin', '/tmp/home-x');
  assert.deepEqual(Object.keys(env).sort(),
    ['HOME', 'LANG', 'PATH', 'TERM', 'VIRTUAL_ENV']);
  assert.equal(env.HOME, '/tmp/home-x');
  assert.notEqual(sandboxHomeFor('/data/work/a'), sandboxHomeFor('/data/work/b'));
  assert.equal(sandboxHomeFor('/data/work/a'), sandboxHomeFor('/data/work/a'));
});

test('symlink para fora do workdir é barrado em leitura e escrita', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-sandbox-'));
  const workdir = path.join(base, 'repo');
  const outside = path.join(base, 'fora.txt');
  await fs.mkdir(workdir, { recursive: true });
  await fs.writeFile(outside, 'segredo fora do repo', 'utf8');
  await fs.symlink(outside, path.join(workdir, 'atalho.txt'));
  await fs.symlink(base, path.join(workdir, 'atalho-dir'));
  const tools = createTools(workdir);
  const read = await tools.read_file({ path: 'atalho.txt' });
  assert.equal(read.ok, false);
  assert.match(read.error, /symlink|fora do repositório/);
  const write = await tools.write_file({ path: 'atalho-dir/novo.txt', content: 'x' });
  assert.equal(write.ok, false);
  const okWrite = await tools.write_file({ path: 'src/novo.txt', content: 'oi' });
  assert.equal(okWrite.ok, true);
  await fs.rm(base, { recursive: true, force: true });
});

test('exec tem teto de tempo e encerra comando longo', async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'strata-exec-'));
  const tools = createTools(base, null, { execTimeoutMs: 1000 });
  const res = await tools.exec({ command: 'sleep 5' });
  assert.equal(res.ok, false);
  assert.match(res.error, /limite de 1s/);
  const fast = await tools.exec({ command: 'echo oi' });
  assert.equal(fast.ok, true);
  assert.match(fast.output, /oi/);
  await fs.rm(base, { recursive: true, force: true });
});

test('agente para no teto de tempo da missão entre passos', async () => {
  let calls = 0;
  const llm = {
    provider: 'fake', model: 'fake',
    chat: async () => { calls += 1; return '{"action":"list_files","path":"."}'; },
  };
  // chat() do llm.js espera objeto com baseUrl/apiKey; aqui testamos o
  // caminho de timeout antes da primeira chamada (deadline no passado).
  const run = await runAgent({
    llm, role: 'Teste', system: 's', user: 'u', workdir: os.tmpdir(),
    deadlineAtMs: Date.now() - 1,
  });
  assert.equal(run.finished, false);
  assert.match(run.error, /Limite de tempo da missão/);
  assert.equal(calls, 0);
});

// ---------- 2. Tabelas próprias: mapeamento sem perda ----------
test('estado <-> tabelas próprias: round-trip sem perda', () => {
  const state = {
    version: 1,
    orgs: {
      legacy: {
        agentTypes: [{ id: 'arquiteto', name: 'Arquiteto', updatedAt: '2026-12-26T00:00:00Z' }],
        userPermissions: { 'user-1': ['missions:read'] },
        apiKeys: [{
          id: 'k1', prefix: 'strata_live_abc', hash: 'h'.repeat(64),
          scopes: ['missions:read'], revokedAt: null,
        }],
        audit: [
          { id: 'a2', at: '2026-12-26T02:00:00Z', action: 'mission.create', target: 'm1' },
          { id: 'a1', at: '2026-12-26T01:00:00Z', action: 'api_key.create', target: 'k1' },
        ],
        apiLogs: [{ id: 'l1', at: '2026-12-26T02:00:00Z', apiKeyId: 'k1', status: 200 }],
        automationRules: { enabled: true, maxAttemptsPerDay: 2 },
      },
      'org-cliente': {
        agentTypes: [], userPermissions: {}, apiKeys: [],
        audit: [], apiLogs: [], automationRules: { enabled: false },
      },
    },
  };
  const rows = stateToRows(state);
  assert.deepEqual(Object.keys(rows).sort(), [...STATE_TABLES].sort());
  assert.equal(rows.strata_agent_types.length, 1);
  assert.equal(rows.strata_api_keys[0].key_hash, 'h'.repeat(64));
  assert.equal(rows.strata_user_permissions[0].user_id, 'user-1');
  const back = rowsToState(rows);
  assert.deepEqual(back.orgs.legacy.agentTypes, state.orgs.legacy.agentTypes);
  assert.deepEqual(back.orgs.legacy.userPermissions, state.orgs.legacy.userPermissions);
  assert.deepEqual(back.orgs.legacy.apiKeys, state.orgs.legacy.apiKeys);
  assert.deepEqual(back.orgs.legacy.audit, state.orgs.legacy.audit);
  assert.deepEqual(back.orgs.legacy.apiLogs, state.orgs.legacy.apiLogs);
  assert.deepEqual(back.orgs.legacy.automationRules, state.orgs.legacy.automationRules);
  assert.deepEqual(back.orgs['org-cliente'].automationRules, { enabled: false });
});
