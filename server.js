// Servidor HTTP do time agêntico da Clyro / Strata AI (Render).
//
// Painel (login Supabase validado no servidor via X-Panel-Token; a
// TEAM_API_KEY legada tem escopo mínimo — só /notify/whatsapp e leitura
// de missões legadas, ver src/team-key.js):
//   GET  /health                   → { status, provider, model, version }
//   GET  /me                       → ator, workspace, papel e permissões
//   GET  /integrations/status      → integrações do servidor (sem segredos)
//   GET  /missions                 → lista resumida (escopo do workspace)
//   POST /missions                 → cria missão (202) — aceita agent_type_id
//   GET  /missions/:id             → status + relatório
//   GET  /missions/:id/diff        → git diff do trabalho
//   GET  /missions/:id/file?path=  → arquivo do trabalho
//   POST /missions/:id/approve     → aprovar/publicar (missions:approve;
//                                     deploy exige também a permissão deploy)
//   POST /missions/:id/reject      → desaprovar (missions:reject)
//   POST /missions/:id/cancel|archive, DELETE /missions/:id
//   GET  /agents                   → tipos de agente + estado ao vivo
//   POST /agents, PATCH|DELETE /agents/:id   (agents:manage)
//   GET  /permissions              → minhas permissões (+ matriz p/ master)
//   PUT  /permissions/users/:id    → permissões de um usuário (auditado)
//   GET  /api-keys, POST /api-keys, DELETE /api-keys/:id (api_keys:manage)
//   GET  /api-keys/logs, GET /audit
//   POST /copilot/persona          → copiloto sugere persona (não cria nada)
//
// API de integração (chave própria strata_live_…, escopos, rate limit):
//   POST /api/v1/missions, GET /api/v1/missions, GET /api/v1/missions/:id
//   GET  /api/v1/agents, POST /api/v1/missions/:id/approve (escopo próprio)
//   Webhook de conclusão opcional, assinado HMAC-SHA256.
//
// Permissão negada barra aqui no servidor (403), não só esconde botão.
// Sem credencial = 401. Modo aberto de desenvolvimento só com
// ALLOW_OPEN_DEV=true explícito (nunca em produção).

import http from 'node:http';
import fs from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import {
  loadConfig, resolveMissionLlm, resolveMissionLlmChain,
} from './src/config.js';
import { validateReferences, referenceMeta } from './src/references.js';
import { validateProjectMemories, selectProjectMemories } from './src/memory.js';
import {
  MissionStore, enqueueMission, diffText, resolveDurationDays, resolveTeamMode, resolveEffortLevel,
} from './src/missions.js';
import { approveAndPublish, rejectMission } from './src/publish.js';
import { resolveWorkPath } from './src/guardrails.js';
import { buildIntegrationsStatus } from './src/integrations-status.js';
import {
  StrataState, RateLimiter, deriveAgentStatus, signWebhook,
  AGENT_PERMISSIONS, USER_PERMISSIONS, API_SCOPES, validateWebhookUrl,
} from './src/strata-state.js';
import { resolvePanelUser } from './src/panel-auth.js';
import { validateCopilotBrief, suggestPersona } from './src/copilot.js';
import { evaluateMission, shouldAutoArchive, tokensToday } from './src/automation.js';
import { notifyEscalation, notifyOwnerWhatsApp } from './src/notify.js';
import { missionVisible as missionVisibleFor } from './src/mission-visibility.js';
import { teamKeyActor, openDevActor, actorHasPermission } from './src/team-key.js';
import { logger, errorLog, healthSummary } from './src/observability.js';

const VERSION = '2.3.0';
const STARTED_AT_MS = Date.now();

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`\n${err.message}\n`);
  process.exit(1);
}

const store = new MissionStore(config.dataDir, config.supabase);
await store.load();
const state = new StrataState(config.dataDir, config.supabase);
await state.load();
const apiRateLimiter = new RateLimiter();
const copilotRateLimiter = new RateLimiter();
const invalidKeyLimiter = new RateLimiter();

// Extras de execução resolvidos do estado atual (tipos da org, agente
// único, permissão de notificar e webhook de conclusão).
function missionExtras(record) {
  const orgId = record.orgId || 'legacy';
  const agentType = record.agentTypeId ? state.getAgentType(orgId, record.agentTypeId) : null;
  return {
    agentTypes: state.listAgentTypes(orgId),
    agentType,
    notifyAllowed: !agentType || (agentType.permissions || []).includes('messages:send')
      || record.teamMode !== 'agent',
    onFinished: async (finished) => {
      await deliverWebhook(finished).catch(() => {});
      await runAutomation(finished).catch((err) =>
        logger.error('automation.failed', { missionId: finished?.id, error: err.message }));
    },
  };
}


// ---------- motor de automação de missões ----------
// Decisão automática auditada ao fim de cada missão (e na varredura):
// publica, redispara dentro do limite, arquiva ou escala para humano.
// Nunca amplia permissão nem envia a terceiro (src/automation.js).
const automationActor = { type: 'automation', userId: null, email: null, role: 'automation' };

