// Servidor HTTP do time agêntico da Clyro (standalone, para o Render).
//
//   GET  /health              → { status: 'ok', provider, model }
//   GET  /integrations/status → integrações configuradas no servidor
//                                (só booleanos, sem segredos; exige a
//                                TEAM_API_KEY quando ela está ativa)
//   GET  /missions            → lista resumida das missões
//   POST /missions            → { mission, repo_url, branch?, llm?, llm_chain?, references?, duration_days?, team_mode?, effort_level?, project_memory? } → 202
//                                llm opcional = chave do cliente p/ esta missão (nunca persistida)
//                                project_memory = { enabled?, memories: [{type, content, repo_url?}] }
//                                (ou memories direto; máx. 8; conteúdo nunca persistido —
//                                aprendizados novos voltam em report.project_memory.learnings)
//   GET  /missions/:id        → status + relatório final (pt-BR)
//   GET  /missions/:id/diff   → git diff do trabalho (extra)
//   GET  /missions/:id/file?path=... → conteúdo de um arquivo do trabalho (extra)
//   POST /missions/:id/approve → aprovação: push no GitHub + deploy
//                                de produção no Vercel (automáticos)
//   POST /missions/:id/reject  → desaprovação (motivo opcional); nada publica
//
// Sem chave de LLM configurada o processo RECUSA iniciar (ver src/config.js).
// Se TEAM_API_KEY estiver definida, as rotas /missions exigem
// Authorization: Bearer <TEAM_API_KEY>.

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { loadConfig, resolveMissionLlm, resolveMissionLlmChain } from './src/config.js';
import { validateReferences, referenceMeta } from './src/references.js';
import { validateProjectMemories, selectProjectMemories } from './src/memory.js';
import { MissionStore, enqueueMission, diffText, resolveDurationDays, resolveTeamMode, resolveEffortLevel } from './src/missions.js';
import { approveAndPublish, rejectMission } from './src/publish.js';
import { resolveWorkPath } from './src/guardrails.js';
import { buildIntegrationsStatus } from './src/integrations-status.js';
import fs from 'node:fs/promises';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`\n${err.message}\n`);
  process.exit(1);
}

const store = new MissionStore(config.dataDir, config.supabase);
await store.load();
// Missões na fila sobrevivem ao reinício: re-enfileira com o motor da
// plataforma (chaves do cliente não são persistidas, por segurança).
for (const m of store.list().filter((x) => x.status === 'queued')) {
  console.log(`Re-enfileirando missão ${m.id} após reinício.`);
  enqueueMission(store, config, m.id, null, [], null);
}

const MAX_BODY_BYTES = 100 * 1024;
// POST /missions aceita arquivos de referência em base64 (até 25 MB no total).
const MAX_MISSION_BODY_BYTES = 40 * 1024 * 1024;

// CORS: o painel do time (hospedado no Vercel) chama esta API do navegador.
// Sem estes headers o navegador bloqueia as chamadas. A chave TEAM_API_KEY
// continua sendo a proteção da API — CORS apenas libera a origem.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS });
  res.end(data);
}

function sendText(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': contentType, ...CORS_HEADERS });
  res.end(body);
}

