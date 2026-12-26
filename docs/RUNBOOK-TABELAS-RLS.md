# Runbook — tabelas próprias com RLS (Fase B)

Data: 26/12/2026. SQL: `painel-time-agentico/supabase-estrutura-v6-strata-state.sql`
(revisado nesta data — ver §6). Mapeamento testável: `src/state-tables.js`.

## 0. Estado atual (26/12/2026, após "prossigamos" do Bruno)

**Tabelas aplicadas em produção como cópia; shadow implementado na
v2.6.0 local, ainda sem deploy e sem ativação no Render.**

1. **Prova em Postgres real local** (PostgreSQL 19 embutido, papéis
   `anon`/`authenticated`/`service_role`, espelho sintético com 2 orgs
   incl. `legacy`, chave revogada e itens malformados; script em
   `scripts/prova-tabelas-rls.mjs`): SQL aplicado 2× sem erro,
   contagens exatas nas **16 tabelas**, RLS ligado e 0 policies,
   leitura de cliente negada, espelho intacto e round-trip sem perda.
2. **Prova no Supabase de teste** (projeto existente
   `Clyro Labs Development`, por decisão do Bruno — plano gratuito sem
   vaga para projeto novo): espelho sintético, SQL rodado 2×,
   contagens batendo, RLS fechado; tabelas de teste apagadas depois.
3. **Aplicação em produção como cópia** (`painel-time-agentico`,
   `qayfsgvaqvjecpmbtswi`), com backup prévio da linha
   `__strata_state__` exportado para fora do Supabase: 16 tabelas,
   **zero divergências** espelho × tabelas (41 linhas), RLS ligado,
   0 policies, 0 grants para `anon`/`authenticated`/`PUBLIC`, espelho
   e `panel_missions` intactos. Leitura/escrita continuam no espelho.
4. **Shadow + tables implementados** (v2.6.0, `src/state-backend.js`,
   `src/state-tables.js`, `src/strata-state.js`): ver §4. Suíte com
   testes novos de shadow/divergência/falha/round-trip verdes.
   **Nada deployado e nenhuma variável alterada nesta rodada** — a
   ativação do shadow em produção é reportada antes, com o período
   sugerido no §4, para o Bruno decidir.

Ordem obrigatória: **provar em teste → aplicar em produção (só cópia)
→ deploy com mirror → tables-shadow pelo período combinado → tables**.
Pular o shadow é proibido por este runbook.

## 1. Pré-checagens

- [x] Autorização do Bruno para ir para o Supabase (26/12/2026). Aplicação em produção e virada da flag continuam reportadas antes de executar.
- [x] Backup do espelho: no SQL Editor do projeto de produção, exportar a
      linha `__strata_state__` de `panel_missions` (o `record` inteiro) e
      guardar fora do Supabase. É o rollback de dados.
- [x] Confirmar a versão do backend em produção e que o estado gravado já
      inclui as coleções novas (se produção ainda é v2.3.0, `connectors`
      etc. podem não existir no espelho — a migração trata ausência como
      vazio, sem erro).
- [ ] Janela sem escrita concorrente para a conferência final (a migração é
      um retrato; escrita nova no espelho depois da cópia não aparece nas
      tabelas até reexecutar).
- [x] Quem executa tem acesso ao SQL Editor com papel que cria tabela/RLS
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

As consultas prontas estão no fim do arquivo SQL (contagens por org nas 16
tabelas, contagens no espelho e checagem de RLS). Critérios de aceite:

- [ ] Para cada org, contagem de cada coleção na tabela = contagem no
      espelho (descontados apenas itens pulados e identificados).
- [ ] `strata_automation_rules` e `strata_workspace_settings`: uma linha por
      org que tem o objeto no espelho; nenhuma linha com `rules`/`settings`
      igual a `'null'::jsonb`.
- [ ] Chaves: toda chave ativa do espelho existe em `strata_api_keys` com o
      mesmo `key_hash`; revogadas com `revoked_at` preenchido.
- [ ] RLS: `relrowsecurity = true` e **0 policies** nas 16 tabelas
      `strata_*`; `anon`/`authenticated` sem nenhum privilégio (testar com a
      chave anon do projeto de teste via REST: esperado 401/403 ou lista
      vazia — nunca linhas).
- [ ] Amostragem de conteúdo: 2–3 registros por tabela conferidos campo a
      campo contra o espelho (`record` idêntico).

## 4. Flag de leitura/escrita (implementado na v2.6.0)

| Valor de `STRATA_STATE_BACKEND` | Comportamento |
|---|---|
| ausente / `mirror` (padrão) | Espelho `__strata_state__` é a fonte (arquivo local + espelho). |
| `tables-shadow` | Lê do espelho; a cada gravação grava também nas tabelas e confere contagens + conteúdo. Falha/divergência é logada, contada e alertável, **sem mudar o resultado para o cliente**. |
| `tables` | Tabelas são a fonte; arquivo local e espelho continuam gravados como backup de transição. Falha nas tabelas **fecha a operação** — nunca cai em silêncio para o espelho velho. |

