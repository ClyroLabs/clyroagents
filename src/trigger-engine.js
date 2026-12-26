// Motor de gatilhos (Fase A — 26/12/2026).
//
// Disparar um gatilho (manual, webhook autenticado, schedule vencido ou
// evento interno) cria uma AÇÃO DE NEGÓCIO pendente de aprovação humana
// — nunca envia nada a terceiro e nunca cria missão sozinho (missão
// gasta tokens e mexe em repo; isso continua sendo decisão humana no
// painel). Travas:
//   - gatilho desligado não dispara (resultado fired:false, auditado);
//   - idempotência: mesma chave de evento (eventKey) no mesmo gatilho
//     devolve a ação já criada, sem duplicar;
//   - conector referenciado e apagado = falha fechada, sem ação;
//   - payload com campo de segredo é rejeitado (assertNoSecrets).
//
// Schedule é avaliado por função chamável (evaluateDueTriggers /
// runDueTriggers via rota autenticada), sem loop/timer próprio: quem
// chama decide quando varrer. Formatos de schedule aceitos:
//   "every:60m" | "every:2h"            (intervalo desde o último disparo)
//   "daily:09:00" | "diariamente 09:00" | "todos os dias 09:00"
//   "dias úteis 09:00"                  (seg–sex)
//   "segunda 08:00" … "domingo 08:00"   (dia da semana, pt ou en)
// Schedule fora desses formatos nunca vence sozinho (fail-closed) e
// aparece em evaluateDueTriggers como unparsed, para correção humana.

import { randomUUID } from 'node:crypto';
import { assertNoSecrets, ACTION_TYPES } from './business-automation.js';

export const TRIGGER_SOURCES = ['manual', 'webhook', 'schedule', 'event'];

const ACTION_BY_CONNECTOR = {
  whatsapp: 'message.send', email: 'email.send', crm: 'crm.update',
  spreadsheet: 'sheet.append', erp: 'erp.create',
  calendar: 'calendar.create', webhook: 'webhook.call',
};

export function ensureTriggerCollections(org) {
  if (!Array.isArray(org.triggers)) org.triggers = [];
  if (!Array.isArray(org.connectors)) org.connectors = [];
  if (!Array.isArray(org.businessActions)) org.businessActions = [];
  if (!Array.isArray(org.triggerEvents)) org.triggerEvents = [];
  return org;
}

function cleanEventKey(raw) {
  const key = String(raw ?? '').trim();
  if (!key) return '';
  if (key.length > 200) throw new Error('Campo eventKey longo demais (máx. 200).');
  return key;
}

function cleanPayload(raw) {
  const payload = raw === undefined || raw === null ? {} : raw;
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Campo payload deve ser um objeto.');
  }
  assertNoSecrets(payload, 'payload');
  const text = JSON.stringify(payload);
  if (text.length > 8000) throw new Error('Campo payload grande demais (máx. 8000 caracteres).');
  return JSON.parse(text);
}

