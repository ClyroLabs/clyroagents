// Executor de conector — Fase C, estrutura atrás de travas (26/12/2026).
//
// Regras (decisão do Bruno): aprovar NÃO envia; envio real só com
// canal provado e caso de negócio escolhido por ele. Este módulo é a
// estrutura completa MENOS o envio: o único modo implementado é
// "dry-run" (simulado) — registra exatamente o que enviaria, com
// sent:false, e a ação continua approved_awaiting_executor (simulação
// não é execução). Pedir modo "real" é rejeitado no servidor até um
// executor de canal provado existir e ser autorizado.
//
// Para uma ação aprovada ser sequer simulada, TODAS as travas precisam
// estar abertas; faltando qualquer uma, ela permanece aguardando e o
// relatório diz o motivo por item:
//   1. flag do executor ligada (padrão DESLIGADA);
//   2. conector da ação existe e está ligado;
//   3. canal do conector marcado como provado (decisão registrada,
//      com quem/quando — marcar provado não liga envio nenhum).
// Ritmo: lote com teto (batchLimit) e trava em falha — após
// maxFailures falhas seguidas o lote para e o resto aguarda.

import { randomUUID } from 'node:crypto';

export const EXECUTOR_MODES = ['dry-run'];
export const DEFAULT_EXECUTOR_CONFIG = {
  enabled: false, // padrão desligado: ligar é decisão explícita
  mode: 'dry-run',
  batchLimit: 10,
  maxFailures: 3,
};

export function ensureExecutorCollections(org) {
  if (!Array.isArray(org.connectors)) org.connectors = [];
  if (!Array.isArray(org.businessActions)) org.businessActions = [];
  if (!Array.isArray(org.executorRuns)) org.executorRuns = [];
  if (!org.connectorChannels || typeof org.connectorChannels !== 'object') org.connectorChannels = {};
  org.executorConfig = { ...DEFAULT_EXECUTOR_CONFIG, ...(org.executorConfig || {}) };
  // Modo real não existe: qualquer valor estranho volta para dry-run.
  if (!EXECUTOR_MODES.includes(org.executorConfig.mode)) org.executorConfig.mode = 'dry-run';
  return org;
}

export function setExecutorConfig(org, input = {}, actor = null, now = new Date()) {
  ensureExecutorCollections(org);
  const config = { ...org.executorConfig };
  if (input.mode !== undefined && input.mode !== 'dry-run') {
    const e = new Error('Modo de executor inválido: só "dry-run" (simulado, sem envio) está implementado. Executor real exige canal provado e decisão do dono.');
    e.status = 400; throw e;
  }
  if (input.enabled !== undefined) config.enabled = input.enabled === true;
  const intIn = (key, min, max) => {
    if (input[key] === undefined) return;
    const v = Math.floor(Number(input[key]));
    if (!Number.isFinite(v) || v < min || v > max) {
      throw new Error(`Campo ${key} deve ser inteiro entre ${min} e ${max}.`);
    }
    config[key] = v;
  };
  intIn('batchLimit', 1, 50);
  intIn('maxFailures', 1, 10);
  config.mode = 'dry-run';
  config.updatedAt = now.toISOString();
  config.updatedBy = actor?.email || actor?.type || null;
  org.executorConfig = config;
  return config;
}

// Marca (ou desmarca) o canal de um conector como provado. É registro
// de decisão humana auditável — não testa nem liga canal nenhum.
export function markChannelProven(org, connectorId, { proven, note = '' } = {}, actor = null, now = new Date()) {
  ensureExecutorCollections(org);
  const connector = org.connectors.find((c) => c.id === connectorId);
  if (!connector) {
    const e = new Error('Conector não encontrado neste workspace.');
    e.status = 404; throw e;
  }
  const record = {
    connectorId: connector.id,
    proven: proven === true,
    mode: 'dry-run',
    note: String(note || '').slice(0, 300),
    markedAt: now.toISOString(),
    markedBy: actor?.email || actor?.type || null,
  };
  org.connectorChannels[connector.id] = record;
  return record;
}

export function executorStatus(org) {
  ensureExecutorCollections(org);
  const awaiting = org.businessActions.filter(
    (a) => a.status === 'approved_awaiting_executor');
  return {
    config: { ...org.executorConfig },
    channels: org.connectors.map((c) => ({
      connectorId: c.id, connectorName: c.name, connectorType: c.type,
      connectorEnabled: c.enabled === true,
      proven: org.connectorChannels[c.id]?.proven === true,
      channel: org.connectorChannels[c.id] || null,
    })),
    awaitingExecutor: awaiting.length,
    awaitingSimulated: awaiting.filter(
      (a) => a.execution?.status === 'simulated').length,
    runs: org.executorRuns.length,
    sent: false,
    note: 'Executor em modo dry-run: simula e registra o que enviaria; nenhum envio real é feito.',
  };
}

