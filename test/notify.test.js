import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWhatsAppPayload, missionDoneText, notifyEnabled, notifyMissionDone } from '../src/notify.js';

const record = {
  id: 'missao-1',
  mission: 'Crie um arquivo TESTE.md na raiz do repositório.',
  repo_url: 'https://github.com/ClyroLabs/clyroagents',
  status: 'completed',
  error: null,
};

const notify = {
  whatsappToken: 'token-de-teste',
  whatsappPhoneNumberId: '123456',
  whatsappTo: '5583996310882',
  whatsappTemplate: '',
  whatsappTemplateLang: 'pt_BR',
};

test('sem configuração completa a notificação fica desligada', async () => {
  assert.equal(notifyEnabled(null), false);
  assert.equal(notifyEnabled({}), false);
  assert.equal(notifyEnabled({ whatsappToken: 'x' }), false);
  assert.equal(notifyEnabled(notify), true);
  let called = false;
  const res = await notifyMissionDone({ notify: {} }, record, async () => { called = true; });
  assert.equal(called, false);
  assert.deepEqual(res, { sent: false, reason: 'desativado' });
});

test('texto de missão concluída e de missão falha', () => {
  const ok = missionDoneText(record);
  assert.match(ok, /terminou a missão/);
  assert.match(ok, /clyroagents/);
  const bad = missionDoneText({ ...record, status: 'failed', error: 'LLM respondeu HTTP 404' });
  assert.match(bad, /falhou/);
  assert.match(bad, /404/);
});

test('payload de texto livre (sem template)', () => {
  const payload = buildWhatsAppPayload(notify, record);
  assert.equal(payload.messaging_product, 'whatsapp');
  assert.equal(payload.to, '5583996310882');
  assert.equal(payload.type, 'text');
  assert.match(payload.text.body, /terminou a missão/);
});

test('payload de template com 2 parâmetros', () => {
  const payload = buildWhatsAppPayload({ ...notify, whatsappTemplate: 'missao_terminada' }, record);
  assert.equal(payload.type, 'template');
  assert.equal(payload.template.name, 'missao_terminada');
  assert.equal(payload.template.language.code, 'pt_BR');
  const params = payload.template.components[0].parameters;
  assert.equal(params.length, 2);
  assert.equal(params[0].text, 'concluída');
  assert.match(params[1].text, /TESTE\.md/);
});

test('envio usa a Graph API com o token e nunca vaza em erro', async () => {
  let seen = null;
  const res = await notifyMissionDone({ notify }, record, async (url, options) => {
    seen = { url, options };
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.TESTE' }] }), text: async () => '{}' };
  });
  assert.equal(res.sent, true);
  assert.match(seen.url, /graph\.facebook\.com\/v21\.0\/123456\/messages/);
  assert.equal(seen.options.headers.Authorization, 'Bearer token-de-teste');
});

test('falha da API ou de rede não lança exceção', async () => {
  const httpFail = await notifyMissionDone({ notify }, record, async () => ({
    ok: false, status: 401, text: async () => 'token inválido',
  }));
  assert.deepEqual(httpFail, { sent: false, reason: 'http-401' });
  const netFail = await notifyMissionDone({ notify }, record, async () => {
    throw new Error('rede caiu');
  });
  assert.deepEqual(netFail, { sent: false, reason: 'rede' });
});

test('status reais completed/blocked/failed mapeiam certo no template', () => {
  const tpl = { ...notify, whatsappTemplate: 'missao_terminada' };
  const p = (status) => buildWhatsAppPayload(tpl, { ...record, status }).template.components[0].parameters[0].text;
  assert.equal(p('completed'), 'concluída');
  assert.equal(p('blocked'), 'bloqueada na verificação');
  assert.equal(p('failed'), 'falhou');
});
