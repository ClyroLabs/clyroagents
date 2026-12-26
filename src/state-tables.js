// Mapeamento estado do Strata ↔ tabelas próprias (fase 1, item 2).
//
// Hoje o estado (tipos de agente, permissões, chaves de API, auditoria,
// logs, regras de automação, conectores, gatilhos, ações de negócio,
// configurações do workspace e — desde a v2.5.0 — eventos de gatilho,
// execuções do executor, canais provados, config do executor,
// configurações de ferramentas e concorrência de missões) vive num
// espelho JSON
// numa linha reservada
// de panel_missions (__strata_state__). A migração para tabelas próprias
// com RLS (painel-time-agentico/supabase-estrutura-v6-strata-state.sql)
// foi aplicada em produção como cópia em 26/12/2026, com zero
// divergências na conferência e o espelho intacto.
//
// Este módulo é a ponte testável dessa migração: converte o estado
// atual em linhas das tabelas e reconstrói o estado a partir das
// linhas, sem perda (round-trip). strata-state.js usa exatamente este
// mapeamento nos modos tables-shadow e tables — o formato em memória
// não muda. Também valida as linhas antes de gravar e compara o
// esperado com o que está nas tabelas (contagens + conteúdo), para a
// divergência do shadow ser fato medido, não impressão.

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
  'strata_trigger_events',
  'strata_executor_runs',
  'strata_connector_channels',
  'strata_executor_config',
  'strata_tool_settings',
  'strata_mission_concurrency',
];

// Chave primária e colunas de cada tabela (mesma forma do SQL v6).
// A sincronização projeta só estas colunas: o PostgREST exige o mesmo
// conjunto de chaves em todos os objetos de um upsert em lote.
export const TABLE_PRIMARY_KEYS = {
  strata_agent_types: ['organization_id', 'id'],
  strata_user_permissions: ['organization_id', 'user_id'],
  strata_api_keys: ['organization_id', 'id'],
  strata_audit_log: ['organization_id', 'id'],
  strata_api_logs: ['organization_id', 'id'],
  strata_automation_rules: ['organization_id'],
  strata_business_connectors: ['organization_id', 'id'],
  strata_business_triggers: ['organization_id', 'id'],
  strata_business_actions: ['organization_id', 'id'],
  strata_workspace_settings: ['organization_id'],
  strata_trigger_events: ['organization_id', 'id'],
  strata_executor_runs: ['organization_id', 'id'],
  strata_connector_channels: ['organization_id', 'connector_id'],
  strata_executor_config: ['organization_id'],
  strata_tool_settings: ['organization_id', 'tool_id'],
  strata_mission_concurrency: ['organization_id'],
};

export const TABLE_COLUMNS = {
  strata_agent_types: ['organization_id', 'id', 'record', 'updated_at'],
  strata_user_permissions: ['organization_id', 'user_id', 'permissions'],
  strata_api_keys: ['organization_id', 'id', 'prefix', 'key_hash', 'scopes', 'revoked_at', 'record'],
  strata_audit_log: ['organization_id', 'id', 'action', 'target', 'created_at', 'record'],
  strata_api_logs: ['organization_id', 'id', 'api_key_id', 'created_at', 'record'],
  strata_automation_rules: ['organization_id', 'rules', 'updated_at'],
  strata_business_connectors: ['organization_id', 'id', 'type', 'enabled', 'record', 'updated_at'],
  strata_business_triggers: ['organization_id', 'id', 'type', 'connector_id', 'enabled', 'record', 'updated_at'],
  strata_business_actions: ['organization_id', 'id', 'type', 'status', 'connector_id', 'proposed_at', 'record'],
  strata_workspace_settings: ['organization_id', 'settings', 'updated_at'],
  strata_trigger_events: ['organization_id', 'id', 'trigger_id', 'event_key', 'source', 'action_id', 'at', 'record'],
  strata_executor_runs: ['organization_id', 'id', 'action_id', 'connector_id', 'mode', 'status', 'sent', 'at', 'record'],
  strata_connector_channels: ['organization_id', 'connector_id', 'proven', 'marked_at', 'record'],
  strata_executor_config: ['organization_id', 'config', 'updated_at'],
  strata_tool_settings: ['organization_id', 'tool_id', 'settings'],
  strata_mission_concurrency: ['organization_id', 'config', 'updated_at'],
};

