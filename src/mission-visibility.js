// Visibilidade de missões por workspace (isolamento multi-tenant).
// Missão com orgId: só a própria org. Missão legada (sem orgId, de
// antes do multi-tenant): só a chave legada (team-key) e o Master da
// organização legada/Clyro — identificada por LEGACY_ORG_ID ou pelo
// e-mail do dono legado (LEGACY_OWNER_EMAILS). Master de tenant novo
// NUNCA vê missão legada (falha fechado).
//
// Fase 1 (Zero Trust): a chave legada NÃO vê missão de tenant nenhum —
// só missões legadas/sem org (ou da org 'legacy'). Antes ela via tudo.

export function missionVisible(actor, record, legacy = {}) {
  if (!record || !actor) return false;
  if (actor.type === 'team-key') {
    if (actor.openDev) return true;
    return !record.orgId || record.orgId === 'legacy';
  }
  if (record.orgId) return record.orgId === actor.orgId;
  if (actor.type !== 'panel' || actor.role !== 'master') return false;
  if (legacy.orgId && actor.orgId === legacy.orgId) return true;
  const owners = (legacy.ownerEmails || []).map((e) => String(e).trim().toLowerCase());
  return Boolean(actor.email) && owners.includes(String(actor.email).trim().toLowerCase());
}