// Dispara um gatilho. Retorna { fired, duplicate, reason, action, event }.
// audit(action, target, detail) é opcional (server liga no state.audit).
export function fireTrigger(org, triggerId, {
  eventKey = '', payload = {}, source = null, actor = null,
  now = new Date(), audit = null,
} = {}) {
  ensureTriggerCollections(org);
  const trigger = org.triggers.find((t) => t.id === triggerId);
  if (!trigger) {
    const e = new Error('Gatilho não encontrado neste workspace.');
    e.status = 404; throw e;
  }
  const key = cleanEventKey(eventKey);
  const input = cleanPayload(payload);
  const effectiveSource = TRIGGER_SOURCES.includes(source) ? source : trigger.type;
  const log = (action, detail) => { if (audit) audit(action, trigger.id, detail); };

  if (!trigger.enabled) {
    log('trigger.fire_blocked', `${trigger.type}:${trigger.name} desligado — disparo recusado (fonte=${effectiveSource}).`);
    return { fired: false, duplicate: false, reason: 'trigger_disabled', action: null, trigger };
  }

  let connector = null;
  if (trigger.connectorId) {
    connector = org.connectors.find((c) => c.id === trigger.connectorId) || null;
    if (!connector) {
      log('trigger.fire_blocked', `${trigger.type}:${trigger.name} referencia conector apagado — nenhuma ação criada.`);
      return { fired: false, duplicate: false, reason: 'connector_missing', action: null, trigger };
    }
  }

  if (key) {
    const existing = org.triggerEvents.find(
      (e) => e.triggerId === trigger.id && e.eventKey === key);
    if (existing) {
      const action = org.businessActions.find((a) => a.id === existing.actionId) || null;
      log('trigger.fire_duplicate', `${trigger.type}:${trigger.name} evento ${key} já disparado — ação ${existing.actionId} reaproveitada, sem duplicar.`);
      return { fired: false, duplicate: true, reason: 'duplicate_event', action, event: existing, trigger };
    }
  }

  const actionType = ACTION_TYPES.includes(trigger.actionType)
    ? trigger.actionType
    : (connector ? ACTION_BY_CONNECTOR[connector.type] : 'document.issue');
  const at = (now instanceof Date ? now : new Date(now)).toISOString();
  const action = {
    id: randomUUID(),
    type: actionType,
    summary: `Gatilho "${trigger.name}": ${(trigger.instructions || 'preparar ação para aprovação humana.').slice(0, 220)}`,
    connectorId: connector ? connector.id : null,
    payload: {
      triggerId: trigger.id, triggerType: trigger.type,
      triggerName: trigger.name,
      event: trigger.event || null, schedule: trigger.schedule || null,
      instructions: trigger.instructions || '',
      agentTypeId: trigger.agentTypeId || null,
      input,
    },
    status: 'pending_approval',
    proposedAt: at,
    proposedBy: actor?.email || actor?.type || `gatilho:${trigger.type}`,
    decidedAt: null, decidedBy: null, decisionNote: '',
    origin: { kind: 'trigger', triggerId: trigger.id, source: effectiveSource, eventKey: key || null },
  };
  org.businessActions.unshift(action);
  org.businessActions = org.businessActions.slice(0, 500);

  const event = {
    id: randomUUID(), triggerId: trigger.id,
    eventKey: key || `auto:${action.id}`,
    source: effectiveSource, actionId: action.id, at,
    actor: actor?.email || actor?.type || null,
  };
  org.triggerEvents.unshift(event);
  org.triggerEvents = org.triggerEvents.slice(0, 1000);
  trigger.lastFiredAt = at;
  trigger.updatedAt = at;
  log('trigger.fire', `${trigger.type}:${trigger.name} disparou (fonte=${effectiveSource}) e criou ação pendente ${action.id} (${action.type}); nenhum envio feito.`);
  return { fired: true, duplicate: false, reason: null, action, event, trigger };
}

// Dispara todos os gatilhos de evento ligados que casam com o nome.
// Desligados são reportados como skipped, nunca disparados.
export function dispatchEvent(org, eventName, {
  eventKey = '', payload = {}, actor = null, now = new Date(), audit = null,
} = {}) {
  ensureTriggerCollections(org);
  const name = String(eventName || '').trim();
  if (!name) throw new Error('Campo obrigatório: event.');
  const key = cleanEventKey(eventKey);
  const results = [];
  for (const trigger of org.triggers.filter(
    (t) => t.type === 'event' && t.event === name)) {
    const r = fireTrigger(org, trigger.id, {
      // Chave por gatilho: o mesmo evento externo pode alimentar vários
      // gatilhos, mas nunca duplicar dentro do mesmo gatilho.
      eventKey: key ? `${name}:${key}` : '',
      payload, source: 'event', actor, now, audit,
    });
    results.push({
      triggerId: trigger.id, triggerName: trigger.name,
      fired: r.fired, duplicate: r.duplicate, reason: r.reason,
      actionId: r.action?.id || null,
    });
  }
  return { event: name, matched: results.length, results };
}

// ---------- schedule ----------

const WEEKDAYS = {
  domingo: 0, sunday: 0, segunda: 1, monday: 1, terca: 2, tuesday: 2,
  quarta: 3, wednesday: 3, quinta: 4, thursday: 4, sexta: 5, friday: 5,
  sabado: 6, saturday: 6,
};