// Tabelas singleton por org cujo updated_at é NOT NULL com default no
// banco: a sincronização preenche o instante da gravação.
const SINGLETON_TABLES = [
  'strata_automation_rules', 'strata_workspace_settings',
  'strata_executor_config', 'strata_mission_concurrency',
];

const TIMESTAMP_COLUMNS = new Set([
  'updated_at', 'revoked_at', 'created_at', 'proposed_at', 'at', 'marked_at',
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidTimestamp(value) {
  return typeof value === 'string' && value.trim() !== ''
    && Number.isFinite(Date.parse(value));
}

// Identidade estável de uma linha (PK), para diff/upsert/delete.
export function rowIdentity(table, row) {
  return JSON.stringify((TABLE_PRIMARY_KEYS[table] || [])
    .map((column) => row?.[column] ?? null));
}

// Projeta as linhas nas colunas da tabela (null onde falta) e preenche
// updated_at dos singletons. Não altera a entrada.
export function normalizeRows(rows, { now = new Date().toISOString() } = {}) {
  const out = {};
  for (const table of STATE_TABLES) {
    out[table] = (rows?.[table] || []).map((row) => {
      const projected = {};
      for (const column of TABLE_COLUMNS[table]) {
        projected[column] = row?.[column] === undefined ? null : row[column];
      }
      if (SINGLETON_TABLES.includes(table) && !projected.updated_at) {
        projected.updated_at = now;
      }
      return projected;
    });
  }
  return out;
}

// Valida as linhas antes de qualquer gravação: registro malformado
// nunca vira escrita parcial silenciosa. No shadow, o erro é logado e
// alertado; no modo tables, fecha a operação. As mensagens citam
// tabela/campo, nunca o conteúdo do registro.
export function validateStateRows(rows) {
  const problems = [];
  for (const table of STATE_TABLES) {
    const list = rows?.[table];
    if (!Array.isArray(list)) {
      problems.push(`${table}: coleção ausente ou não é lista`);
      continue;
    }
    const seen = new Set();
    list.forEach((row, index) => {
      const where = `${table}[${index}]`;
      if (!isPlainObject(row)) {
        problems.push(`${where}: linha não é objeto`);
        return;
      }
      for (const column of TABLE_PRIMARY_KEYS[table]) {
        if (typeof row[column] !== 'string' || row[column].trim() === '') {
          problems.push(`${where}: chave ${column} vazia ou inválida`);
        }
      }
      const identity = rowIdentity(table, row);
      if (seen.has(identity)) problems.push(`${where}: identidade duplicada`);
      seen.add(identity);
      if ('record' in row && !isPlainObject(row.record)) {
        problems.push(`${where}: record não é objeto`);
      }
      for (const column of TABLE_COLUMNS[table]) {
        if (TIMESTAMP_COLUMNS.has(column) && row[column] !== null
          && row[column] !== undefined && !isValidTimestamp(row[column])) {
          problems.push(`${where}: ${column} não é timestamp válido`);
        }
      }
      if (table === 'strata_api_keys') {
        if (typeof row.key_hash !== 'string' || row.key_hash.trim() === '') {
          problems.push(`${where}: key_hash vazio ou inválido`);
        }
        if (!Array.isArray(row.scopes)) problems.push(`${where}: scopes não é lista`);
      }
      if (table === 'strata_audit_log') {
        if (typeof row.action !== 'string' || row.action.trim() === '') {
          problems.push(`${where}: action vazia ou inválida`);
        }
        if (!isValidTimestamp(row.created_at)) {
          problems.push(`${where}: created_at obrigatório e válido`);
        }
      }
      if (table === 'strata_api_logs' && !isValidTimestamp(row.created_at)) {
        problems.push(`${where}: created_at obrigatório e válido`);
      }
      if (table === 'strata_user_permissions' && !Array.isArray(row.permissions)) {
        problems.push(`${where}: permissions não é lista`);
      }
      for (const column of ['rules', 'settings', 'config']) {
        if (column in row && !isPlainObject(row[column])) {
          problems.push(`${where}: ${column} não é objeto`);
        }
      }
      for (const column of ['enabled', 'sent', 'proven']) {
        if (column in row && typeof row[column] !== 'boolean') {
          problems.push(`${where}: ${column} não é booleano`);
        }
      }
    });
  }
  if (problems.length) {
    const shown = problems.slice(0, 10).join('; ');
    const rest = problems.length > 10 ? `; e mais ${problems.length - 10}` : '';
    throw new Error(`Estado inválido para as tabelas (${problems.length} problema(s)): ${shown}${rest}.`);
  }
  return true;
}

// Forma canônica para comparar esperado × banco: chaves ordenadas e
// timestamps das colunas extraídas normalizados (o Postgres devolve
// +00:00 onde o estado guarda Z — mesmo instante, não divergência).
function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort()
      .map((key) => [key, canonicalValue(value[key])]));
  }
  return value;
}

