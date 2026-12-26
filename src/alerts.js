// Alertas de observabilidade (Fase B — 26/12/2026).
//
// Regras sobre fatos que o servidor já conhece (anel de erros de
// src/observability.js, missões, health): erro demais na última hora,
// missão falhada recente e health degraded geram registro de alerta
// consultável pelo Master. NENHUM alerta externo é enviado (sem
// e-mail/WhatsApp/webhook): é só registro/fila em memória do processo,
// com dedupe por chave para a mesma condição não virar spam a cada
// consulta, e ack manual do Master. Envio externo de alerta é decisão
// futura do dono (canal + destino), fora daqui.

import { randomUUID } from 'node:crypto';

export const DEFAULT_ALERT_THRESHOLDS = {
  errorsLastHour: 10, // acima disso (>) gera alerta
  failedMissionWindowHours: 24,
};

// Avalia as regras sobre fatos passados (puro/testável).
// errors: entradas {at, event}; missions: registros {id,status,finishedAt,updatedAt,error};
// health: retorno de healthSummary ({status, errorsLastHour}).
export function evaluateAlerts({
  errors = [], missions = [], health = null,
  now = new Date(), thresholds = DEFAULT_ALERT_THRESHOLDS,
} = {}) {
  const at = now instanceof Date ? now : new Date(now);
  const t = { ...DEFAULT_ALERT_THRESHOLDS, ...(thresholds || {}) };
  const alerts = [];

  const hourAgo = at.getTime() - 60 * 60 * 1000;
  const recentErrors = (Array.isArray(errors) ? errors : [])
    .filter((e) => Date.parse(e?.at || '') >= hourAgo);
  const errorCount = Number.isFinite(health?.errorsLastHour)
    ? Math.max(health.errorsLastHour, recentErrors.length)
    : recentErrors.length;
  if (errorCount > t.errorsLastHour) {
    alerts.push({
      rule: 'errors_last_hour', severity: 'warning',
      // Chave por hora: reavaliar na mesma hora não duplica.
      dedupeKey: `errors_last_hour:${at.toISOString().slice(0, 13)}`,
      message: `${errorCount} erros na última hora (limiar: ${t.errorsLastHour}). Veja GET /observability.`,
      facts: { errorsLastHour: errorCount, threshold: t.errorsLastHour },
    });
  }

  const windowStart = at.getTime() - t.failedMissionWindowHours * 60 * 60 * 1000;
  for (const mission of Array.isArray(missions) ? missions : []) {
    if (!mission || mission.status !== 'failed' || mission.archivedAt) continue;
    const finished = Date.parse(mission.finishedAt || mission.updatedAt || '');
    if (!Number.isFinite(finished) || finished < windowStart) continue;
    alerts.push({
      rule: 'mission_failed', severity: 'warning',
      dedupeKey: `mission_failed:${mission.id}`,
      message: `Missão ${mission.id} falhou${mission.error ? `: ${String(mission.error).slice(0, 200)}` : ''}.`,
      facts: { missionId: mission.id, finishedAt: mission.finishedAt || mission.updatedAt || null },
    });
  }

  if (health && health.status && health.status !== 'ok') {
    alerts.push({
      rule: 'health_degraded', severity: 'critical',
      dedupeKey: `health_degraded:${at.toISOString().slice(0, 13)}`,
      message: `Health do serviço está "${health.status}" (estado carregado=${Boolean(health.stateLoaded)}, missões carregadas=${Boolean(health.missionsLoaded)}).`,
      facts: { status: health.status },
    });
  }

  return alerts.map((a) => ({ ...a, evaluatedAt: at.toISOString() }));
}

// Fila/registro de alertas em memória (anel limitado). Dedupe: mesma
// dedupeKey aberta não entra de novo; depois do ack, uma nova
// ocorrência da mesma chave pode gerar alerta novo.
export class AlertLog {
  constructor(limit = 200) {
    this.limit = Math.max(1, limit);
    this.entries = [];
  }

  record(alerts, now = new Date()) {
    const created = [];
    for (const alert of Array.isArray(alerts) ? alerts : []) {
      const open = this.entries.some(
        (e) => e.dedupeKey === alert.dedupeKey && e.status === 'open');
      if (open) continue;
      const entry = {
        id: randomUUID(), status: 'open',
        createdAt: now.toISOString(), acknowledgedAt: null, acknowledgedBy: null,
        ...alert,
      };
      this.entries.unshift(entry);
      created.push(entry);
    }
    this.entries = this.entries.slice(0, this.limit);
    return created;
  }

  evaluateAndRecord(facts, now = new Date()) {
    return this.record(evaluateAlerts({ ...facts, now }), now);
  }

  list({ status = '' } = {}) {
    return status ? this.entries.filter((e) => e.status === status) : [...this.entries];
  }

  acknowledge(id, actor = null, now = new Date()) {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) {
      const e = new Error('Alerta não encontrado.');
      e.status = 404; throw e;
    }
    if (entry.status === 'open') {
      entry.status = 'acknowledged';
      entry.acknowledgedAt = now.toISOString();
      entry.acknowledgedBy = actor?.email || actor?.type || null;
    }
    return entry;
  }

  summary() {
    return {
      open: this.entries.filter((e) => e.status === 'open').length,
      acknowledged: this.entries.filter((e) => e.status === 'acknowledged').length,
      total: this.entries.length,
    };
  }
}

export const alertLog = new AlertLog(200);
