import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseGithubRepo,
  sanitize,
  vercelProjectFor,
  buildVercelDeploymentBody,
  approveAndPublish,
} from '../src/publish.js';

test('parseGithubRepo aceita https e ssh, rejeita o resto', () => {
  assert.deepEqual(parseGithubRepo('https://github.com/ClyroLabs/clyromed'), { owner: 'ClyroLabs', repo: 'clyromed' });
  assert.deepEqual(parseGithubRepo('https://github.com/ClyroLabs/clyromed.git'), { owner: 'ClyroLabs', repo: 'clyromed' });
  assert.deepEqual(parseGithubRepo('git@github.com:ClyroLabs/clyroagents.git'), { owner: 'ClyroLabs', repo: 'clyroagents' });
  assert.equal(parseGithubRepo('https://gitlab.com/ClyroLabs/clyromed'), null);
  assert.equal(parseGithubRepo(''), null);
});

test('sanitize remove tokens e credenciais de URL', () => {
  const out = sanitize('fatal: https://x-access-token:SEGREDO@github.com/a/b.git SEGREDO', ['SEGREDO']);
  assert.ok(!out.includes('SEGREDO'));
  assert.ok(out.includes('https://***@github.com'));
});

test('projeto Vercel: mapa vence, padrão é o nome do repositório', () => {
  const config = { publish: { vercelProjects: { 'ClyroLabs/clyroagents': 'painel-time-agentico' } } };
  assert.equal(vercelProjectFor(config, 'ClyroLabs', 'clyroagents'), 'painel-time-agentico');
  assert.equal(vercelProjectFor(config, 'ClyroLabs', 'clyromed'), 'clyromed');
  assert.equal(vercelProjectFor({}, 'ClyroLabs', 'clyromed'), 'clyromed');
});

test('corpo do deploy Vercel: produção a partir do commit aprovado', () => {
  assert.deepEqual(
    buildVercelDeploymentBody({ project: 'clyromed', owner: 'ClyroLabs', repo: 'clyromed', branch: 'main', sha: 'abc123' }),
    {
      name: 'clyromed',
      project: 'clyromed',
      target: 'production',
      gitSource: { type: 'github', org: 'ClyroLabs', repo: 'clyromed', ref: 'main', sha: 'abc123' },
    },
  );
});

test('aprovar missão não concluída é recusado; já publicada é idempotente', async () => {
  const store = {
    get: (id) => ({
      a: { id: 'a', status: 'running', publish: null },
      b: { id: 'b', status: 'completed', publish: { status: 'published', git: { sha: 'x' } } },
    })[id] || null,
    update: async () => {},
  };
  await assert.rejects(() => approveAndPublish(store, {}, 'a'), /Só missão concluída/);
  const again = await approveAndPublish(store, {}, 'b');
  assert.equal(again.git.sha, 'x');
  await assert.rejects(() => approveAndPublish(store, {}, 'zzz'), /não encontrada/);
});

test('desaprovar registra motivo; publicada não desaprova', async () => {
  const { rejectMission } = await import('../src/publish.js');
  const records = {
    a: { id: 'a', status: 'completed', publish: null },
    b: { id: 'b', status: 'completed', publish: { status: 'published' } },
  };
  const store = {
    get: (id) => records[id] || null,
    update: async (id, patch) => { Object.assign(records[id], patch); },
  };
  const review = await rejectMission(store, 'a', 'faltou o teste');
  assert.equal(review.decision, 'rejected');
  assert.equal(records.a.review.reason, 'faltou o teste');
  await assert.rejects(() => rejectMission(store, 'b'), /já foi aprovada e publicada/);
});

test('clone perdido sem patch: erro claro, não spawn git ENOENT', async () => {
  const { ensureWorkdir } = await import('../src/publish.js');
  await assert.rejects(
    () => ensureWorkdir({ id: 'x', workdir: '/tmp/nao-existe-strata-x', patch: null, repo_url: 'https://github.com/ClyroLabs/quantumx' }, {}),
    /clone local se perdeu.*Redisparar/s,
  );
});

test('deploy falho vira publish-failed e reaproveita push no retry', async () => {
  const { approveAndPublish } = await import('../src/publish.js');
  const record = { id:'m1', status:'blocked', repo_url:'https://github.com/ClyroLabs/quantumx',
    workdir:'/tmp/inexistente-strata', patch:'diff', baseSha:'abc', baseBranch:'main',
    report:{files_changed:['a.txt']},
    publish:{status:'publish-failed', git:{owner:'ClyroLabs',repo:'quantumx',branch:'main',sha:'deadbeef',commitUrl:'x'},
      vercel:{status:'failed',reason:'boom'}} };
  const store={get:()=>record, update:async(id,patch)=>Object.assign(record,patch)};
  const config={gitUserName:'T',gitUserEmail:'t@t',publish:{vercelToken:'tok',vercelPollMs:0}};
  let calls=0;
  const fetchImpl=async(url,opts)=>{calls++;
    if(String(url).includes('/v9/projects')) return {ok:true,json:async()=>({projects:[{name:'quantumx-web',link:{type:'github',org:'ClyroLabs',repo:'quantumx'}}]})};
    return {ok:true,json:async()=>({id:'d1',url:'x.vercel.app',readyState:'READY'})};};
  const pub=await approveAndPublish(store,config,'m1',{fetchImpl});
  assert.equal(pub.status,'published');
  assert.equal(pub.vercel.status,'ready');
  assert.equal(pub.vercel.project,'quantumx-web');
  assert.equal(pub.git.sha,'deadbeef');
});
