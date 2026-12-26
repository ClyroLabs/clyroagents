// Flag de backend do estado — só leitura de configuração (26/12/2026).
//
// STRATA_STATE_BACKEND=mirror (padrão) | tables. Nesta rodada a flag é
// apenas LIDA e reportada: o backend efetivo continua sendo o espelho
// JSON (__strata_state__), porque as tabelas próprias com RLS ainda
// não foram provadas em Postgres/Supabase real (ver
// docs/RUNBOOK-TABELAS-RLS.md). Pedir "tables" não vira leitura nem
// escrita — gera aviso explícito para ninguém achar que migrou.
// A virada de verdade é passo posterior, atrás desta mesma flag,
// depois da prova em ambiente de teste.

export const STATE_BACKENDS = ['mirror', 'tables'];

export function resolveStateBackend(env = process.env) {
  const raw = String(env?.STRATA_STATE_BACKEND || 'mirror').trim().toLowerCase();
  const requested = STATE_BACKENDS.includes(raw) ? raw : 'mirror';
  const invalid = raw !== requested;
  return {
    requested,
    effective: 'mirror',
    tablesProven: false,
    warning: invalid
      ? `STRATA_STATE_BACKEND="${raw}" inválido; usando mirror. Valores aceitos: ${STATE_BACKENDS.join(', ')}.`
      : requested === 'tables'
        ? 'STRATA_STATE_BACKEND=tables pedido, mas as tabelas próprias ainda não foram provadas em Postgres real: leitura/escrita continuam no espelho (mirror). Ver docs/RUNBOOK-TABELAS-RLS.md.'
        : null,
  };
}
