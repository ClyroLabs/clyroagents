// Autenticação do usuário do painel no servidor (Zero Trust): o painel
// envia o access_token do Supabase Auth no header X-Panel-Token; aqui o
// token é validado com o provedor (GET /auth/v1/user) e papel/workspace
// são relidos do banco (organization_members) via service_role — nada
// do que o cliente alega (papel, org) é aceito sem conferir.
//
// Sem SUPABASE_URL/SUPABASE_SERVICE_KEY no servidor, a validação falha
// fechada (503): permissão por usuário não pode ser "conferida" no
// navegador. A TEAM_API_KEY legada continua valendo nas rotas antigas
// para compatibilidade (quem a tem, tem poder total — como antes).

import { sha256Hex } from './strata-state.js';

const CACHE_TTL_MS = 60000;
const cache = new Map();

export function _clearPanelAuthCache() {
  cache.clear();
}

// Retorna { userId, email, orgId, role } ou lança Error com .status.
export async function resolvePanelUser(config, token, requestedOrgId, fetchImpl = fetch) {
  const supabase = config.supabase;
  if (!supabase?.url || !supabase?.serviceKey) {
    const e = new Error('Servidor sem SUPABASE_URL/SUPABASE_SERVICE_KEY: não é possível validar o usuário do painel. Operação negada (fail-closed).');
    e.status = 503;
    throw e;
  }
  if (!token) {
    const e = new Error('Faça login no painel para esta operação.');
    e.status = 401;
    throw e;
  }
  const cacheKey = `${sha256Hex(token)}:${requestedOrgId || ''}`;
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  const headers = {
    apikey: supabase.serviceKey,
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  let userRes;
  try {
    userRes = await fetchImpl(`${supabase.url}/auth/v1/user`, { headers });
  } catch (err) {
    const e = new Error(`Não foi possível validar a sessão no Supabase: ${err.message}`);
    e.status = 503;
    throw e;
  }
  if (!userRes.ok) {
    const e = new Error('Sessão do painel inválida ou expirada. Faça login de novo.');
    e.status = 401;
    throw e;
  }
  const user = await userRes.json().catch(() => null);
  if (!user?.id) {
    const e = new Error('Sessão do painel inválida ou expirada. Faça login de novo.');
    e.status = 401;
    throw e;
  }

  // Papel e workspace vêm do banco, nunca do cliente.
  const memberRes = await fetchImpl(
    `${supabase.url}/rest/v1/organization_members?user_id=eq.${encodeURIComponent(user.id)}`
      + '&active=eq.true&select=organization_id,role&order=created_at.asc',
    { headers: { ...headers, Authorization: `Bearer ${supabase.serviceKey}` } },
  ).catch((err) => {
    const e = new Error(`Não foi possível ler o workspace no Supabase: ${err.message}`);
    e.status = 503;
    throw e;
  });
  if (!memberRes.ok) {
    const e = new Error(`Não foi possível ler o workspace no Supabase (HTTP ${memberRes.status}). Operação negada.`);
    e.status = 503;
    throw e;
  }
  const memberships = await memberRes.json().catch(() => []);
  if (!Array.isArray(memberships) || !memberships.length) {
    const e = new Error('Seu acesso ainda não foi aprovado em nenhum workspace (pendente). Peça aprovação ao Master.');
    e.status = 403;
    throw e;
  }
  const chosen = (requestedOrgId
    && memberships.find((m) => m.organization_id === requestedOrgId)) || memberships[0];
  const value = {
    userId: user.id,
    email: user.email || null,
    orgId: chosen.organization_id,
    role: chosen.role === 'master' ? 'master' : 'operador',
  };
  cache.set(cacheKey, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  return value;
}
