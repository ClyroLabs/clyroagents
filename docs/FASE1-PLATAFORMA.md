# Strata — Fase 1 (vendável como time de código), sem gateway

Decisão do Bruno (26/12/2026): já existe gateway, mas ele fica por
último. Esta fase implementa o tangível agora e deixa billing fora.

Baseline antes: testes 121/121. Depois: ver `npm test` (suíte completa,
inclui `test/fase1-plataforma.test.js`). **Nada foi deployado**: deploy
manual no Render só com autorização do Bruno.

## 1. TEAM_API_KEY legada com escopo mínimo — feito e provado

Antes: role `master` + todas as permissões, sem login, e visibilidade
de missões de todos os tenants. Pior: sem `TEAM_API_KEY` e sem login o
serviço abria como master.

Agora (`src/team-key.js`):
- Ator de serviço (`role: service`) com só `missions:read` +
  `messages:send`. Serve às integrações vivas: `POST /notify/whatsapp`
  do conector `custom.clyroagents` (header `X-Team-Key`) e leitura de
  missões/agentes/fila de atenção para monitoramento.
- Criar/aprovar/rejeitar missão, agentes, permissões, chaves de API,
  copiloto, arquivar/apagar, auditoria e status de integrações exigem
  login do painel (Master) ou chave `strata_live_…` com escopo.
- Visibilidade: chave legada só vê missão legada/sem org — nunca de
  tenant.
- Sem credencial = 401. Modo aberto só com `ALLOW_OPEN_DEV=true`
  explícito (desenvolvimento local; nunca em produção).

**O que restou e por quê:** a chave em si continua existindo porque o
conector `custom.clyroagents` (cofre seguro) autentica com ela para
notificar o Bruno no WhatsApp. Aposentadoria completa = trocar esse
conector para uma chave `strata_live_…`/endpoint próprio de notificação
e remover `TEAM_API_KEY` do Render. Atenção no deploy: quem usava a
chave legada para criar/aprovar missão ou operar o painel sem login
passa a receber 403 — esse é o objetivo; o painel com login não muda.

## 2. Estado em tabelas próprias com RLS — preparado, não aplicado

- SQL idempotente e aditivo:
  `painel-time-agentico/supabase-estrutura-v6-strata-state.sql`
  (`strata_agent_types`, `strata_user_permissions`, `strata_api_keys`,
  `strata_audit_log`, `strata_api_logs`, `strata_automation_rules`,
  RLS ligado sem policy de cliente — só `service_role`), incluindo a
  migração dos dados do espelho `__strata_state__` sem apagar o espelho
  (backup/rollback).
- Mapeamento testável estado ↔ linhas em `src/state-tables.js`, com
  round-trip sem perda provado em teste.
- **Não aplicado em produção e runtime não trocado**: não há
  Postgres/Supabase local neste ambiente para provar o DDL e a
  migração. Próximo passo: aplicar em projeto/branch de teste,
  conferir contagens por org, implementar a leitura/escrita nas
  tabelas atrás de flag e só então virar a chave.

## 3. Observabilidade mínima — feito e provado

- Logs estruturados JSON (`src/observability.js`): requisições HTTP
  (método/rota/status/ms, sem corpo nem credencial), subida do
  servidor, falhas de missão/persistência/notificação/automação e
  fallback de LLM. Campos sensíveis redigidos por nome.
- `GET /health` real: `ok`/`degraded` (503 se estado/missões não
  carregaram), uptime, missões por status, erros da última hora,
  persistência e autenticação configuradas (sem segredos).
- `GET /observability` (só Master do painel): saúde + erros/falhas
  recentes consultáveis (anel em memória, 100 entradas).

## 4. Sandbox/isolamento tangível — feito e provado

- Workdir isolado por missão (já existia) + HOME isolado por missão
  fora do repo; ambiente do shell sem nenhuma chave do serviço.
- Symlink para fora do workdir barrado em leitura/escrita/edição/
  listagem (caminho real conferido, não só o lexical).
- Guardrails reforçados com testes: `.ssh`/`.aws`/`.gnupg`, chaves
  `*.pem|*.key|id_rsa…`, `credentials.*`, `.netrc`; comandos
  `printenv`/`env`, `/proc/…`, ecoar `$API_KEY`/`$TOKEN`/…, leitura de
  caminho absoluto fora do repo.
- Limites: teto por comando `EXEC_TIMEOUT_MS` (padrão 120s, encerra e
  avisa) e teto de tempo da missão `MISSION_TIMEOUT_MS` (padrão 4h;
  `0` desliga), checado entre passos de cada agente — trabalho parcial
  fica preservado para revisão.
- **Limite honesto:** ainda não é container/sandbox por cliente; o
  agente roda shell no mesmo serviço, com ambiente limpo e guardrails.
  Isolamento forte continua item de plataforma.

## Variáveis novas (opcionais)

| Variável | Padrão | Uso |
|---|---|---|
| `MISSION_TIMEOUT_MS` | `14400000` (4h) | Teto de tempo por missão; `0` desliga |
| `EXEC_TIMEOUT_MS` | `120000` | Teto por comando de shell/git do agente |
| `ALLOW_OPEN_DEV` | — | `true` abre sem login (só dev local) |

## Pronto para deploy (aguardando autorização)

Backend v2.3.0 com os itens 1, 3 e 4 e o mapeamento do item 2.
Antes do deploy manual no Render, confirmar que nenhum fluxo vivo
depende da chave legada além de notificação/leitura (item 1) — em
especial automações que criem/aprovem missão sem login.
