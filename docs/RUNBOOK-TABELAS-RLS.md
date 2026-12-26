# Runbook — tabelas próprias com RLS (Fase B)

Data: 26/12/2026. SQL: `painel-time-agentico/supabase-estrutura-v6-strata-state.sql`
(revisado nesta data — ver §6). Mapeamento testável: `src/state-tables.js`.

## 0. Bloqueio exato atual (ler primeiro)

**Não há caminho provado de aplicação hoje.** Três fatos, verificados no código:

1. **Sem ambiente de teste**: neste ambiente não há Postgres, Docker nem
   Supabase local (`psql`/`postgres`/`docker`/`supabase` ausentes). O DDL e a
   migração nunca rodaram contra um Postgres real — só o mapeamento
   estado ↔ linhas tem round-trip provado em teste
   (`test/fase1-plataforma.test.js`).
2. **Runtime não lê/escreve nas tabelas**: não existe flag
   `STRATA_STATE_BACKEND` nem qualquer leitura das tabelas `strata_*` no
   backend. `src/strata-state.js` continua gravando no espelho
   `__strata_state__` (linha reservada de `panel_missions`). Aplicar o SQL
   sozinho **não muda comportamento nenhum** — só cria tabelas e copia dados.
3. **Mapeamento incompleto para o estado v2.4.0**: `src/state-tables.js`
   cobre 6 coleções (`agentTypes`, `userPermissions`, `apiKeys`, `audit`,
   `apiLogs`, `automationRules`). O estado atual tem também `connectors`,
   `triggers`, `businessActions` e `workspaceSettings`
   (`src/strata-state.js`, `emptyOrg`). O SQL já foi estendido com as 4
   tabelas novas; **a frente de backend precisa estender
   `stateToRows`/`rowsToState`** (e o teste de round-trip) antes de ligar
   qualquer leitura/escrita, senão a automação de negócios some na troca.

Portanto a ordem obrigatória é: **provar em teste → estender mapeamento →
implementar flag → virar a chave**. Pular para produção é proibido por este
runbook.

## 1. Pré-checagens

- [ ] Autorização do Bruno para mexer no Supabase (teste e, depois, produção).
- [ ] Backup do espelho: no SQL Editor do projeto de produção, exportar a
      linha `__strata_state__` de `panel_missions` (o `record` inteiro) e
      guardar fora do Supabase. É o rollback de dados.
- [ ] Confirmar a versão do backend em produção e que o estado gravado já
      inclui as coleções novas (se produção ainda é v2.3.0, `connectors`
      etc. podem não existir no espelho — a migração trata ausência como
      vazio, sem erro).
- [ ] Janela sem escrita concorrente para a conferência final (a migração é
      um retrato; escrita nova no espelho depois da cópia não aparece nas
      tabelas até reexecutar).
- [ ] Quem executa tem acesso ao SQL Editor com papel que cria tabela/RLS
      (postgres/service role do dashboard) — nunca expor `service_role` fora
      do servidor.

## 2. Aplicação em branch/projeto de teste

1. Criar projeto Supabase de teste **ou** branch do projeto do painel
   (o que a conta permitir). Não usar produção para a primeira prova.
2. No projeto de teste, recriar o mínimo: tabela `panel_missions` com a
   mesma forma da produção e **uma cópia** da linha `__strata_state__`
   (dados reais só se o Bruno aprovar; senão, espelho sintético com 2 orgs,
   incluindo a org `legacy`, uma chave revogada, auditoria e as coleções
   novas). Sem `panel_missions`, o SQL cria as tabelas e avisa que não há
   o que migrar — isso prova o DDL, não a migração.
3. Colar o SQL inteiro no SQL Editor e rodar. Esperado: sucesso e NOTICE
   `Migração concluída sem itens pulados.` (ou com N pulados — investigar
   cada um; item pulado é registro malformado no espelho, não erro do SQL).
4. Rodar o SQL **de novo** (idempotência): mesmo resultado, contagens
   inalteradas, nenhum erro de duplicidade.
5. Conferências (§3). Só com tudo batendo, repetir em produção — ainda sem
   virar a chave de leitura/escrita.

## 3. Conferência espelho × tabelas

As consultas prontas estão no fim do arquivo SQL (contagens por org nas 10
tabelas, contagens no espelho e checagem de RLS). Critérios de aceite:

- [ ] Para cada org, contagem de cada coleção na tabela = contagem no
      espelho (descontados apenas itens pulados e identificados).
- [ ] `strata_automation_rules` e `strata_workspace_settings`: uma linha por
      org que tem o objeto no espelho; nenhuma linha com `rules`/`settings`
      igual a `'null'::jsonb`.
