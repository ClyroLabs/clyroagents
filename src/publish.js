// Publicação após aprovação (humana no painel ou automática pela regra
// do Bruno de 19/12/2026: concluída com sucesso publica; ferramenta
// front/back e treinamento QuantumX também deployam):
//   1) push dos commits da missão para a branch no GitHub (GIT_PUSH_TOKEN);
//   2) deploy de produção no destino configurado: Vercel (VERCEL_TOKEN)
//      ou Render (RENDER_API_KEY + RENDER_SERVICES repo→serviceId).
// Os agentes nunca fazem push/deploy sozinhos — só este módulo, e só
// quando a missão concluída é aprovada (POST /missions/:id/approve).
// Tokens vêm de variáveis de ambiente e nunca aparecem em logs/respostas.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

function runGit(workdir, args, env = {}, input = null) {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, {
      cwd: workdir || undefined,
      timeout: 300000,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      if (err) {
        // cwd inexistente (clone perdido em reinício/deploy do Render)
        // aparece como "spawn git ENOENT" — traduzir para o usuário.
        if (err.code === 'ENOENT') {
          reject(new Error('Clone local da missão não encontrado (o serviço reiniciou e o disco temporário foi limpo).'));
        } else reject(new Error(`${stderr || err.message}`.trim()));
      } else resolve(stdout || '');
    });
    if (input != null) { child.stdin.end(input); }
  });
}

async function workdirAlive(workdir) {
  if (!workdir) return false;
  try { await fs.access(path.join(workdir, '.git')); return true; } catch { return false; }
}

// Se o clone sumiu (reinício/deploy), reconstrói: clona de novo, volta ao
// commit base e reaplica o patch persistido ao fim da missão. Sem patch
// salvo (missões antigas), erro claro em vez de "spawn git ENOENT".
export async function ensureWorkdir(record, config) {
  if (await workdirAlive(record.workdir)) return record.workdir;
  if (!record.patch) {
    throw new Error('Não dá para publicar esta missão: o clone local se perdeu num reinício do serviço e ela foi concluída antes de o patch passar a ser salvo. Redisparar a missão é o caminho — nada foi publicado.');
  }
  const token = config.publish?.gitPushToken || '';
  const gh = parseGithubRepo(record.repo_url);
  const cloneUrl = gh && token
    ? `https://x-access-token:${token}@github.com/${gh.owner}/${gh.repo}.git`
    : record.repo_url;
  await fs.rm(record.workdir, { recursive: true, force: true }).catch(() => {});
  await fs.mkdir(path.dirname(record.workdir), { recursive: true });
  const branch = record.baseBranch || record.branch || 'main';
  await runGit(null, ['clone', '--branch', branch, cloneUrl, record.workdir]);
  if (record.baseSha) await runGit(record.workdir, ['checkout', '--detach', record.baseSha]).catch(() => {});
  const env = {
    GIT_AUTHOR_NAME: config.gitUserName, GIT_AUTHOR_EMAIL: config.gitUserEmail,
    GIT_COMMITTER_NAME: config.gitUserName, GIT_COMMITTER_EMAIL: config.gitUserEmail,
  };
  await runGit(record.workdir, ['apply', '--whitespace=nowarn', '-'], env, record.patch);
  await runGit(record.workdir, ['add', '-A'], env);
  await runGit(record.workdir, ['commit', '-m', `Missão aprovada no Strata (${record.id})`], env);
  return record.workdir;
}

export function parseGithubRepo(repoUrl) {
  const m = String(repoUrl || '').trim().match(
    /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/,
  );
  return m ? { owner: m[1], repo: m[2] } : null;
}

export function sanitize(text, secrets = []) {
  let out = String(text || '');
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('***');
  }
  // URLs com credencial embutida nunca vazam, mesmo sem o segredo conhecido.
  return out.replace(/https:\/\/[^@\s/]+@/g, 'https://***@');
}

export function vercelProjectFor(config, owner, repo) {
  const map = config.publish?.vercelProjects || {};
  return map[`${owner}/${repo}`] || map[repo] || repo;
}