async function runAutomation(record, { manual = false } = {}) {
  if (!record) return null;
  const orgId = record.orgId || 'legacy';
  const rules = state.automationRules(orgId);
  const all = [...store.missions.values()];
  const decision = evaluateMission(record, { rules, missions: all });
  if (decision.action === 'none') return decision;
  const stamp = {
    action: decision.action, at: new Date().toISOString(),
    reasons: decision.reasons, checks: decision.checks || [],
    attempts: decision.attempts ?? null, manual,
    category: decision.category || null,
    deploy: decision.deploy ?? null, deployTarget: decision.deployTarget || null,
  };
  const audit = (detail) => {
    state.audit(orgId, automationActor, `automation.${decision.action}`, record.id, detail);
    state.saveSoon();
  };
  if (decision.action === 'archive') {
    await store.update(record.id, {
      automation: { ...(record.automation || {}), decision: stamp },
      archivedAt: new Date().toISOString(),
    });
    audit(decision.reasons.join(' '));
    return decision;
  }
  if (decision.action === 'publish') {
    try {
      // Concluída com sucesso publica sozinha; ferramenta front/back e
      // treinamento QuantumX deployam no destino configurado (regra do
      // Bruno, 19/12/2026). Categoria e sinais ficam na decisão auditada.
      const publish = await approveAndPublish(store, config, record.id,
        { deployTarget: decision.deployTarget || 'none', requireDeploy: Boolean(decision.deploy) });
      if (publish.status === 'publish-failed') {
        throw new Error(`Deploy automático (${decision.deployTarget}) não concluiu: ${publish.vercel?.reason || 'sem detalhe'}. Publicado no GitHub; deploy pendente de atenção humana, sem redisparo em loop.`);
      }
      await store.update(record.id, {
        automation: { ...(record.automation || {}), decision: stamp, escalation: null },
        ...(rules.autoArchive ? { archivedAt: new Date().toISOString() } : {}),
      });
      audit(`Publicada automaticamente (${publish.status}, categoria ${decision.category || 'geral'}${decision.deploy ? `, deploy ${decision.deployTarget}: ${publish.vercel?.status || ''}` : ', sem deploy'}) e ${rules.autoArchive ? 'arquivada' : 'aguardando arquivamento'}.`);
    } catch (err) {
      const escalation = {
        category: decision.deploy ? 'deploy' : 'publicacao', at: new Date().toISOString(),
        reason: `Publicação automática falhou: ${err.message}`,
      };
      await store.update(record.id, {
        automation: { ...(record.automation || {}), decision: stamp, escalation },
      });
      audit(escalation.reason);
      if (rules.notifyEscalations) notifyEscalation(config, store.get(record.id), escalation).catch(() => {});
    }
    return decision;
  }
  if (decision.action === 'retry') {
    const rootId = record.automation?.rootId || record.id;
    const attempt = (record.automation?.attempt || 1) + 1;
    const feedback = decision.reasons.join(' ');
    const retry = store.create({
      mission: `${record.mission}\n\n[Redisparo automático — tentativa ${attempt}. Corrija o motivo da reprovação/falha anterior sem repetir o erro: ${feedback}]`,
      repo_url: record.repo_url, branch: record.branch,
      teamMode: record.teamMode, effortLevel: record.effortLevel,
      orgId: record.orgId, agentTypeId: record.agentTypeId,
      agentTypeName: record.agentTypeName, apiKeyId: record.apiKeyId,
      webhookUrl: record.webhookUrl,
      automation: { rootId, attempt, decision: null, escalation: null, parentId: record.id },
    });
    await store.save();
    await store.update(record.id, {
      automation: { ...(record.automation || {}), decision: stamp, supersededBy: retry.id },
      archivedAt: new Date().toISOString(),
    });
    audit(`Redisparada como tentativa ${attempt} (nova missão ${retry.id}). Chaves do cliente não são persistidas: o redisparo usa o motor da plataforma.`);
    enqueueMission(store, config, retry.id, null, [], null, missionExtras(retry));
    return { ...decision, retryId: retry.id };
  }
  // escalate: fila de atenção humana, sem gastar mais tokens.
  const escalation = {
    category: decision.category || 'revisao', at: new Date().toISOString(),
    reason: decision.reasons.join(' '),
  };
  await store.update(record.id, {
    automation: { ...(record.automation || {}), decision: stamp, escalation },
  });
  audit(escalation.reason);
  if (rules.notifyEscalations) {
    notifyEscalation(config, store.get(record.id), escalation).catch(() => {});
  }
  return decision;
}

// Varredura periódica: só arquiva encerrada antiga já decidida/escalada.
// Publicar/redisparar só acontece ao fim da missão ou no "executar agora"
// do painel — missão antiga pendente nunca publica sozinha no deploy.
async function automationSweep() {
  for (const record of [...store.missions.values()]) {
    const rules = state.automationRules(record.orgId || 'legacy');
    if (shouldAutoArchive(record, rules)) {
      await store.update(record.id, { archivedAt: new Date().toISOString() }).catch(() => {});
      state.audit(record.orgId || 'legacy', automationActor,
        'automation.archive', record.id, `Arquivada após ${rules.archiveAfterDays} dia(s) sem ação.`);
    }
  }
  state.saveSoon();
}
setInterval(() => automationSweep().catch(() => {}), 60 * 60 * 1000).unref?.();
automationSweep().catch(() => {});

// Missões na fila sobrevivem ao reinício: re-enfileira com o motor da
// plataforma (chaves do cliente não são persistidas, por segurança).
for (const m of store.list(true).filter((x) => x.status === 'queued')) {
  logger.info('mission.requeued_after_restart', { missionId: m.id });
  enqueueMission(store, config, m.id, null, [], null, missionExtras(store.get(m.id)));
}

const MAX_BODY_BYTES = 100 * 1024;
const MAX_MISSION_BODY_BYTES = 40 * 1024 * 1024;

// CORS por allowlist (nunca * em rota autenticada). Origens extras do
// whitelabel entram por CORS_ORIGINS (separadas por vírgula) no Render.
const CORS_ORIGINS = new Set([
  'https://strata.ai.clyrolabs.tech',
  'https://painel-time-agentico-cliknet3020-6964s-projects.vercel.app',
  ...(process.env.CORS_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean),
]);

