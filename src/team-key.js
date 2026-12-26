// Escopo mínimo da TEAM_API_KEY legada (Zero Trust, fase 1 — 26/12/2026).
//
// Antes: a chave legada entrava como role=master com TODAS as permissões
// (criar/aprovar/publicar missão, gerenciar agentes, permissões e chaves
// de API, apagar missão) sem login. Agora ela é um ator de serviço com
// escopo fechado, só para as integrações vivas conhecidas:
//
//   - POST /notify/whatsapp  (conector custom.clyroagents, header
//     X-Team-Key — aviso ao dono; destino fixo no servidor)
//   - leitura de missões/agentes/fila de atenção (monitoramento e
//     redisparo assistido leem o estado; não escrevem)
//
// Qualquer escrita de missão, aprovação/publicação, gestão de agentes,
// permissões, chaves de API, copiloto, arquivar/apagar e auditoria exige
// login do painel (Master) ou chave de integração strata_live_… com
// escopo próprio. Para aposentar a chave de vez: trocar o conector
// clyroagents para uma chave strata_live_…/endpoint próprio e remover
// TEAM_API_KEY do Render (ver docs/FASE1-PLATAFORMA.md).

export const TEAM_KEY_PERMISSIONS = ['missions:read', 'messages:send'];

export function teamKeyActor() {
  return {
    type: 'team-key', orgId: 'legacy', role: 'service',
    userId: null, email: null, permissions: [...TEAM_KEY_PERMISSIONS],
  };
}

// Permissão efetiva por tipo de ator. Nenhum ator tem passe livre:
// team-key e painel valem pelas permissões concedidas; chave de
// integração, pelos escopos dela.
export function actorHasPermission(actor, perm) {
  if (!actor || !perm) return false;
  if (actor.type === 'api-key') return (actor.scopes || []).includes(perm);
  return (actor.permissions || []).includes(perm);
}

// Modo aberto de desenvolvimento (sem TEAM_API_KEY e sem login) só com
// opt-in explícito ALLOW_OPEN_DEV=true. Sem isso, sem credencial = 401,
// mesmo em desenvolvimento — serviço aberto nunca é o padrão.
export function openDevAllowed(env = process.env) {
  return String(env.ALLOW_OPEN_DEV || '').toLowerCase() === 'true';
}

export function openDevActor() {
  return {
    type: 'team-key', orgId: 'legacy', role: 'master',
    userId: null, email: null,
    permissions: [
      'missions:create', 'missions:read', 'missions:approve', 'missions:reject',
      'agents:manage', 'permissions:manage', 'api_keys:manage',
      'repo:read', 'repo:write', 'supabase:read', 'supabase:write', 'deploy', 'messages:send',
      'business:manage', 'business:approve',
    ],
    openDev: true,
  };
}
