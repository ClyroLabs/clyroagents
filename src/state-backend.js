// Flag de backend do estado do Strata (26/12/2026).
//
// STRATA_STATE_BACKEND:
//   mirror        (padrão) espelho JSON (__strata_state__) é a fonte.
//   tables-shadow lê do espelho; a cada gravação grava também nas
//                 tabelas próprias e registra divergência/falha, sem
//                 mudar o resultado para o cliente.
//   tables        tabelas próprias são a fonte; o espelho continua
//                 sendo gravado como backup de transição. Falha nas
//                 tabelas fecha a operação — nunca cai em silêncio
//                 para o espelho velho.
//
// As tabelas foram aplicadas em produção como cópia em 26/12/2026
// (16 tabelas, zero divergências na conferência, espelho intacto).
// Isso prova a cópia inicial, não o período de shadow: tablesProven
// continua false até o shadow rodar em produção pelo período
// combinado com o Bruno e fechar com divergências = 0. Ver
// docs/RUNBOOK-TABELAS-RLS.md.

export const STATE_BACKENDS = ['mirror', 'tables-shadow', 'tables'];

export function resolveStateBackend(env = process.env) {
  const raw = String(env?.STRATA_STATE_BACKEND || 'mirror').trim().toLowerCase();
  const valid = STATE_BACKENDS.includes(raw);
  const requested = valid ? raw : 'mirror';
  return {
    requested,
    effective: requested,
    tablesApplied: true,
    tablesProven: false,
    warning: !valid
      ? `STRATA_STATE_BACKEND="${raw}" inválido; usando mirror. Valores aceitos: ${STATE_BACKENDS.join(', ')}.`
      : requested === 'tables'
        ? 'STRATA_STATE_BACKEND=tables: tabelas próprias são a fonte e o espelho vira backup. Só ativar após o período de tables-shadow em produção fechar com divergências = 0 (docs/RUNBOOK-TABELAS-RLS.md).'
        : requested === 'tables-shadow'
          ? 'STRATA_STATE_BACKEND=tables-shadow: espelho continua a fonte; tabelas são gravadas e conferidas a cada save, sem efeito no cliente.'
          : null,
  };
}