function canonicalRow(table, row) {
  const out = {};
  for (const column of TABLE_COLUMNS[table]) {
    let value = row?.[column] === undefined ? null : row[column];
    if (TIMESTAMP_COLUMNS.has(column) && isValidTimestamp(value)) {
      value = new Date(value).toISOString();
    }
    out[column] = canonicalValue(value);
  }
  return JSON.stringify(out);
}

export function countRows(rows) {
  return Object.fromEntries(STATE_TABLES
    .map((table) => [table, (rows?.[table] || []).length]));
}

// Compara o esperado (estado) com o atual (tabelas): contagens por
// tabela e, dentro delas, faltantes/extras/alteradas por identidade.
// Divergência vazia = tabelas fiéis ao estado neste instante.
export function compareRows(expected, actual) {
  const divergences = [];
  for (const table of STATE_TABLES) {
    const expectedRows = expected?.[table] || [];
    const actualRows = actual?.[table] || [];
    const actualById = new Map(actualRows.map((row) => [rowIdentity(table, row), row]));
    const expectedIds = new Set();
    let missing = 0;
    let changed = 0;
    for (const row of expectedRows) {
      const identity = rowIdentity(table, row);
      expectedIds.add(identity);
      const found = actualById.get(identity);
      if (!found) missing += 1;
      else if (canonicalRow(table, found) !== canonicalRow(table, row)) changed += 1;
    }
    const extra = actualRows
      .filter((row) => !expectedIds.has(rowIdentity(table, row))).length;
    if (missing || extra || changed || expectedRows.length !== actualRows.length) {
      divergences.push({
        table,
        expected: expectedRows.length,
        actual: actualRows.length,
        missing, extra, changed,
      });
    }
  }
  return divergences;
}