export function buildVercelDeploymentBody({ project, owner, repo, branch, sha }) {
  return {
    name: project,
    project,
    target: 'production',
    gitSource: { type: 'github', org: owner, repo, ref: branch, sha },
  };
}

async function pushToGithub(record, config) {
  const token = config.publish?.gitPushToken || '';
  if (!token) {
    throw new Error('GIT_PUSH_TOKEN não configurado no Render — sem ele o serviço não consegue fazer push. Veja o README (Publicação automática).');
  }
  const gh = parseGithubRepo(record.repo_url);
  if (!gh) throw new Error(`Repositório não é do GitHub: ${record.repo_url}`);
  const branch = record.baseBranch || record.branch || 'main';
  const remote = `https://x-access-token:${token}@github.com/${gh.owner}/${gh.repo}.git`;
  const env = {
    GIT_AUTHOR_NAME: config.gitUserName,
    GIT_AUTHOR_EMAIL: config.gitUserEmail,
    GIT_COMMITTER_NAME: config.gitUserName,
    GIT_COMMITTER_EMAIL: config.gitUserEmail,
  };
  try {
    // Se a branch avançou desde o clone, reaplica os commits da missão
    // por cima (rebase). Conflito = erro claro, nada é forçado.
    await runGit(record.workdir, ['fetch', remote, branch], env);
    const remoteHead = (await runGit(record.workdir, ['rev-parse', 'FETCH_HEAD'], env)).trim();
    const localHead = (await runGit(record.workdir, ['rev-parse', 'HEAD'], env)).trim();
    if (remoteHead !== localHead && record.baseSha && remoteHead !== record.baseSha) {
      await runGit(record.workdir, ['rebase', 'FETCH_HEAD'], env);
    }
    await runGit(record.workdir, ['push', remote, `HEAD:refs/heads/${branch}`], env);
    const sha = (await runGit(record.workdir, ['rev-parse', 'HEAD'], env)).trim();
    return {
      owner: gh.owner,
      repo: gh.repo,
      branch,
      sha,
      commitUrl: `https://github.com/${gh.owner}/${gh.repo}/commit/${sha}`,
      branchUrl: `https://github.com/${gh.owner}/${gh.repo}/tree/${branch}`,
    };
  } catch (err) {
    // Rebase que falhou não pode deixar o clone no meio do caminho.
    await runGit(record.workdir, ['rebase', '--abort'], env).catch(() => {});
    throw new Error(`Push para o GitHub falhou: ${sanitize(err.message, [token])}`);
  }
}