const stripAccents = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// Interpreta o schedule; null = formato não reconhecido (não vence).
export function parseSchedule(raw) {
  const text = stripAccents(String(raw || '').trim().toLowerCase());
  if (!text) return null;
  const every = /^every:(\d+)\s*(m|min|h)$/.exec(text);
  if (every) {
    const amount = Number(every[1]);
    if (!amount || amount > 10080) return null;
    return { kind: 'interval', minutes: every[2] === 'h' ? amount * 60 : amount };
  }
  const time = /(\d{1,2}):(\d{2})/.exec(text);
  if (!time) return null;
  const hour = Number(time[1]); const minute = Number(time[2]);
  if (hour > 23 || minute > 59) return null;
  if (/dias uteis|weekday/.test(text)) return { kind: 'weekly', days: [1, 2, 3, 4, 5], hour, minute };
  for (const [name, day] of Object.entries(WEEKDAYS)) {
    if (text.includes(name)) return { kind: 'weekly', days: [day], hour, minute };
  }
  if (/daily|diariamente|todos os dias|todo dia/.test(text)) {
    return { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], hour, minute };
  }
  return null;
}

function slotKey(trigger, date, hour, minute) {
  const pad = (n) => String(n).padStart(2, '0');
  return `schedule:${trigger.id}:${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(hour)}:${pad(minute)}`;
}

// Quais gatilhos schedule ligados estão vencidos em `now` (hora local
// do servidor) e ainda não dispararam neste slot/intervalo.
export function evaluateDueTriggers(org, { now = new Date() } = {}) {
  ensureTriggerCollections(org);
  const at = now instanceof Date ? now : new Date(now);
  const due = [];
  const unparsed = [];
  for (const trigger of org.triggers) {
    if (trigger.type !== 'schedule' || !trigger.enabled) continue;
    const parsed = parseSchedule(trigger.schedule);
    if (!parsed) { unparsed.push({ triggerId: trigger.id, schedule: trigger.schedule }); continue; }
    if (parsed.kind === 'interval') {
      const last = trigger.lastFiredAt ? Date.parse(trigger.lastFiredAt) : NaN;
      const elapsedMin = Number.isFinite(last) ? (at.getTime() - last) / 60000 : Infinity;
      if (elapsedMin >= parsed.minutes) {
        // Slot = janela do intervalo, para idempotência entre varreduras.
        const windowStart = Math.floor(at.getTime() / (parsed.minutes * 60000));
        due.push({ trigger, eventKey: `schedule:${trigger.id}:every${parsed.minutes}m:${windowStart}` });
      }
      continue;
    }
    if (!parsed.days.includes(at.getDay())) continue;
    const slot = new Date(at.getFullYear(), at.getMonth(), at.getDate(), parsed.hour, parsed.minute);
    if (at < slot) continue;
    const eventKey = slotKey(trigger, at, parsed.hour, parsed.minute);
    const already = org.triggerEvents.some(
      (e) => e.triggerId === trigger.id && e.eventKey === eventKey);
    if (!already) due.push({ trigger, eventKey });
  }
  return { due, unparsed, evaluatedAt: at.toISOString() };
}

// Varredura chamável: dispara os vencidos (cria ações pendentes).
// Sem timer e sem envio — quem chama é a rota autenticada ou um job
// futuro decidido pelo dono.
export function runDueTriggers(org, { now = new Date(), actor = null, audit = null } = {}) {
  const { due, unparsed, evaluatedAt } = evaluateDueTriggers(org, { now });
  const results = due.map(({ trigger, eventKey }) => {
    const r = fireTrigger(org, trigger.id, {
      eventKey, source: 'schedule', actor, now, audit,
      payload: { scheduledFor: eventKey },
    });
    return {
      triggerId: trigger.id, triggerName: trigger.name,
      fired: r.fired, duplicate: r.duplicate, reason: r.reason,
      actionId: r.action?.id || null,
    };
  });
  return { evaluatedAt, due: results.length, results, unparsed };
}