// Estado {orgs:{[orgId]:{agentTypes,userPermissions,apiKeys,audit,
// apiLogs,automationRules,connectors,triggers,businessActions,
// workspaceSettings,triggerEvents,executorRuns,connectorChannels,
// executorConfig,toolSettings,missionConcurrency}}} -> {tabela: [linhas]}.
// Cobertura completa do estado v2.5.0: nenhuma coleção fica só no
// espelho (senão a virada para tabelas perderia dados em silêncio).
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
    for (const event of org.triggerEvents || []) {
      rows.strata_trigger_events.push({
        organization_id: orgId, id: event.id,
        trigger_id: event.triggerId || null,
        event_key: event.eventKey || null,
        source: event.source || null,
        action_id: event.actionId || null,
        at: event.at || null, record: event,
      });
    }
    for (const run of org.executorRuns || []) {
      rows.strata_executor_runs.push({
        organization_id: orgId, id: run.id,
        action_id: run.actionId || null,
        connector_id: run.connectorId || null,
        mode: run.mode || null, status: run.status || null,
        sent: run.sent === true, at: run.at || null, record: run,
      });
    }
    for (const [connectorId, channel] of Object.entries(org.connectorChannels || {})) {
      if (!channel || typeof channel !== 'object') continue;
      rows.strata_connector_channels.push({
        organization_id: orgId, connector_id: connectorId,
        proven: channel.proven === true, record: channel,
        marked_at: channel.markedAt || null,
      });
    }
    if (org.executorConfig && typeof org.executorConfig === 'object') {
      rows.strata_executor_config.push({
        organization_id: orgId, config: org.executorConfig,
      });
    }
    for (const [toolId, settings] of Object.entries(org.toolSettings || {})) {
      if (!settings || typeof settings !== 'object') continue;
      rows.strata_tool_settings.push({
        organization_id: orgId, tool_id: toolId, settings,
      });
    }
    if (org.missionConcurrency && typeof org.missionConcurrency === 'object') {
      rows.strata_mission_concurrency.push({
        organization_id: orgId, config: org.missionConcurrency,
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
        triggerEvents: [], executorRuns: [], connectorChannels: {},
        executorConfig: null, toolSettings: {}, missionConcurrency: null,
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
  for (const row of rows.strata_trigger_events || []) org(row.organization_id).triggerEvents.push(row.record);
  for (const row of rows.strata_executor_runs || []) org(row.organization_id).executorRuns.push(row.record);
  for (const row of rows.strata_connector_channels || []) {
    org(row.organization_id).connectorChannels[row.connector_id] = row.record;
  }
  for (const row of rows.strata_executor_config || []) {
    org(row.organization_id).executorConfig = row.config;
  }
  for (const row of rows.strata_tool_settings || []) {
    org(row.organization_id).toolSettings[row.tool_id] = row.settings;
  }
  for (const row of rows.strata_mission_concurrency || []) {
    org(row.organization_id).missionConcurrency = row.config;
  }
  const byProposedRecent = (a, b) =>
    String(b.proposedAt || '').localeCompare(String(a.proposedAt || ''));
  // O banco não guarda a ordem das listas: reconstrução determinística
  // (seed do time na ordem conhecida; demais coleções por criação/id).
  const SEED_ORDER = ['arquiteto', 'dados', 'plataforma', 'frontend',
    'revisor-qa', 'generalista', 'documentacao'];
  const byCreated = (a, b) =>
    String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
    || String(a.id || '').localeCompare(String(b.id || ''));
  const byAgentType = (a, b) => {
    const ia = SEED_ORDER.indexOf(a.id);
    const ib = SEED_ORDER.indexOf(b.id);
    if (ia !== -1 || ib !== -1) {
      return (ia === -1 ? SEED_ORDER.length : ia)
        - (ib === -1 ? SEED_ORDER.length : ib) || byCreated(a, b);
    }
    return byCreated(a, b);
  };
  for (const o of Object.values(data.orgs)) {
    o.agentTypes.sort(byAgentType);
    o.apiKeys.sort(byCreated);
    o.connectors.sort(byCreated);
    o.triggers.sort(byCreated);
    o.audit.sort(byRecent);
    o.apiLogs.sort(byRecent);
    // Ações de negócio: mais recente primeiro, como o estado mantém.
    o.businessActions.sort(byProposedRecent);
    // Eventos/execuções: mais recente primeiro, como o estado mantém.
    o.triggerEvents.sort(byRecent);
    o.executorRuns.sort(byRecent);
  }
  return data;
}
