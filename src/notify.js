// Notificação por WhatsApp quando a missão termina (opcional, desligada por
// padrão). Usa a WhatsApp Cloud API oficial da Meta — a mesma do Lyro.
//
// Para ativar, defina no ambiente (Render → Environment):
//   WHATSAPP_TOKEN            token de acesso da Meta (system user, permanente)
//   WHATSAPP_PHONE_NUMBER_ID  ID do número remetente na WABA
//   NOTIFY_WHATSAPP_TO        número que recebe o aviso, só dígitos com DDI
//                             (ex.: 5583996310882)
// Opcionais:
//   NOTIFY_WHATSAPP_TEMPLATE  nome de um template aprovado na Meta; sem ele,
//                             a mensagem é texto livre e só entrega dentro da
//                             janela de 24h após a última mensagem do
//                             destinatário para o número.
//   NOTIFY_WHATSAPP_TEMPLATE_LANG  idioma do template (padrão: pt_BR)
//
// O template, se usado, deve ter 2 parâmetros de corpo: {{1}} = resultado
// (ex.: "concluída" / "falhou") e {{2}} = resumo da missão.
//
// A notificação nunca quebra a missão: qualquer falha é só registrada no log.

import { logger, errorLog } from './observability.js';

const GRAPH_VERSION = 'v21.0';
const FETCH_TIMEOUT_MS = 30000;

function excerpt(text, max = 120) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function missionOutcome(record) {
  if (record.status === 'completed' || record.status === 'done') return 'concluída';
  if (record.status === 'blocked') return 'bloqueada na verificação';
  return 'falhou';
}

export function missionDoneText(record) {
  const ok = missionOutcome(record) === 'concluída';
  const lines = [
    ok ? '✅ Time agêntico terminou a missão' : '❌ A missão do time agêntico falhou',
    `Missão: ${excerpt(record.mission)}`,
    `Repositório: ${record.repo_url}`,
  ];
  if (!ok && record.error) lines.push(`Erro: ${excerpt(record.error, 200)}`);
  lines.push('Abra o painel para ver o relatório e testar o trabalho.');
  return lines.join('\n');
}

export function buildWhatsAppPayload(notify, record) {
  if (notify.whatsappTemplate) {
    return {
      messaging_product: 'whatsapp',
      to: notify.whatsappTo,
      type: 'template',
      template: {
        name: notify.whatsappTemplate,
        language: { code: notify.whatsappTemplateLang || 'pt_BR' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: missionOutcome(record) },
              { type: 'text', text: excerpt(record.mission) },
            ],
          },
        ],
      },
    };
  }
  return {
    messaging_product: 'whatsapp',
    to: notify.whatsappTo,
    type: 'text',
    text: { body: missionDoneText(record) },
  };
}

export function notifyEnabled(notify) {
  return Boolean(
    notify
    && notify.whatsappToken
    && notify.whatsappPhoneNumberId
    && notify.whatsappTo,
  );
}

// Envia o aviso de missão terminada. Sem configuração, não faz nada.
// Nunca lança: falha de notificação não pode derrubar a fila de missões.
export async function notifyMissionDone(config, record, fetchImpl = fetch) {
  const notify = config?.notify;
  if (!notifyEnabled(notify)) { logger.warn('notify.disabled', { reason: 'faltam variáveis do WhatsApp no ambiente' }); return { sent: false, reason: 'desativado' }; }
  try {
    const url = `https://graph.facebook.com/${GRAPH_VERSION}/${notify.whatsappPhoneNumberId}/messages`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${notify.whatsappToken}`,
      },
      body: JSON.stringify(buildWhatsAppPayload(notify, record)),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300);
      errorLog.record('notify.http_error', { status: res.status, detail: String(text).slice(0, 300) }); logger.error('notify.http_error', { status: res.status });
      return { sent: false, reason: `http-${res.status}` };
    }
    const data = await res.json().catch(() => ({}));
    const wamid = data?.messages?.[0]?.id || '';
    logger.info('notify.sent', { missionId: record.id || null, template: notify.whatsappTemplate || null });
    return { sent: true, wamid };
  } catch (err) {
    errorLog.record('notify.failed', { error: err.message }); logger.error('notify.failed', { error: err.message });
    return { sent: false, reason: 'rede' };
  }
}

// Escalação humana: só o que realmente precisa do responsável chega no
// WhatsApp (acesso, limite, sensível, orçamento, tentativas esgotadas).
export function escalationText(record, escalation) {
  return [
    '⚠️ Strata: uma missão precisa de você',
    `Missão: ${excerpt(record.mission)}`,
    `Motivo: ${excerpt(escalation?.reason || 'revisão humana necessária', 300)}`,
    'Abra o painel em Automação → Fila de atenção para decidir.',
  ].join('\n');
}

export async function notifyEscalation(config, record, escalation, fetchImpl = fetch) {
  const notify = config?.notify;
  if (!notifyEnabled(notify)) return { sent: false, reason: 'desativado' };
  try {
    const payload = notify.whatsappTemplate
      ? buildWhatsAppPayload(notify, { ...record, status: 'blocked' })
      : {
          messaging_product: 'whatsapp', to: notify.whatsappTo, type: 'text',
          text: { body: escalationText(record, escalation) },
        };
    const res = await fetchImpl(
      `https://graph.facebook.com/${GRAPH_VERSION}/${notify.whatsappPhoneNumberId}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${notify.whatsappToken}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    if (!res.ok) return { sent: false, reason: `http-${res.status}` };
    return { sent: true };
  } catch {
    return { sent: false, reason: 'rede' };
  }
}

// Aviso genérico ao dono (ex.: aprovação de disparo do AI Sales).
// Com template aprovado, {{1}}=título e {{2}}=resumo; sem template, texto livre.
export async function notifyOwnerWhatsApp(config, { title, summary, text } = {}, fetchImpl = fetch) {
  const notify = config?.notify;
  if (!notifyEnabled(notify)) return { sent: false, reason: 'desativado' };
  try {
    const payload = notify.whatsappTemplate
      ? {
          messaging_product: 'whatsapp', to: notify.whatsappTo, type: 'template',
          template: {
            name: notify.whatsappTemplate,
            language: { code: notify.whatsappTemplateLang || 'pt_BR' },
            components: [{ type: 'body', parameters: [
              { type: 'text', text: excerpt(title || 'aviso', 120) },
              { type: 'text', text: excerpt(summary || text || '', 120) },
            ] }],
          },
        }
      : {
          messaging_product: 'whatsapp', to: notify.whatsappTo, type: 'text',
          text: { body: String(text || `${title || ''}\n${summary || ''}`).slice(0, 4000) },
        };
    const res = await fetchImpl(
      `https://graph.facebook.com/${GRAPH_VERSION}/${notify.whatsappPhoneNumberId}/messages`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${notify.whatsappToken}` },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { sent: false, reason: `http-${res.status}` };
    return { sent: true, wamid: data?.messages?.[0]?.id || '' };
  } catch {
    return { sent: false, reason: 'rede' };
  }
}