async function resolveVercelProject(git, config, fetchImpl) {
  const preferred = vercelProjectFor(config, git.owner, git.repo);
  const token = config.publish?.vercelToken || '';
  const teamId = config.publish?.vercelTeamId || '';
  const qs = teamId ? `?teamId=${encodeURIComponent(teamId)}&limit=100` : '?limit=100';
  try {
    const res = await fetchImpl(`https://api.vercel.com/v9/projects${qs}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return preferred;
    const data = await res.json().catch(() => null);
    const projects = data?.projects || [];
    // Projeto ligado a este repo vence o chute pelo nome (causa de deploy
    // falho silencioso: nome do repo != nome do projeto no Vercel).
    const linked = projects.find((pr) => pr.link && pr.link.type === 'github'
      && String(pr.link.org || '').toLowerCase() === git.owner.toLowerCase()
      && String(pr.link.repo || '').toLowerCase() === git.repo.toLowerCase());
    if (linked) return linked.name;
    const byName = projects.find((pr) => pr.name === preferred);
    return byName ? byName.name : null; // null = sem projeto: não inventar deploy
  } catch { return preferred; }
}

async function deployVercel(git, config, fetchImpl = fetch) {
  const token = config.publish?.vercelToken || '';
  if (!token) {
    return { status: 'skipped', reason: 'VERCEL_TOKEN não configurado no Render — push feito, deploy não disparado.' };
  }
  const project = await resolveVercelProject(git, config, fetchImpl);
  if (!project) {
    return { status: 'skipped', reason: `Nenhum projeto Vercel ligado a ${git.owner}/${git.repo}; push feito, deploy não disparado (crie/ligue o projeto ou mapeie em VERCEL_PROJECTS).` };
  }
  const teamId = config.publish?.vercelTeamId || '';
  const url = `https://api.vercel.com/v13/deployments${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`;
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(buildVercelDeploymentBody({
      project, owner: git.owner, repo: git.repo, branch: git.branch, sha: git.sha,
    })),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const msg = data?.error?.message || data?.message || `HTTP ${res.status}`;
    return { status: 'failed', project, reason: sanitize(msg, [token]) };
  }
  const out = {
    status: 'created', project,
    deploymentId: data.id || null,
    url: data.url ? `https://${data.url}` : null,
    readyState: data.readyState || data.state || null,
    inspectorUrl: data.inspectorUrl || null,
  };
  // Acompanha até READY/ERROR (teto curto p/ não travar o painel; estado
  // final fica registrado e deploy falho NÃO vira "publicado").
  const deadline = Date.now() + (config.publish?.vercelPollMs ?? 120000);
  while (out.deploymentId && !['READY', 'ERROR', 'CANCELED'].includes(out.readyState) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    try {
      const chk = await fetchImpl(`https://api.vercel.com/v13/deployments/${out.deploymentId}${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`,
        { headers: { Authorization: `Bearer ${token}` } });
      if (!chk.ok) break;
      const d = await chk.json().catch(() => null);
      out.readyState = d?.readyState || d?.state || out.readyState;
      if (d?.url) out.url = `https://${d.url}`;
    } catch { break; }
  }
  if (out.readyState === 'READY') out.status = 'ready';
  else if (['ERROR', 'CANCELED'].includes(out.readyState)) {
    out.status = 'failed';
    out.reason = `Deploy Vercel terminou em ${out.readyState}; veja o inspector.`;
  }
  return out;
}


export function renderServiceFor(config, owner, repo) {
  const map = config.publish?.renderServices || {};
  return map[`${owner}/${repo}`] || map[repo] || null;
}

async function deployRender(git, config, fetchImpl = fetch) {
  const token = config.publish?.renderApiKey || '';
  if (!token) {
    return { status: 'skipped', reason: 'RENDER_API_KEY não configurada no Render — push feito, deploy não disparado.' };
  }
  const serviceId = renderServiceFor(config, git.owner, git.repo);
  if (!serviceId) {
    return { status: 'skipped', reason: `Nenhum serviço Render mapeado para ${git.owner}/${git.repo} em RENDER_SERVICES; push feito, deploy não disparado.` };
  }
  const res = await fetchImpl(`https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/deploys`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clearCache: 'do_not_clear' }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    return { status: 'failed', serviceId, reason: sanitize(data?.message || `HTTP ${res.status}`, [token]) };
  }
  return { status: 'created', serviceId, deploymentId: data?.id || null, readyState: data?.status || null };
}

// Aprova e publica. Idempotente: missão já publicada devolve o registro
// da publicação sem repetir push/deploy.
// Há algo para publicar? Sem commits novos e sem alterações pendentes
// (modos de planejamento/revisão, ou missão que não mudou nada), aprovar
// apenas registra a decisão — nada de push vazio nem deploy.
export async function hasPublishableChanges(record) {
  if (!(await workdirAlive(record.workdir))) return Boolean(record.patch) || (record.report?.files_changed?.length > 0);
  try {
    const head = (await runGit(record.workdir, ['rev-parse', 'HEAD'])).trim();
    if (record.baseSha && head !== record.baseSha) return true;
    const status = await runGit(record.workdir, ['status', '--porcelain']);
    return Boolean(status.trim());
  } catch {
    return true; // Na dúvida, segue o fluxo normal de publicação.
  }
}