function corsHeaders(req) {
  const origin = req.headers.origin || '';
  const allowed = CORS_ORIGINS.has(origin)
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (!allowed) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Panel-Token, X-Org-Id',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  };
}

function sendJson(req, res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', ...corsHeaders(req), ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendText(req, res, status, body) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...corsHeaders(req) });
  res.end(body);
}

function fail(req, res, status, message, extraHeaders) {
  return sendJson(req, res, status, { error: message }, extraHeaders);
}

async function readBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`Corpo da requisição grande demais (máx. ${Math.round(maxBytes / 1024 / 1024)} MB).`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function publicMission(record) {
  if (!record) return null;
  const { workdir, patch, ...rest } = record; rest.hasPatch = Boolean(patch);
  delete rest.projectMemory;
  delete rest.project_memory;
  delete rest.memories;
  if (rest.llm && typeof rest.llm === 'object') {
    rest.llm = {
      provider: rest.llm.provider || null, model: rest.llm.model || null,
      chain: Array.isArray(rest.llm.chain) ? rest.llm.chain : undefined,
    };
  }
  return rest;
}

// ---------- atores e permissões ----------
function teamKeyMatches(token) {
  if (!config.teamApiKey || !token) return false;
  if (token.length !== config.teamApiKey.length) return false;
  try {
    return timingSafeEqual(Buffer.from(token), Buffer.from(config.teamApiKey));
  } catch {
    return false;
  }
}

// Resolve quem está chamando. X-Panel-Token (login do painel) tem
// precedência e é validado no Supabase; token inválido NÃO cai para a
// chave legada. Chave de integração (strata_…) só onde allowApiKey.
async function resolveActor(req, { allowApiKey = false } = {}) {
  const panelToken = req.headers['x-panel-token'];
  if (panelToken) {
    const user = await resolvePanelUser(config, panelToken, req.headers['x-org-id'] || null);
    return {
      type: 'panel', orgId: user.orgId, role: user.role,
      userId: user.userId, email: user.email,
      permissions: state.permissionsFor(user.orgId, user.userId, user.role),
    };
  }
  const header = req.headers.authorization || '';
  // Conector custom.clyroagents (cofre seguro) envia a TEAM_API_KEY em
  // X-Team-Key; painel/automações antigas usam Authorization: Bearer.
  const token = (header.startsWith('Bearer ') ? header.slice(7).trim() : '')
    || String(req.headers['x-team-key'] || '').trim();
  if (token && teamKeyMatches(token)) {
    // Escopo mínimo (src/team-key.js): notificar + ler missões legadas.
    // Nada de master sem login.
    return teamKeyActor();
  }
  if (token && token.startsWith('strata_')) {
    if (!allowApiKey) {
      const e = new Error('Chave de integração só vale na API /api/v1. No painel, faça login.');
      e.status = 401;
      throw e;
    }
    if (!state.loaded) {
      const e = new Error('Estado do serviço ainda carregando. Tente de novo em instantes.');
      e.status = 503;
      throw e;
    }
    const found = state.findApiKey(token);
    if (!found) {
      const ip = clientIp(req);
      const limit = invalidKeyLimiter.check(`invalid:${ip}`, 30);
      const e = new Error(limit.ok
        ? 'Chave de API inválida ou revogada.'
        : 'Muitas tentativas com chave inválida. Aguarde um minuto.');
      e.status = limit.ok ? 401 : 429;
      throw e;
    }
    return {
      type: 'api-key', orgId: found.orgId, role: 'api',
      userId: null, email: null, apiKeyId: found.record.id,
      apiKey: found.record, scopes: found.record.scopes,
      permissions: [],
    };
  }
  if (!config.teamApiKey && !panelToken && config.allowOpenDev) {
    // Desenvolvimento local com opt-in explícito ALLOW_OPEN_DEV=true.
    return openDevActor();
  }
  const e = new Error('Não autorizado. Faça login no painel.');
  e.status = 401;
  throw e;
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'desconhecido';
}

function hasPerm(actor, perm) {
  return actorHasPermission(actor, perm);
}

function requirePerm(actor, perm, label) {
  if (hasPerm(actor, perm)) return;
  const e = new Error(
    `Permissão negada: ${label || perm}. Peça ao Master do workspace para conceder "${perm}" em Agentes → Permissões.`,
  );
  e.status = 403;
  throw e;
}

// Escopo de workspace das missões (src/mission-visibility.js): missão
// legada sem orgId só para chave legada e Master da org legada/Clyro.
function missionVisible(actor, record) {
  return missionVisibleFor(actor, record, {
    orgId: config.legacyOrgId, ownerEmails: config.legacyOwnerEmails,
  });
}

function visibleMissions(actor, includeArchived = false) {
  return store.list(includeArchived)
    .filter((m) => missionVisible(actor, store.get(m.id)));
}

// ---------- webhook de conclusão ----------
async function deliverWebhook(record) {
  if (!record?.webhookUrl || !record.apiKeyId) return;
  const org = state.org(record.orgId || 'legacy');
  const key = org.apiKeys.find((k) => k.id === record.apiKeyId);
  if (!key) return;
  const body = JSON.stringify({
    event: 'mission.finished',
    at: new Date().toISOString(),
    mission: {
      id: record.id, status: record.status, phase: record.phase || null,
      mission: record.mission, repo_url: record.repo_url,
      agent_type_id: record.agentTypeId || null,
      summary: record.report?.summary || record.error || null,
      files_changed: record.report?.files_changed || [],
      finished_at: record.finishedAt || null,
    },
  });
  const signature = `sha256=${signWebhook(key.hash, body)}`;
  let lastStatus = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(record.webhookUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          'X-Strata-Event': 'mission.finished',
          'X-Strata-Signature': signature,
        },
        body,
        signal: AbortSignal.timeout(10000),
      });
      lastStatus = res.status;
      if (res.ok) break;
    } catch (err) {
      lastStatus = `erro: ${err.message}`.slice(0, 120);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 2000 * attempt));
  }
  await store.update(record.id, {
    webhookDelivery: { at: new Date().toISOString(), status: lastStatus },
  }).catch(() => {});
}