Como a sincronização funciona (`StrataState._syncTables`):

- Retrato consistente do estado → linhas das 16 tabelas
  (`stateToRows` + `normalizeRows`), **validadas antes de escrever**
  (PK, `key_hash`, `action`, timestamps, duplicidades): estado
  inválido não vira escrita parcial silenciosa.
- Lê as identidades atuais, faz upsert em lote por PK, apaga linhas
  que saíram do estado (remoções/truncamentos) e relê tudo para
  comparar esperado × atual (contagens, faltantes, extras, alteradas;
  timestamps normalizados). Leitura paginada.
- Sem transação entre tabelas (REST): falha no meio deixa cópia
  parcial. No shadow, isso é registrado e o próximo save regrava o
  retrato inteiro (cura sozinho); no modo `tables`, a operação é
  negada e o backup não é tocado.
- Observabilidade: `GET /observability` (Master) traz
  `stateBackend.runtime` (modo, origem da carga, execuções/falhas do
  shadow, últimas divergências, contagens, último erro); logs
  `state.shadow_ok` / `state.shadow_divergence` / `state.shadow_failed`
  / `state.tables_save_failed` / `state.tables_backup_failed`; alertas
  registrados `state_tables_shadow_failed`, `state_tables_divergence`,
  `state_tables_failed`, `state_tables_backup_failed` (só registro,
  nenhum envio externo). Contadores são do processo: reinício zera —
  os logs do Render são o histórico do período.
- Modo `tables` sem Supabase configurado, ou com as tabelas
  inacessíveis na carga: o serviço **não sobe** com estado velho
  (`load()` lança, `loaded=false`). É o comportamento desejado:
  corrigir a variável/credencial e reiniciar.

### Ativação do shadow em produção (reportar antes; decisão do Bruno)

1. Deploy da v2.6.0 **sem** a variável (mirror) e conferir
   `/health` + `GET /observability` (`stateBackend.effective=mirror`).
2. No Render, definir `STRATA_STATE_BACKEND=tables-shadow` e
   reiniciar/redeployar. Conferir log de subida
   (`stateBackendEffective=tables-shadow`) e `loadSource=supabase-mirror`.
3. Ciclo controlado: criar/editar agente, criar e revogar chave de
   teste, conector + gatilho + ação (aprovar não envia), conferir
   auditoria e `stateBackend.runtime.lastShadowOk=true`,
   `lastDivergences=[]`, nenhum alerta novo.
4. **Período sugerido: 7 dias corridos**, fechando só com
   divergências = 0, falhas de shadow = 0 e pelo menos ~50 gravações
   de shadow no período (incluindo um reinício/deploy no meio). Se o
   uso for baixo e não chegar a ~50 gravações, estender até 14 dias
   ou até atingir o volume — o que vier depois. Qualquer divergência
   ou falha zera a contagem do período até a causa ser entendida.
5. Rollback do shadow a qualquer momento: remover a variável (ou
   `mirror`) e reiniciar. As tabelas ficam como cópia; nada se perde.

### Virada para `tables` (só após o shadow fechar limpo)

1. Exportar backup fresco da linha `__strata_state__`.
2. Definir `STRATA_STATE_BACKEND=tables` no Render e reiniciar.
   Conferir `loadSource=tables`, ciclo controlado igual ao do shadow
   e `lastBackupOk=true` (espelho recebendo o backup).
3. Manter o backup no espelho por um período combinado (sugestão:
   os mesmos 7 dias) antes de qualquer decisão de aposentar o
   espelho — apagar o espelho é decisão separada (§7).
4. Rollback: voltar para `mirror` e reiniciar **somente** com
   `lastBackupOk=true` recente; se o backup falhou, primeiro
   reconciliar tabelas → espelho e conferir contagens.

## 5. Rollback

- **Antes da virada** (cópia aplicada ou shadow ligado): voltar a
  variável para `mirror`/remover e reiniciar; nada a desfazer no
  runtime, as tabelas são cópia. Se quiser remover: `drop table` das 16 `strata_*` e da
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

1. ~~Autorizar projeto/branch de teste~~ — feito em 26/12/2026
   (teste no `Clyro Labs Development`, produção aplicada como cópia).
2. **Ativar o `tables-shadow` em produção** (deploy da v2.6.0 +
   variável no Render) e o período: sugestão de 7 dias corridos,
   ~50 gravações, divergências/falhas = 0 (estender até 14 dias se o
   volume for baixo) — ver §4.
3. Virada para `tables` após o shadow fechar limpo, e por quanto
   tempo manter o backup no espelho depois dela.
4. Quando (e se) apagar o espelho após estabilidade nas tabelas.
