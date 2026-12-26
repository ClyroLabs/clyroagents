// Mapeamento estado do Strata ↔ tabelas próprias (fase 1, item 2).
//
// Hoje o estado (tipos de agente, permissões, chaves de API, auditoria,
// logs, regras de automação e — desde a v2.4.0 — conectores, gatilhos,
// ações de negócio e configurações do workspace) vive num espelho JSON
// numa linha reservada
// de panel_missions (__strata_state__). A migração para tabelas próprias
// com RLS está preparada em
// painel-time-agentico/supabase-estrutura-v6-strata-state.sql e NÃO foi
// aplicada em produção (sem prova local em Postgres/Supabase real).
//
// Este módulo é a ponte testável dessa migração: converte o estado
// atual em linhas das tabelas novas e reconstrói o estado a partir das
// linhas, sem perda (round-trip). Quando a migração for aplicada e
// provada, strata-state.js troca o espelho por estas tabelas usando
// exatamente este mapeamento — o formato em memória não muda.

export const STATE_TABLES = [
  'strata_agent_types',
  'strata_user_permissions',
  'strata_api_keys',
  'strata_audit_log',
  'strata_api_logs',
  'strata_automation_rules',
  'strata_business_connectors',
  'strata_business_triggers',
  'strata_business_actions',
  'strata_workspace_settings',
];

// Estado {orgs:{[orgId]:{agentTypes,userPermissions,apiKeys,audit,
// apiLogs,automationRules,connectors,triggers,businessActions,
// workspaceSettings}}} -> {tabela: [linhas]}.
// Coleções novas do backend (triggerEvents, executorRuns,
// connectorChannels, executorConfig, toolSettings, missionConcurrency)
// ainda NÃO têm tabela no SQL v6: ficam só no espelho até ganharem
// tabela própria — o mapeamento não finge o que o SQL não tem.
export function stateToRows(data) {
  const rows = Object.fromEntries(STATE_TABLES.map((t) => [t, []]));
  for (const [orgId, org] of Object.entries(data?.orgs || {})) {
    for (const type of org.agentTypes || []) {
      rows.strata_agent_types.push({
        organization_id: orgId, id: type.id, record: type,
        updated_at: type.updatedAt || null,
      });
    }
    for (const [userId, permissions] of Object.entries(org.userPermissions || {})) {
      rows.strata_user_permissions.push({
        organization_id: orgId, user_id: userId, permissions: [...permissions],
      });
    }
    for (const key of org.apiKeys || []) {
      rows.strata_api_keys.push({
        organization_id: orgId, id: key.id, prefix: key.prefix || null,
        key_hash: key.hash, scopes: [...(key.scopes || [])],
        revoked_at: key.revokedAt || null, record: key,
      });
    }
    for (const entry of org.audit || []) {
      rows.strata_audit_log.push({
        organization_id: orgId, id: entry.id, action: entry.action,
        target: entry.target || null, created_at: entry.at, record: entry,
      });
    }
    for (const entry of org.apiLogs || []) {
      rows.strata_api_logs.push({
        organization_id: orgId, id: entry.id, api_key_id: entry.apiKeyId || null,
        created_at: entry.at, record: entry,
      });
    }
    if (org.automationRules) {
      rows.strata_automation_rules.push({
        organization_id: orgId, rules: org.automationRules,
      });
    }
    for (const connector of org.connectors || []) {
      rows.strata_business_connectors.push({
        organization_id: orgId, id: connector.id,
        type: connector.type || null, enabled: connector.enabled === true,
        record: connector, updated_at: connector.updatedAt || null,
      });
    }
    for (const trigger of org.triggers || []) {
      rows.strata_business_triggers.push({
        organization_id: orgId, id: trigger.id,
        type: trigger.type || null,
        connector_id: trigger.connectorId || null,
        enabled: trigger.enabled === true,
        record: trigger, updated_at: trigger.updatedAt || null,
      });
    }
    for (const action of org.businessActions || []) {
      rows.strata_business_actions.push({
        organization_id: orgId, id: action.id,
        type: action.type || null, status: action.status || null,
        connector_id: action.connectorId || null,
        proposed_at: action.proposedAt || null, record: action,
      });
    }
    if (org.workspaceSettings) {
      rows.strata_workspace_settings.push({
        organization_id: orgId, settings: org.workspaceSettings,
      });
    }
  }
  return rows;
}

// Linhas das tabelas novas -> estado no formato atual. Ordem de
// auditoria/logs: mais recente primeiro (como o estado mantém).
export function rowsToState(rows) {
  const data = { version: 1, orgs: {} };
  const org = (orgId) => {
    if (!data.orgs[orgId]) {
      data.orgs[orgId] = {
        agentTypes: [], userPermissions: {}, apiKeys: [],
        audit: [], apiLogs: [], automationRules: null,
        connectors: [], triggers: [], businessActions: [],
        workspaceSettings: null,
      };
    }
    return data.orgs[orgId];
  };
  for (const row of rows.strata_agent_types || []) org(row.organization_id).agentTypes.push(row.record);
  for (const row of rows.strata_user_permissions || []) {
    org(row.organization_id).userPermissions[row.user_id] = [...row.permissions];
  }
  for (const row of rows.strata_api_keys || []) org(row.organization_id).apiKeys.push(row.record);
  const byRecent = (a, b) => String(b.at || '').localeCompare(String(a.at || ''));
  for (const row of rows.strata_audit_log || []) org(row.organization_id).audit.push(row.record);
  for (const row of rows.strata_api_logs || []) org(row.organization_id).apiLogs.push(row.record);
  for (const row of rows.strata_automation_rules || []) {
    org(row.organization_id).automationRules = row.rules;
  }
  for (const row of rows.strata_business_connectors || []) org(row.organization_id).connectors.push(row.record);
  for (const row of rows.strata_business_triggers || []) org(row.organization_id).triggers.push(row.record);
  for (const row of rows.strata_business_actions || []) org(row.organization_id).businessActions.push(row.record);
  for (const row of rows.strata_workspace_settings || []) {
    org(row.organization_id).workspaceSettings = row.settings;
  }
  const byProposedRecent = (a, b) =>
    String(b.proposedAt || '').localeCompare(String(a.proposedAt || ''));
  for (const o of Object.values(data.orgs)) {
    o.audit.sort(byRecent);
    o.apiLogs.sort(byRecent);
    // Ações de negócio: mais recente primeiro, como o estado mantém.
    o.businessActions.sort(byProposedRecent);
  }
  return data;
}