// ---------- criação de missão (painel e API compartilham) ----------
async function createMission(body, actor) {
  const mission = typeof body.mission === 'string' ? body.mission.trim() : '';
  const repoUrl = typeof body.repo_url === 'string' ? body.repo_url.trim() : '';
  const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : null;
  if (!mission) throw Object.assign(new Error('Campo obrigatório: mission (string não vazia).'), { status: 400 });
  if (!repoUrl) throw Object.assign(new Error('Campo obrigatório: repo_url (URL git https:// ou git@).'), { status: 400 });
  if (branch && !/^[A-Za-z0-9][A-Za-z0-9_.\/-]*$/.test(branch)) {
    throw Object.assign(new Error('Campo branch inválido.'), { status: 400 });
  }
  let engines = [];
  let references = [];
  let durationDays = null;
  let teamMode = 'full';
  let effortLevel = 'medium';
  let projectMemory = { enabled: true, memories: [] };
  let agentType = null;
  let webhookUrl = '';
  try {
    teamMode = resolveTeamMode(body.team_mode ?? body.mode);
    effortLevel = resolveEffortLevel(body.effort_level ?? body.effort);
    if (body.agent_type_id) {
      agentType = state.getAgentType(actor.orgId, String(body.agent_type_id));
      if (!agentType) throw new Error('agent_type_id não encontrado neste workspace.');
      if (!agentType.active) {
        throw new Error(`O agente "${agentType.name}" está desativado no dashboard. Reative-o ou escolha outro.`);
      }
      teamMode = 'agent';
    } else if (teamMode === 'agent') {
      throw new Error('team_mode "agent" exige agent_type_id (veja GET /agents).');
    }
    webhookUrl = validateWebhookUrl(body.webhook_url || actor.apiKey?.webhookUrl || '');
    engines = resolveMissionLlmChain(body.llm_chain);
    if (!engines.length && body.llm) engines = [resolveMissionLlm(body.llm)];
    if (body.llm_platform_fallback === true && engines.length) {
      engines = [...engines, { ...config.llm, providerKey: 'plataforma' }];
    }
    references = validateReferences(body.references);
    durationDays = resolveDurationDays(body.duration_days);
    const validatedMemory = validateProjectMemories(
      body.project_memory !== undefined ? body.project_memory
        : body.memories !== undefined ? body.memories
          : body.project_memories,
    );
    projectMemory = {
      enabled: validatedMemory.enabled,
      memories: validatedMemory.enabled
        ? selectProjectMemories(validatedMemory.memories, repoUrl, mission)
        : [],
    };
  } catch (err) {
    throw Object.assign(err, { status: err.status || 400 });
  }
  const rules = state.automationRules(actor.orgId);
  if (rules.enabled && rules.tokenBudgetPerDay > 0) {
    const used = tokensToday([...store.missions.values()], actor.orgId);
    if (used >= rules.tokenBudgetPerDay) {
      throw Object.assign(new Error(
        `Orçamento diário de tokens do workspace estourado (${used} de ${rules.tokenBudgetPerDay}). Missão cortada pela automação para não desperdiçar; ajuste o teto em Automação ou aguarde amanhã.`,
      ), { status: 429 });
    }
  }
  const record = store.create({
    mission, repo_url: repoUrl, branch,
    llmMeta: engines.length
      ? {
          provider: engines[0].providerKey, model: engines[0].model,
          chain: engines.map((e) => ({ provider: e.providerKey, model: e.model })),
        }
      : null,
    durationDays,
    referencesMeta: referenceMeta(references),
    teamMode,
    effortLevel,
    memoryEnabled: projectMemory.enabled,
    memoryUsedCount: projectMemory.memories.length,
    memoryTypes: projectMemory.memories.map((m) => m.type),
    orgId: actor.type === 'team-key' && actor.openDev ? null : actor.orgId,
    agentTypeId: agentType?.id || null,
    agentTypeName: agentType?.name || null,
    apiKeyId: actor.apiKeyId || null,
    webhookUrl: webhookUrl || null,
  });
  await store.save();
  state.audit(actor.orgId, actor, 'mission.create', record.id,
    `${teamMode}${agentType ? `/${agentType.name}` : ''} · ${mission.slice(0, 120)}`);
  state.saveSoon();
  enqueueMission(store, config, record.id,
    engines.length ? engines : null, references, projectMemory, missionExtras(record));
  return {
    id: record.id, status: 'queued', team_mode: teamMode, effort_level: effortLevel,
    agent_type_id: agentType?.id || null,
    project_memory: { enabled: projectMemory.enabled, used_count: projectMemory.memories.length },
  };
}

async function approveMission(actor, id, body) {
  const record = store.get(id);
  if (!record || !missionVisible(actor, record)) {
    throw Object.assign(new Error('Missão não encontrada.'), { status: 404 });
  }
  requirePerm(actor, 'missions:approve', 'aprovar/publicar missão');
  const deployTarget = typeof body?.deploy_target === 'string' ? body.deploy_target : 'vercel';
  // Na API, o escopo missions:approve já é a concessão explícita de
  // publicar; no painel, deploy é permissão separada do usuário.
  if (deployTarget !== 'none' && actor.type === 'panel') {
    requirePerm(actor, 'deploy', 'fazer deploy de produção');
  }
  // Agente sem permissão de deploy: só o Master aprova a publicação.
  if (record.agentTypeId && actor.type === 'panel' && actor.role !== 'master') {
    const type = state.getAgentType(record.orgId || actor.orgId, record.agentTypeId);
    if (type && !(type.permissions || []).includes('deploy')) {
      throw Object.assign(new Error(
        `O agente "${type.name}" não tem permissão de deploy: a publicação desta missão é só do Master.`,
      ), { status: 403 });
    }
  }
  const publish = await approveAndPublish(store, config, id, { deployTarget });
  state.audit(actor.orgId, actor, 'mission.approve', id, `deploy_target=${deployTarget}`);
  state.saveSoon();
  return publish;
}