function authorized(req) {
  if (!config.teamApiKey) return true;
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token || token.length !== config.teamApiKey.length) return false;
  try {
    return timingSafeEqual(Buffer.from(token), Buffer.from(config.teamApiKey));
  } catch {
    return false;
  }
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
  // Defesa em profundidade: conteúdo de memória enviada nunca sai pela API
  // (no registro só existem memoryEnabled/memoryUsedCount/memoryTypes).
  delete rest.projectMemory;
  delete rest.project_memory;
  delete rest.memories;
  // Defesa em profundidade: a chave do cliente nunca sai pela API.
  if (rest.llm && typeof rest.llm === 'object') {
    rest.llm = {
      provider: rest.llm.provider || null, model: rest.llm.model || null,
      chain: Array.isArray(rest.llm.chain) ? rest.llm.chain : undefined,
    };
  }
  return rest;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS_HEADERS);
      return res.end();
    }
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const parts = url.pathname.split('/').filter(Boolean);

    if (req.method === 'GET' && url.pathname === '/health') {
      return sendJson(res, 200, { status: 'ok', provider: config.llm.provider, model: config.llm.model });
    }

    if (req.method === 'GET' && url.pathname === '/integrations/status') {
      if (!authorized(req)) return sendJson(res, 401, { error: 'Não autorizado. Envie Authorization: Bearer <TEAM_API_KEY>.' });
      return sendJson(res, 200, buildIntegrationsStatus(config));
    }

    if (parts[0] === 'missions') {
      if (!authorized(req)) return sendJson(res, 401, { error: 'Não autorizado. Envie Authorization: Bearer <TEAM_API_KEY>.' });

      if (req.method === 'GET' && parts.length === 1) {
        return sendJson(res, 200, { missions: store.list(url.searchParams.get('archived') === '1') });
      }

      if (req.method === 'POST' && parts.length === 2 && parts[1] === 'archive-finished') {
        const ids = await store.archiveFinished();
        return sendJson(res, 200, { archived: ids.length, ids });
      }

      if (req.method === 'POST' && parts.length === 1) {
        let body;
        try {
          body = await readBody(req, MAX_MISSION_BODY_BYTES);
        } catch (err) {
          return sendJson(res, 400, { error: `Corpo inválido: ${err.message}` });
        }
        const mission = typeof body.mission === 'string' ? body.mission.trim() : '';
        const repoUrl = typeof body.repo_url === 'string' ? body.repo_url.trim() : '';
        const branch = typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : null;
        if (!mission) return sendJson(res, 400, { error: 'Campo obrigatório: mission (string não vazia).' });
        if (!repoUrl) return sendJson(res, 400, { error: 'Campo obrigatório: repo_url (URL git https:// ou git@).' });
        if (branch && !/^[A-Za-z0-9][A-Za-z0-9_.\/-]*$/.test(branch)) {
          return sendJson(res, 400, { error: 'Campo branch inválido.' });
        }
        let engines = [];
        let references = [];
        let durationDays = null;
        let teamMode = 'full';
        let effortLevel = 'medium';
        let projectMemory = { enabled: true, memories: [] };
        try {
          teamMode = resolveTeamMode(body.team_mode ?? body.mode);
          effortLevel = resolveEffortLevel(body.effort_level ?? body.effort);
          engines = resolveMissionLlmChain(body.llm_chain);
          if (!engines.length && body.llm) engines = [resolveMissionLlm(body.llm)];
          // Último recurso opcional: motor padrão da plataforma (workspace
          // legado/Clyro). A chave do ambiente nunca sai do servidor.
          if (body.llm_platform_fallback === true && engines.length) {
            engines = [...engines, { ...config.llm, providerKey: 'plataforma' }];
          }
          references = validateReferences(body.references);
          durationDays = resolveDurationDays(body.duration_days);
          // Memória do projeto: project_memory {enabled, memories} ou
          // memories direto. Toggle desligado = não injeta nem extrai.
          const validatedMemory = validateProjectMemories(
            body.project_memory !== undefined ? body.project_memory
              : body.memories !== undefined ? body.memories
                : body.project_memories,
          );
          projectMemory = {
            enabled: validatedMemory.enabled,
            // Seleção final no serviço: mesmo repo, relevância, teto.
            memories: validatedMemory.enabled
              ? selectProjectMemories(validatedMemory.memories, repoUrl, mission)
              : [],
          };
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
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
          // Só metadados no registro; o conteúdo vive na closure da fila.
          memoryEnabled: projectMemory.enabled,
          memoryUsedCount: projectMemory.memories.length,
          memoryTypes: projectMemory.memories.map((m) => m.type),
        });
        await store.save();
        enqueueMission(store, config, record.id, engines.length ? engines : null, references, projectMemory);
        return sendJson(res, 202, {
          id: record.id, status: 'queued', team_mode: teamMode, effort_level: effortLevel,
          project_memory: { enabled: projectMemory.enabled, used_count: projectMemory.memories.length },
        });
      }

      if (req.method === 'GET' && parts.length === 2) {
        const record = store.get(parts[1]);
        if (!record) return sendJson(res, 404, { error: 'Missão não encontrada.' });
        return sendJson(res, 200, publicMission(record));
      }

      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'diff') {
        const record = store.get(parts[1]);
        if (!record) return sendJson(res, 404, { error: 'Missão não encontrada.' });
        if (record.status === 'queued') return sendJson(res, 409, { error: 'Missão ainda não começou.' });
        return sendText(res, 200, await diffText(record.workdir, record.baseSha, record.patch));
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'approve') {
        let body = {};
        try { body = await readBody(req); } catch { /* corpo é opcional */ }
        try {
          const publish = await approveAndPublish(store, config, parts[1], {
            deployTarget: typeof body.deploy_target === 'string' ? body.deploy_target : 'vercel',
          });
          return sendJson(res, 200, { publish });
        } catch (err) {
          return sendJson(res, err.status || 502, { error: err.message });
        }
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'cancel') {
        try { const m = await store.cancel(parts[1]); return sendJson(res, 200, { id: m.id, status: m.status }); }
        catch (err) { return sendJson(res, err.status || 500, { error: err.message }); }
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'archive') {
        try { const m = await store.archive(parts[1]); return sendJson(res, 200, { id: m.id, archivedAt: m.archivedAt }); }
        catch (err) { return sendJson(res, err.status || 500, { error: err.message }); }
      }

      if (req.method === 'DELETE' && parts.length === 2) {
        try { const id = await store.remove(parts[1]); return sendJson(res, 200, { id, deleted: true }); }
        catch (err) { return sendJson(res, err.status || 500, { error: err.message }); }
      }

      if (req.method === 'POST' && parts.length === 3 && parts[2] === 'reject') {
        let body = {};
        try { body = await readBody(req); } catch { /* corpo é opcional */ }
        try {
          const review = await rejectMission(store, parts[1], body.reason || '');
          return sendJson(res, 200, { review });
        } catch (err) {
          return sendJson(res, err.status || 502, { error: err.message });
        }
      }

      if (req.method === 'GET' && parts.length === 3 && parts[2] === 'file') {
        const record = store.get(parts[1]);
        if (!record) return sendJson(res, 404, { error: 'Missão não encontrada.' });
        const filePath = url.searchParams.get('path') || '';
        try {
          const file = resolveWorkPath(record.workdir, filePath);
          const content = await fs.readFile(file, 'utf8');
          return sendText(res, 200, content);
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
    }

    return sendJson(res, 404, { error: 'Rota não encontrada.' });
  } catch (err) {
    return sendJson(res, 500, { error: `Erro interno: ${err.message}` });
  }
});

server.listen(config.port, config.host, () => {
  console.log(`Time agêntico da Clyro no ar — http://${config.host}:${config.port}`);
  console.log(`Provedor de LLM: ${config.llm.provider} (${config.llm.model}) via ${config.llm.baseUrl}`);
  console.log(`Diretório de dados: ${config.dataDir}`);
  console.log(`Persistência de missões no Supabase: ${config.supabase.url && config.supabase.serviceKey ? 'ativa' : 'desligada (só disco temporário)'}`);
console.log(`Autenticação por TEAM_API_KEY: ${config.teamApiKey ? 'ativa' : 'desativada (defina TEAM_API_KEY em produção)'}`);
});