function blockedReason(org, action) {
  if (!org.executorConfig.enabled) return 'executor_disabled';
  if (!action.connectorId) return 'connector_missing';
  const connector = org.connectors.find((c) => c.id === action.connectorId);
  if (!connector) return 'connector_missing';
  if (!connector.enabled) return 'connector_disabled';
  if (org.connectorChannels[connector.id]?.proven !== true) return 'channel_not_proven';
  return null;
}

const REASON_LABELS = {
  executor_disabled: 'flag do executor desligada',
  connector_missing: 'ação sem conector válido neste workspace',
  connector_disabled: 'conector desligado',
  channel_not_proven: 'canal do conector não marcado como provado',
  already_simulated: 'já simulada em dry-run (idempotente, sem repetir)',
  batch_limit: 'fora do teto do lote; aguarda próxima rodada',
  failure_trap: 'lote parado pela trava de falhas; aguarda revisão',
};

// O que seria enviado, sem enviar: cópia limitada do payload aprovado.
function wouldSend(org, action) {
  const connector = org.connectors.find((c) => c.id === action.connectorId);
  const payloadText = JSON.stringify(action.payload || {});
  return {
    actionType: action.type,
    connectorType: connector?.type || null,
    connectorName: connector?.name || null,
    summary: action.summary,
    payload: payloadText.length <= 4000
      ? JSON.parse(payloadText)
      : { truncated: true, preview: payloadText.slice(0, 1000) },
  };
}

// Roda uma rodada do executor sobre ações aprovadas aguardando.
// simulate(action, wouldSend) é injetável para teste controlado de
// falha; o padrão só registra a simulação. NUNCA chama rede.
export function runExecutor(org, {
  limit = null, actor = null, now = new Date(), audit = null, simulate = null,
} = {}) {
  ensureExecutorCollections(org);
  const config = org.executorConfig;
  const batchLimit = Math.max(1, Math.min(
    config.batchLimit, Math.floor(Number(limit)) || config.batchLimit));
  const awaiting = org.businessActions.filter(
    (a) => a.status === 'approved_awaiting_executor');
  const report = {
    mode: 'dry-run', sent: false, at: now.toISOString(),
    evaluated: awaiting.length, simulated: [], blocked: [], failed: [],
    stoppedByFailureTrap: false,
  };
  let processed = 0;
  let consecutiveFailures = 0;
  for (const action of awaiting) {
    if (action.execution?.status === 'simulated') {
      report.blocked.push({ actionId: action.id, reason: 'already_simulated', label: REASON_LABELS.already_simulated });
      continue;
    }
    const reason = blockedReason(org, action);
    if (reason) {
      report.blocked.push({ actionId: action.id, reason, label: REASON_LABELS[reason] });
      continue;
    }
    if (report.stoppedByFailureTrap) {
      report.blocked.push({ actionId: action.id, reason: 'failure_trap', label: REASON_LABELS.failure_trap });
      continue;
    }
    if (processed >= batchLimit) {
      report.blocked.push({ actionId: action.id, reason: 'batch_limit', label: REASON_LABELS.batch_limit });
      continue;
    }
    processed += 1;
    const preview = wouldSend(org, action);
    try {
      if (simulate) simulate(action, preview);
      const run = {
        id: randomUUID(), actionId: action.id, connectorId: action.connectorId,
        mode: 'dry-run', status: 'simulated', sent: false,
        wouldSend: preview, at: now.toISOString(),
        actor: actor?.email || actor?.type || null,
      };
      org.executorRuns.unshift(run);
      action.execution = {
        mode: 'dry-run', status: 'simulated', sent: false,
        runId: run.id, at: run.at,
      };
      report.simulated.push({ actionId: action.id, runId: run.id, wouldSend: preview });
      consecutiveFailures = 0;
      if (audit) audit('executor.simulate', action.id,
        `dry-run: enviaria ${preview.actionType} via ${preview.connectorType} (${preview.connectorName}); sent=false, ação continua aguardando executor real.`);
    } catch (err) {
      consecutiveFailures += 1;
      const run = {
        id: randomUUID(), actionId: action.id, connectorId: action.connectorId,
        mode: 'dry-run', status: 'failed', sent: false,
        error: String(err?.message || err).slice(0, 300), at: now.toISOString(),
        actor: actor?.email || actor?.type || null,
      };
      org.executorRuns.unshift(run);
      action.execution = {
        mode: 'dry-run', status: 'failed', sent: false,
        runId: run.id, at: run.at, error: run.error,
      };
      report.failed.push({ actionId: action.id, runId: run.id, error: run.error });
      if (audit) audit('executor.simulate_failed', action.id, run.error);
      if (consecutiveFailures >= config.maxFailures) {
        report.stoppedByFailureTrap = true;
        if (audit) audit('executor.failure_trap', null,
          `Lote parado após ${consecutiveFailures} falha(s) seguida(s); restante aguarda revisão.`);
      }
    }
  }
  org.executorRuns = org.executorRuns.slice(0, 500);
  return report;
}