const server = http.createServer(async (req, res) => {
  const requestStartedAt = Date.now();
  res.on('finish', () => {
    // Log estruturado de requisição (sem corpo, sem credencial).
    const fields = {
      method: req.method, path: String(req.url || '').split('?')[0],
      status: res.statusCode, ms: Date.now() - requestStartedAt,
    };
    if (res.statusCode >= 500) logger.error('http.request', fields);
    else if (res.statusCode >= 400) logger.warn('http.request', fields);
    else logger.info('http.request', fields);
  });
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(req));
      return res.end();
    }
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const parts = url.pathname.split('/').filter(Boolean);

    if (req.method === 'GET' && url.pathname === '/health') {
      const health = healthSummary({
        version: VERSION, provider: config.llm.provider, model: config.llm.model,
        stateLoaded: state.loaded, missionsLoaded: store.loaded,
        missions: [...store.missions.values()],
        supabaseConfigured: Boolean(config.supabase.url && config.supabase.serviceKey),
        teamKeyConfigured: Boolean(config.teamApiKey),
        startedAtMs: STARTED_AT_MS,
      });
      return sendJson(req, res, health.status === 'ok' ? 200 : 503, health);
    }

    // ----- API de integração /api/v1 (chave própria, escopos, limites) -----
    if (parts[0] === 'api' && parts[1] === 'v1') {
      const startedAt = Date.now();
      let actor = null;
      let status = 500;
      try {
        actor = await resolveActor(req, { allowApiKey: true });
        if (actor.type !== 'api-key') {
          throw Object.assign(new Error(
            'A API de integração exige uma chave própria (strata_live_…), gerada no dashboard em API de integração.',
          ), { status: 401 });
        }
        // Rate limit fail-closed por chave; criar missão tem teto menor.
        const isCreate = req.method === 'POST' && parts[2] === 'missions' && parts.length === 3;
        const limit = isCreate
          ? Math.min(10, actor.apiKey.rateLimitPerMin || 60)
          : (actor.apiKey.rateLimitPerMin || 60);
        const rate = apiRateLimiter.check(
          `${actor.apiKeyId}:${isCreate ? 'create' : 'read'}`, limit);
        if (!rate.ok) {
          throw Object.assign(new Error(
            `Limite de requisições da chave atingido (${limit}/min). Tente de novo em ${rate.retryAfterSec}s.`,
          ), { status: 429, retryAfterSec: rate.retryAfterSec });
        }
        actor.apiKey.lastUsedAt = new Date().toISOString();

        if (req.method === 'GET' && parts[2] === 'agents' && parts.length === 3) {
          requirePerm(actor, 'agents:read', 'listar agentes');
          status = 200;
          return sendJson(req, res, status, {
            agents: deriveAgentStatus(state.listAgentTypes(actor.orgId),
              visibleMissions(actor, true).map((m) => store.get(m.id)).filter(Boolean)),
          }, { 'X-RateLimit-Remaining': String(rate.remaining) });
        }
        if (req.method === 'GET' && parts[2] === 'missions' && parts.length === 3) {
          requirePerm(actor, 'missions:read', 'listar missões');
          status = 200;
          return sendJson(req, res, status,
            { missions: visibleMissions(actor, url.searchParams.get('archived') === '1') },
            { 'X-RateLimit-Remaining': String(rate.remaining) });
        }
        if (req.method === 'POST' && parts[2] === 'missions' && parts.length === 3) {
          requirePerm(actor, 'missions:create', 'criar missão');
          let body;
          try { body = await readBody(req, MAX_MISSION_BODY_BYTES); }
          catch (err) { throw Object.assign(new Error(`Corpo inválido: ${err.message}`), { status: 400 }); }
          const created = await createMission(body, actor);
          status = 202;
          return sendJson(req, res, status, created,
            { 'X-RateLimit-Remaining': String(rate.remaining) });
        }
        if (req.method === 'GET' && parts[2] === 'missions' && parts.length === 4) {
          requirePerm(actor, 'missions:read', 'consultar missão');
          const record = store.get(parts[3]);
          if (!record || !missionVisible(actor, record)) {
            throw Object.assign(new Error('Missão não encontrada.'), { status: 404 });
          }
          status = 200;
          return sendJson(req, res, status, publicMission(record),
            { 'X-RateLimit-Remaining': String(rate.remaining) });
        }
        if (req.method === 'POST' && parts[2] === 'missions' && parts.length === 5 && parts[4] === 'approve') {
          requirePerm(actor, 'missions:approve', 'aprovar/publicar missão');
          let body = {};
          try { body = await readBody(req); } catch { /* corpo opcional */ }
          const publish = await approveMission(actor, parts[3], body);
          status = 200;
          return sendJson(req, res, status, { publish });
        }
        throw Object.assign(new Error('Rota de API não encontrada. Veja a documentação no dashboard (API de integração).'), { status: 404 });
      } catch (err) {
        status = err.status || 500;
        const headers = err.retryAfterSec ? { 'Retry-After': String(err.retryAfterSec) } : {};
        return fail(req, res, status, err.message, headers);
      } finally {
        if (actor?.apiKeyId) {
          state.logApi(actor.orgId, {
            apiKeyId: actor.apiKeyId, keyName: actor.apiKey.name,
            method: req.method, path: url.pathname, status,
            ip: clientIp(req), ms: Date.now() - startedAt,
          });
        }
      }
    }

    // Daqui em diante: painel (login) ou chave legada.
    const actor = await resolveActor(req);

    if (req.method === 'GET' && url.pathname === '/me') {
      return sendJson(req, res, 200, {
        type: actor.type, orgId: actor.orgId, role: actor.role,
        userId: actor.userId, email: actor.email, permissions: actor.permissions,
        userPermissions: USER_PERMISSIONS, agentPermissions: AGENT_PERMISSIONS,
        apiScopes: API_SCOPES,
      });
    }

    if (req.method === 'GET' && url.pathname === '/integrations/status') {
      if (!(actor.type === 'panel' && actor.role === 'master') && !actor.openDev) {
        throw Object.assign(new Error('Só o Master do painel vê o status das integrações.'), { status: 403 });
      }
      return sendJson(req, res, 200, buildIntegrationsStatus(config));
    }

    // Observabilidade: saúde + erros/falhas recentes, só Master.
    if (req.method === 'GET' && url.pathname === '/observability') {
      if (!(actor.type === 'panel' && actor.role === 'master') && !actor.openDev) {
        throw Object.assign(new Error('Só o Master do painel vê a observabilidade.'), { status: 403 });
      }
      return sendJson(req, res, 200, {
        health: healthSummary({
          version: VERSION, provider: config.llm.provider, model: config.llm.model,
          stateLoaded: state.loaded, missionsLoaded: store.loaded,
          missions: [...store.missions.values()],
          supabaseConfigured: Boolean(config.supabase.url && config.supabase.serviceKey),
          teamKeyConfigured: Boolean(config.teamApiKey),
          startedAtMs: STARTED_AT_MS,
        }),
        recentErrors: errorLog.list(50),
      });
    }

    // Aviso WhatsApp ao dono (aprovação de disparo AI Sales etc.):
    // só Master do painel ou chave legada do time; destino é sempre o
    // número configurado no servidor, nunca um número do corpo.
    if (req.method === 'POST' && url.pathname === '/notify/whatsapp') {
      if (!(actor.type === 'team-key' || (actor.type === 'panel' && actor.role === 'master'))) {
        throw Object.assign(new Error('Só o Master ou a chave do time pode pedir aviso no WhatsApp.'), { status: 403 });
      }
      let body = {};
      try { body = await readBody(req); } catch { /* corpo opcional */ }
      const result = await notifyOwnerWhatsApp(config, {
        title: String(body.title || '').slice(0, 200),
        summary: String(body.summary || '').slice(0, 500),
        text: String(body.text || '').slice(0, 4000),
      });
      state.audit(actor.orgId, actor, 'notify.whatsapp', null,
        `sent=${result.sent}${result.reason ? ' reason=' + result.reason : ''}`);
      state.saveSoon();
      return sendJson(req, res, result.sent ? 200 : 502, result);
    }


    // ----- automação de missões (regras, fila de atenção, executar) -----
    if (parts[0] === 'automation') {
      if (req.method === 'GET' && parts[1] === 'rules' && parts.length === 2) {
        requirePerm(actor, 'missions:read', 'ver as regras de automação');
        return sendJson(req, res, 200, { rules: state.automationRules(actor.orgId) });
      }
      if (req.method === 'PUT' && parts[1] === 'rules' && parts.length === 2) {
        if (actor.role !== 'master') requirePerm(actor, 'permissions:manage', 'editar as regras de automação');
        const body = await readBody(req).catch((err) => { throw Object.assign(err, { status: 400 }); });
        let rules;
        try { rules = await state.setAutomationRules(actor.orgId, body.rules || body, actor); }
        catch (err) { throw Object.assign(err, { status: err.status || 400 }); }
        return sendJson(req, res, 200, { rules });
      }
      if (req.method === 'GET' && parts[1] === 'attention' && parts.length === 2) {
        requirePerm(actor, 'missions:read', 'ver a fila de atenção');
        const attention = visibleMissions(actor, true)
          .map((m) => store.get(m.id))
          .filter((m) => m && !m.archivedAt && m.automation?.escalation
            && !m.review && m.publish?.status !== 'published')
          .map((m) => ({
            id: m.id, mission: m.mission, repo_url: m.repo_url, status: m.status,
            finishedAt: m.finishedAt, escalation: m.automation.escalation,
            decision: m.automation.decision || null,
          }));
        const decisions = state.org(actor.orgId).audit
          .filter((a) => String(a.action).startsWith('automation.')).slice(0, 30);
        return sendJson(req, res, 200, { attention, decisions });
      }
      if (req.method === 'POST' && parts[1] === 'run' && parts.length === 2) {
        if (actor.role !== 'master') requirePerm(actor, 'missions:approve', 'executar a automação agora');
        const pending = visibleMissions(actor, true)
          .map((m) => store.get(m.id))
          .filter((m) => m && !m.archivedAt
            && ['completed', 'blocked', 'failed'].includes(m.status)
            && !m.review && m.publish?.status !== 'published');
        const results = [];
        for (const m of pending) {
          const d = await runAutomation(m, { manual: true }).catch((err) =>
            ({ action: 'error', reasons: [err.message] }));
          results.push({ id: m.id, action: d?.action || 'none', reasons: d?.reasons || [] });
        }
        await automationSweep();
        return sendJson(req, res, 200, { evaluated: results.length, results });
      }
    }

    // ----- tipos de agente (dashboard) -----
    if (parts[0] === 'agents') {
      if (req.method === 'GET' && parts.length === 1) {
        if (!hasPerm(actor, 'missions:read') && !hasPerm(actor, 'agents:manage')) {
          requirePerm(actor, 'missions:read', 'ver o dashboard de agentes');
        }
        return sendJson(req, res, 200, {
          agents: deriveAgentStatus(state.listAgentTypes(actor.orgId),
            visibleMissions(actor, true).map((m) => store.get(m.id)).filter(Boolean)),
          missions: visibleMissions(actor).slice(0, 20),
        });
      }
      if (req.method === 'POST' && parts.length === 1) {
        requirePerm(actor, 'agents:manage', 'criar tipo de agente');
        const body = await readBody(req).catch((err) => { throw Object.assign(err, { status: 400 }); });
        const type = await state.createAgentType(actor.orgId, body, actor);
        return sendJson(req, res, 201, { agent: type });
      }
      if (req.method === 'PATCH' && parts.length === 2) {
        requirePerm(actor, 'agents:manage', 'editar tipo de agente');
        const body = await readBody(req).catch((err) => { throw Object.assign(err, { status: 400 }); });
        const type = await state.updateAgentType(actor.orgId, parts[1], body, actor);
        return sendJson(req, res, 200, { agent: type });
      }
      if (req.method === 'DELETE' && parts.length === 2) {
        requirePerm(actor, 'agents:manage', 'remover tipo de agente');
        const type = await state.removeAgentType(actor.orgId, parts[1], actor);
        return sendJson(req, res, 200, { deleted: type.id, name: type.name });
      }
    }

    // ----- copiloto de personas (sugere; não cria) -----
    if (req.method === 'POST' && url.pathname === '/copilot/persona') {
      requirePerm(actor, 'agents:manage', 'usar o copiloto de personas');
      const rate = copilotRateLimiter.check(
        `copilot:${actor.userId || actor.type}:${actor.orgId}`, 10);
      if (!rate.ok) {
        return fail(req, res, 429,
          `Limite do copiloto atingido (10 sugestões/min). Tente de novo em ${rate.retryAfterSec}s.`,
          { 'Retry-After': String(rate.retryAfterSec) });
      }
      const body = await readBody(req).catch((err) => { throw Object.assign(err, { status: 400 }); });
      const brief = validateCopilotBrief(body);
      // Teto de concessão: master concede tudo; operador, só o que tem.
      const grantable = actor.role === 'master'
        ? [...AGENT_PERMISSIONS]
        : AGENT_PERMISSIONS.filter((p) => (actor.permissions || []).includes(p));
      let llm = config.llm;
      if (body.llm) {
        try { llm = resolveMissionLlm(body.llm); }
        catch (err) { throw Object.assign(err, { status: 400 }); }
      }
      const suggestion = await suggestPersona({ llm, brief, grantablePermissions: grantable });
      state.audit(actor.orgId, actor, 'copilot.persona_suggest', null,
        suggestion.name);
      state.saveSoon();
      return sendJson(req, res, 200, { suggestion, grantablePermissions: grantable });
    }

    // ----- permissões por usuário -----
    if (parts[0] === 'permissions') {
      if (req.method === 'GET' && parts.length === 1) {
        const canManage = hasPerm(actor, 'permissions:manage');
        return sendJson(req, res, 200, {
          mine: actor.permissions,
          role: actor.role,
          all: USER_PERMISSIONS,
          users: canManage ? state.org(actor.orgId).userPermissions : undefined,
          operatorDefault: canManage
            ? state.permissionsFor(actor.orgId, '__sem_custom__', 'operador') : undefined,
        });
      }
      if (req.method === 'PUT' && parts.length === 3 && parts[1] === 'users') {
        requirePerm(actor, 'permissions:manage', 'gerenciar permissões de usuários');
        if (actor.type === 'panel' && actor.role !== 'master' && parts[2] === actor.userId) {
          throw Object.assign(new Error(
            'Você não pode alterar as suas próprias permissões (escalada de privilégio). Peça ao Master.',
          ), { status: 403 });
        }
        const body = await readBody(req).catch((err) => { throw Object.assign(err, { status: 400 }); });
        const permissions = await state.setUserPermissions(
          actor.orgId, parts[2], body.permissions, actor);
        return sendJson(req, res, 200, { userId: parts[2], permissions });
      }
    }

    // ----- chaves de API de integração -----
    if (parts[0] === 'api-keys') {
      if (req.method === 'GET' && parts.length === 1) {
        requirePerm(actor, 'api_keys:manage', 'ver chaves de API');
        return sendJson(req, res, 200, {
          keys: state.org(actor.orgId).apiKeys.map((k) => state.publicApiKey(k)),
          scopes: API_SCOPES,
        });
      }
      if (req.method === 'GET' && parts.length === 2 && parts[1] === 'logs') {
        requirePerm(actor, 'api_keys:manage', 'ver logs da API');
        return sendJson(req, res, 200, { logs: state.org(actor.orgId).apiLogs.slice(0, 100) });
      }
      if (req.method === 'POST' && parts.length === 1) {
        requirePerm(actor, 'api_keys:manage', 'gerar chave de API');
        const body = await readBody(req).catch((err) => { throw Object.assign(err, { status: 400 }); });
        const webhookUrl = validateWebhookUrl(body.webhook_url || '');
        const { record, secret } = await state.createApiKey(actor.orgId, {
          name: body.name, scopes: body.scopes, webhookUrl,
          rateLimitPerMin: body.rate_limit_per_min,
        }, actor);
        // A chave aparece UMA vez, nesta resposta. Depois, só o prefixo.
        return sendJson(req, res, 201, {
          key: state.publicApiKey(record), secret,
          warning: 'Guarde a chave agora: ela não será mostrada de novo.',
        });
      }
      if (req.method === 'DELETE' && parts.length === 2) {
        requirePerm(actor, 'api_keys:manage', 'revogar chave de API');
        const record = await state.revokeApiKey(actor.orgId, parts[1], actor);
        return sendJson(req, res, 200, { revoked: record.id, name: record.name });
      }
    }

    if (req.method === 'GET' && url.pathname === '/audit') {
      if (!hasPerm(actor, 'permissions:manage') && actor.role !== 'master') {
        requirePerm(actor, 'permissions:manage', 'ver a auditoria');
      }
      return sendJson(req, res, 200, { audit: state.org(actor.orgId).audit.slice(0, 100) });
    }

    // ----- missões (painel) -----
    if (parts[0] === 'missions') {
      if (req.method === 'GET' && parts.length === 1) {
        requirePerm(actor, 'missions:read', 'listar missões');
        return sendJson(req, res, 200, {
          missions: visibleMissions(actor, url.searchParams.get('archived') === '1'),
        });
      }

      if (req.method === 'POST' && parts.length === 2 && parts[1] === 'archive-finished') {
        if (actor.role !== 'master') requirePerm(actor, 'missions:approve', 'arquivar missões');
        const ids = await store.archiveFinished();
        return sendJson(req, res, 200, { archived: ids.length, ids });
      }

      if (req.method === 'POST' && parts.length === 1) {
        requirePerm(actor, 'missions:create', 'criar missão');
        let body;
        try { body = await readBody(req, MAX_MISSION_BODY_BYTES); }
        catch (err) { return fail(req, res, 400, `Corpo inválido: ${err.message}`); }
        const created = await createMission(body, actor);
        return sendJson(req, res, 202, created);
      }

      const record = parts.length >= 2 ? store.get(parts[1]) : null;
      const visible = record && missionVisible(actor, record);

      if (req.method === 'GET' && parts.length === 2) {
        requirePerm(actor, 'missions:read', 'consultar missão');
        if (!visible) return fail(req, res, 404, 'Missão não encontrada.');
        return sendJson(req, res, 200, publicMission(record));
      }

      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'diff') {
        requirePerm(actor, 'missions:read', 'ver o diff da missão');
        if (!visible) return fail(req, res, 404, 'Missão não encontrada.');
        if (record.status === 'queued') return fail(req, res, 409, 'Missão ainda não começou.');
        return sendText(req, res, 200, await diffText(record.workdir, record.baseSha, record.patch));
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'approve') {
        let body = {};
        try { body = await readBody(req); } catch { /* corpo é opcional */ }
        const publish = await approveMission(actor, parts[1], body);
        return sendJson(req, res, 200, { publish });
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'cancel') {
        requirePerm(actor, 'missions:create', 'cancelar missão');
        if (!visible) return fail(req, res, 404, 'Missão não encontrada.');
        const m = await store.cancel(parts[1]);
        return sendJson(req, res, 200, { id: m.id, status: m.status });
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'archive') {
        if (actor.role !== 'master') requirePerm(actor, 'missions:approve', 'arquivar missão');
        if (!visible) return fail(req, res, 404, 'Missão não encontrada.');
        const m = await store.archive(parts[1]);
        return sendJson(req, res, 200, { id: m.id, archivedAt: m.archivedAt });
      }

      if (req.method === 'DELETE' && parts.length === 2) {
        if (actor.role !== 'master') requirePerm(actor, 'missions:approve', 'apagar missão');
        if (!visible) return fail(req, res, 404, 'Missão não encontrada.');
        const id = await store.remove(parts[1]);
        state.audit(actor.orgId, actor, 'mission.delete', id, '');
        state.saveSoon();
        return sendJson(req, res, 200, { id, deleted: true });
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'reject') {
        requirePerm(actor, 'missions:reject', 'desaprovar missão');
        if (!visible) return fail(req, res, 404, 'Missão não encontrada.');
        let body = {};
        try { body = await readBody(req); } catch { /* corpo é opcional */ }
        const review = await rejectMission(store, parts[1], body.reason || '');
        state.audit(actor.orgId, actor, 'mission.reject', parts[1],
          String(body.reason || '').slice(0, 200));
        state.saveSoon();
        return sendJson(req, res, 200, { review });
      }

      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'file') {
        requirePerm(actor, 'missions:read', 'ler arquivo da missão');
        if (!visible) return fail(req, res, 404, 'Missão não encontrada.');
        const filePath = url.searchParams.get('path') || '';
        try {
          const file = resolveWorkPath(record.workdir, filePath);
          const content = await fs.readFile(file, 'utf8');
          return sendText(req, res, 200, content);
        } catch (err) {
          return fail(req, res, 400, err.message);
        }
      }
    }

    return fail(req, res, 404, 'Rota não encontrada.');
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) {
      errorLog.record('http.error', {
        method: req.method, path: String(req.url || '').split('?')[0],
        status, error: err.message,
      });
    }
    return fail(req, res, status, err.message);
  }
});

server.listen(config.port, config.host, () => {
  logger.info('server.started', {
    version: VERSION, host: config.host, port: config.port,
    provider: config.llm.provider, model: config.llm.model,
    supabasePersistence: Boolean(config.supabase.url && config.supabase.serviceKey),
    scopedLegacyAuth: Boolean(config.teamApiKey),
    panelLogin: Boolean(config.supabase.url),
    openDev: Boolean(config.allowOpenDev),
    missionTimeoutMs: config.missionTimeoutMs, execTimeoutMs: config.execTimeoutMs,
  });
  if (config.allowOpenDev) {
    logger.warn('server.open_dev_enabled', {
      warning: 'ALLOW_OPEN_DEV=true: serviço aberto sem login. Nunca em produção.',
    });
  }
});