export async function approveAndPublish(store, config, id, { fetchImpl, deployTarget = 'vercel', requireDeploy = false } = {}) {
  const record = store.get(id);
  if (!record) throw Object.assign(new Error('Missão não encontrada.'), { status: 404 });
  if (record.publish?.status === 'approved-no-changes') return record.publish;
  if (record.publish?.status === 'published'
    && !['failed'].includes(record.publish.vercel?.status)) return record.publish;
  if (!['completed', 'blocked'].includes(record.status)) {
    throw Object.assign(
      new Error(`Só missão concluída (ou interrompida com trabalho preservado) pode ser aprovada (status atual: ${record.status}).`),
      { status: 409 },
    );
  }
  if (record.review?.decision === 'rejected') {
    throw Object.assign(
      new Error('Esta missão foi desaprovada. Para corrigir, crie uma nova missão de correção.'),
      { status: 409 },
    );
  }
  const target = ['vercel', 'render', 'none', 'lovable'].includes(deployTarget) ? deployTarget : 'vercel';
  if (!(await hasPublishableChanges(record))) {
    const publish = {
      status: 'approved-no-changes',
      approvedAt: new Date().toISOString(),
      deployTarget: target,
      git: null,
      vercel: { status: 'skipped', reason: 'Sem alterações de código nesta missão — aprovação registrada, nada a publicar.' },
    };
    await store.update(id, { publish, review: { decision: 'approved', at: publish.approvedAt } });
    return publish;
  }
  // Retomável: se o push já foi feito e só o deploy falhou, reaproveita o
  // commit registrado em vez de empurrar de novo.
  let git = record.publish?.git || null;
  if (!git) {
    await ensureWorkdir(record, config);
    git = await pushToGithub(record, config);
    await store.update(id, {
      publish: { status: 'pushed', approvedAt: new Date().toISOString(), deployTarget: target, git, vercel: null },
      review: { decision: 'approved', at: new Date().toISOString() },
    });
  }
  const deployFn = target === 'vercel' ? deployVercel
    : target === 'render' ? deployRender : null;
  const vercel = deployFn
    ? await deployFn(git, config, fetchImpl).catch((err) => ({
        status: 'failed',
        reason: sanitize(err.message, [config.publish?.vercelToken || '', config.publish?.renderApiKey || '']),
      }))
    : { status: 'skipped', reason: target === 'lovable'
        ? 'Destino de deploy: Lovable (publicado pelo painel com a chave do Lovable).'
        : 'Destino de deploy: só GitHub, sem deploy (categoria sem deploy automático).' };
  // Deploy obrigatório (ferramenta/treinamento): falhou ou foi pulado por
  // falta de configuração = publish-failed → fila de atenção, sem loop.
  const deployFailed = vercel.status === 'failed'
    || (requireDeploy && deployFn && vercel.status === 'skipped');
  const publish = {
    status: deployFailed ? 'publish-failed' : 'published',
    approvedAt: new Date().toISOString(),
    deployTarget: target,
    git,
    vercel,
  };
  await store.update(id, { publish, review: { decision: 'approved', at: publish.approvedAt } });
  return publish;
}

// Desaprovar: registra a decisão e o motivo; nada é publicado.
// Missão já publicada não pode ser desaprovada (o push/deploy já foi).
export async function rejectMission(store, id, reason = '') {
  const record = store.get(id);
  if (!record) throw Object.assign(new Error('Missão não encontrada.'), { status: 404 });
  if (record.publish?.status === 'published' || record.publish?.status === 'approved-no-changes') {
    throw Object.assign(
      new Error('Esta missão já foi aprovada e publicada (ou aprovada sem alterações) — não dá para desaprovar depois da aprovação.'),
      { status: 409 },
    );
  }
  if (!['completed', 'blocked', 'failed'].includes(record.status)) {
    throw Object.assign(
      new Error(`Só missão terminada pode ser desaprovada (status atual: ${record.status}).`),
      { status: 409 },
    );
  }
  const review = {
    decision: 'rejected',
    reason: String(reason || '').slice(0, 2000),
    at: new Date().toISOString(),
  };
  await store.update(id, { review });
  return review;
}
