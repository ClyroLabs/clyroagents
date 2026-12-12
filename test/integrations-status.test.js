import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildIntegrationsStatus } from '../src/integrations-status.js';

const fullConfig = {
  llm: { provider: 'openai-compatible', baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'gsk_segredo', model: 'openai/gpt-oss-120b' },
  publish: { gitPushToken: 'github_pat_segredo', vercelToken: 'vercel_segredo' },
  notify: { whatsappToken: 'wa_segredo', whatsappPhoneNumberId: '123' },
  supabase: { url: 'https://exemplo.supabase.co', serviceKey: 'service_role_segredo' },
};

test('marca conectado só o que o servidor realmente tem', () => {
  const { integrations } = buildIntegrationsStatus(fullConfig);
  assert.equal(integrations.github.connected, true);
  assert.equal(integrations.vercel.connected, true);
  assert.equal(integrations.whatsapp.connected, true);
  assert.equal(integrations.supabase.connected, true);
  assert.equal(integrations.groq.connected, true);
  // Lovable/GitLab/Render não vivem no servidor: nunca via servidor.
  assert.equal(integrations.lovable.connected, false);
  assert.equal(integrations.gitlab.connected, false);
  assert.equal(integrations.render.connected, false);
});

test('sem tokens, nada aparece conectado', () => {
  const { integrations } = buildIntegrationsStatus({
    llm: { provider: 'openai-compatible', baseUrl: 'https://exemplo.com/v1', apiKey: 'x' },
    publish: {}, notify: {}, supabase: {},
  });
  for (const [id, v] of Object.entries(integrations)) {
    assert.equal(v.connected, false, id);
  }
});

test('nenhum segredo vaza no payload', () => {
  const payload = JSON.stringify(buildIntegrationsStatus(fullConfig));
  for (const secret of ['gsk_segredo', 'github_pat_segredo', 'vercel_segredo', 'wa_segredo', 'service_role_segredo']) {
    assert.ok(!payload.includes(secret), secret);
  }
});

test('motor padrão mapeia para a marca certa', () => {
  const anthropic = buildIntegrationsStatus({ llm: { provider: 'anthropic', baseUrl: 'https://api.anthropic.com' } });
  assert.equal(anthropic.integrations.claude.connected, true);
  const gemini = buildIntegrationsStatus({
    llm: { provider: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  });
  assert.equal(gemini.integrations.gemini.connected, true);
});

test('whatsapp exige token E número; supabase exige url E chave', () => {
  const { integrations } = buildIntegrationsStatus({
    notify: { whatsappToken: 'x' },
    supabase: { url: 'https://exemplo.supabase.co' },
  });
  assert.equal(integrations.whatsapp.connected, false);
  assert.equal(integrations.supabase.connected, false);
});