- [ ] Chaves: toda chave ativa do espelho existe em `strata_api_keys` com o
      mesmo `key_hash`; revogadas com `revoked_at` preenchido.
- [ ] RLS: `relrowsecurity = true` e **0 policies** nas 10 tabelas
      `strata_*`; `anon`/`authenticated` sem nenhum privilégio (testar com a
      chave anon do projeto de teste via REST: esperado 401/403 ou lista
      vazia — nunca linhas).
- [ ] Amostragem de conteúdo: 2–3 registros por tabela conferidos campo a
      campo contra o espelho (`record` idêntico).

## 4. Flag de leitura/escrita (implementação da frente de backend)

Desenho proposto — **ainda não existe no código**:

| Valor de `STRATA_STATE_BACKEND` | Comportamento |
|---|---|
| ausente / `mirror` (padrão) | Hoje: espelho `__strata_state__` é a fonte. |
| `tables-shadow` | Lê do espelho; a cada gravação, grava também nas tabelas e loga divergência de contagem. Sem efeito no cliente. |
| `tables` | Tabelas são a fonte; espelho continua sendo gravado como backup por um período combinado. |

Regras da virada:

1. Estender `src/state-tables.js` para as 10 coleções + round-trip testado
   (incluindo org `legacy`, coleções vazias e `workspaceSettings` padrão).
2. Subir com `tables-shadow` no ambiente de teste, rodar a suíte e um ciclo
   real (criar agente, chave, conector, ação; aprovar; conferir auditoria).
3. Em produção: `tables-shadow` por um período curto combinado com o Bruno,
   conferindo divergências = 0; depois `tables`.
4. Falha fechado: se as tabelas não responderem em modo `tables`, a operação
   sensível é negada (mesmo princípio atual do espelho) — nunca cair
   silenciosamente para o espelho velho e fingir que gravou.

## 5. Rollback

- **Antes da virada** (só SQL aplicado): nada a desfazer no runtime; as
  tabelas são cópia. Se quiser remover: `drop table` das 10 `strata_*` e da
  função `strata_safe_timestamptz` no SQL Editor (só com autorização).
- **Depois da virada** (`tables`): voltar a flag para `mirror` e reiniciar o
  serviço. Como o espelho continuou sendo gravado no período de transição,
  a volta não perde dados. Se o espelho parou de ser gravado, primeiro
  reexportar das tabelas para o espelho (script da frente de backend,
  usando `rowsToState`) e conferir contagens — só então voltar a flag.
- O espelho `__strata_state__` **nunca é apagado** neste processo; apagar é
  decisão separada, depois de período estável nas tabelas.

## 6. O que foi corrigido no SQL em 26/12/2026

O SQL original era idempotente no caminho feliz, mas tinha lacunas:

1. **Faltavam 4 tabelas** do estado v2.4.0 (`strata_business_connectors`,
   `strata_business_triggers`, `strata_business_actions`,
   `strata_workspace_settings`) e a migração delas.
2. **Um registro malformado derrubava tudo**: item sem `id`, chave sem
   `hash` ou timestamp inválido gerava erro e abortava a migração inteira.
   Agora item malformado é pulado com NOTICE e contagem final, e timestamp
   inválido vira `NULL`/`now()` via `strata_safe_timestamptz`.
3. **`automationRules: null` virava linha** com `rules = 'null'::jsonb`
   (jsonb null não é SQL NULL). Agora só migra se for objeto — idem
   `workspaceSettings`, e permissões só se forem array.
4. **Sem `panel_missions`** (projeto de teste vazio) a migração quebrava;
   agora cria as tabelas e avisa.
5. **Transação explícita** (`begin`/`commit`): aplica inteiro ou nada.
6. **`revoke` também de `public`** (antes só `anon`/`authenticated`).
7. Auditoria/logs em reexecução agora **atualizam** (antes `do nothing`
   mantinha versão velha se o registro mudasse no espelho).
8. Consultas de conferência completas no fim do arquivo (10 tabelas +
   espelho + RLS), prontas para colar.

Limitação que permanece, por desenho: reexecutar **não apaga** das tabelas
registros removidos do espelho. Limpeza de órfãos é passo separado, com
conferência, depois da virada — nunca automática nesta migração.

## 7. Decisões do Bruno

1. Autorizar projeto/branch de teste no Supabase (e se pode usar cópia do
   espelho real nele).
2. Período de `tables-shadow` em produção antes da virada definitiva.
3. Quando (e se) apagar o espelho após estabilidade nas tabelas.
