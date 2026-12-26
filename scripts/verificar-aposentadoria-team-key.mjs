#!/usr/bin/env node
// Verificação da aposentadoria da TEAM_API_KEY (ver
// docs/RUNBOOK-APOSENTAR-TEAM-KEY.md). SEM segredo embutido: as
// credenciais vêm de variáveis de ambiente do processo que roda o
// script e nunca são impressas.
//
// Uso:
//   STRATA_BASE_URL=https://<servico> \
//   STRATA_SCOPED_KEY=<chave strata_live_... do cofre> \
//   STRATA_OLD_TEAM_KEY=<chave legada antiga, só para o teste de 401> \
//   node scripts/verificar-aposentadoria-team-key.mjs [--notify]
//
// Sem --notify, nenhum envio acontece: só leituras e negativos.
// Com --notify, faz UM POST de notificação de teste (destino fixo no
// servidor) — rodar só com aprovação do Bruno.
//
// Saída: uma linha por checagem (OK/FALHA + status). Código de saída
// 0 = tudo como esperado; 1 = alguma checagem falhou.

const base = (process.env.STRATA_BASE_URL || '').replace(/\/$/, '');
const scopedKey = process.env.STRATA_SCOPED_KEY || '';
const oldTeamKey = process.env.STRATA_OLD_TEAM_KEY || '';
const doNotify = process.argv.includes('--notify');

if (!base) {
  console.error('Defina STRATA_BASE_URL (ex.: https://clyroagents.onrender.com).');
  process.exit(2);
}

let failures = 0;
function report(name, ok, detail) {
  console.log(`${ok ? 'OK   ' : 'FALHA'} ${name} — ${detail}`);
  if (!ok) failures += 1;
}

async function call(method, path, headers = {}, body = undefined) {
  const res = await fetch(`${base}${path}`, {
    method,
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  return res.status;
}

async function main() {
  // 1. Sem credencial: tudo fechado (nunca 200 = modo aberto ligado).
  for (const path of ['/missions', '/api/v1/missions']) {
    const status = await call('GET', path);
    report(`sem credencial GET ${path}`, status === 401, `status ${status} (esperado 401)`);
  }
  const noCredNotify = await call('POST', '/notify/whatsapp', {}, {});
  report('sem credencial POST /notify/whatsapp', noCredNotify === 401,
    `status ${noCredNotify} (esperado 401)`);

  // 2. Chave legada antiga: depois da remoção, 401 em tudo.
  if (oldTeamKey) {
    const status = await call('POST', '/notify/whatsapp',
      { 'X-Team-Key': oldTeamKey }, {});
    report('chave legada antiga POST /notify/whatsapp', status === 401,
      `status ${status} (esperado 401 após remover TEAM_API_KEY)`);
  } else {
    console.log('PULADO chave legada antiga (STRATA_OLD_TEAM_KEY não definida)');
  }

  // 3. Chave escopada nova: lê a própria org; não cria missão sem escopo.
  if (scopedKey) {
    const auth = { Authorization: `Bearer ${scopedKey}` };
    const read = await call('GET', '/api/v1/missions', auth);
    report('chave escopada GET /api/v1/missions', read === 200,
      `status ${read} (esperado 200)`);
    const create = await call('POST', '/api/v1/missions', auth, {});
    report('chave escopada sem missions:create POST /api/v1/missions',
      create === 403, `status ${create} (esperado 403; 400/202 = escopo a mais)`);
    if (doNotify) {
      const notify = await call('POST', '/api/v1/notify/whatsapp', auth, {
        title: 'Teste de aposentadoria da chave legada',
        summary: 'Notificação de verificação — credencial escopada.',
      });
      report('chave escopada POST /api/v1/notify/whatsapp', notify === 200,
        `status ${notify} (esperado 200 com sent=true)`);
    } else {
      console.log('PULADO notificação de teste (use --notify, com aprovação)');
    }
  } else {
    console.log('PULADO chave escopada (STRATA_SCOPED_KEY não definida)');
  }

  console.log(failures === 0 ? '\nTudo como esperado.' : `\n${failures} checagem(ns) falharam.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`Erro de rede/execução: ${err.message}`);
  process.exit(1);
});
