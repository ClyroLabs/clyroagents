# Strata — backend Fases A–D (v2.5.0 local, sem deploy)

Data: 26/12/2026. Base: v2.4.0 local (142/142) sobre a v2.3.0 ao vivo
no Render. Esta rodada: **171/171 testes verdes** (142 + 29 novos),
smoke HTTP local dentro da suíte (`test/http-platform.test.js`).
Nada foi deployado, nenhum envio real a terceiro foi feito, billing/
gateway não foi tocado (fica por último, como decidido) e o painel
(`painel-time-agentico/`) não foi alterado — as telas dessas rotas são
frente separada.

Princípios mantidos em tudo: aprovar não envia; ferramenta/canal
externo nasce desligado; sem prova, falha fechado com motivo
reportado; configuração nunca guarda segredo.

## 1. Motor de gatilhos — feito e provado

`src/trigger-engine.js` + rotas (permissão `business:manage`):

- `POST /business/triggers/:id/fire` — disparo manual/autenticado do
  gatilho (manual, webhook, schedule ou event; a fonte registrada é o
  tipo do gatilho). Cria **ação de negócio `pending_approval`** com
  tipo derivado do conector (whatsapp→`message.send`, crm→`crm.update`
  etc.), instruções e payload do evento. Não cria missão sozinho
  (missão gasta tokens e mexe em repo: continua decisão humana) e
  nunca envia.
- `POST /business/events` `{event, eventKey, payload}` — dispara os
  gatilhos `event` ligados que casam; desligados são reportados como
  `trigger_disabled`, nunca disparados.
- `POST /business/triggers/evaluate-due` — varredura chamável de
  schedules vencidos. **Sem loop/timer**: quem chama decide quando.
  Formatos aceitos: `every:60m|2h`, `daily:09:00`, `diariamente 09:00`,
  `dias úteis 09:00`, `segunda 08:00`…`domingo 08:00` (hora local do
  servidor). Formato não reconhecido nunca vence e volta em
  `unparsed` para correção humana.
- **Idempotência**: mesma `eventKey` no mesmo gatilho devolve a ação
  já criada (`duplicate: true`), sem duplicar — inclusive slot de
  schedule já disparado. **Travas**: gatilho desligado não dispara;
  conector referenciado e apagado falha fechado
  (`connector_missing`); payload com campo de segredo é rejeitado.
  Tudo auditado (`trigger.fire`, `trigger.fire_blocked`,
  `trigger.fire_duplicate`).

Limite honesto: o disparo "webhook" é **autenticado** (login/permissão
do painel). Endpoint público de webhook com assinatura própria (para
sistema externo disparar sem login) não foi exposto — exige desenho
de segredo por gatilho e decisão do dono.

## 2. Executor de conector (Fase C) — estrutura dry-run feita e provada

`src/connector-executor.js` + rotas:

- `GET /business/executor` (status: flag, canais, aguardando),
  `PUT /business/executor` (`business:manage`: `enabled`,
  `batchLimit` 1–50, `maxFailures` 1–10),
  `POST /business/connectors/:id/channel` (`business:manage`: marca
  canal como provado — registro de decisão com quem/quando, não liga
  canal nenhum),
  `POST /business/executor/run` (`business:approve`),
  `GET /business/executor/runs`.
- Uma ação aprovada só é processada com **todas** as travas abertas:
  flag do executor ligada (**padrão desligada**) + conector existe e
  ligado + canal marcado provado. Faltando qualquer uma, permanece
  `approved_awaiting_executor` e o relatório traz o motivo por item
  (`executor_disabled`, `connector_missing`, `connector_disabled`,
  `channel_not_proven`).
- Único modo implementado: **`dry-run`**. Registra exatamente o que
  enviaria (`wouldSend` com tipo, conector e payload aprovado),
  `sent: false`, status da rodada `simulated` — e a ação **continua**
  aguardando executor real (simulação não é execução). Pedir
  `mode: "real"` é rejeitado (400). Rodada repetida é idempotente
  (`already_simulated`). Ritmo: teto por lote (`batch_limit`) e trava
  em falha (para após `maxFailures` falhas seguidas,
  `failure_trap`), testada com falha simulada injetada.

**Aguardando decisão do Bruno**: primeiro caso de negócio com
executor real (atendimento/comercial/financeiro) e canal provado
(WhatsApp Cloud API, e-mail, CRM). Nenhum caso foi escolhido aqui.

## 3. Memória semântica local — feita e provada

`src/semantic-memory.js` + `POST /memory/search` (`missions:read`,
stateless: o painel continua dono da persistência, como em
`src/memory.js`).

- TF-IDF + cosseno sobre as memórias textuais existentes, no
  processo, sem serviço externo. Termo raro pesa mais que termo
  comum; isolamento por repositório igual ao da seleção atual
  (memória de outro repo nunca entra); memória com segredo é
  excluída da busca.
- Interface pronta para embeddings/pgvector: provedor
  `{kind, external, search(docs, query, options)}`; hoje só
  `tfidf-local`. Pedir `embeddings` lança erro claro (501) em vez de
  fingir busca vetorial. `cosineSimilarity` já aceita vetor denso
  (formato de embedding futuro). O contrato de migração está
  documentado no cabeçalho do módulo.

Limite honesto: TF-IDF é similaridade lexical ponderada, não
semântica de embedding (sinônimo sem termo em comum não casa).

## 4. Alertas de observabilidade — feitos e provados

`src/alerts.js` sobre `src/observability.js`:

- Regras: erros na última hora acima do limiar (padrão >10), missão
  falhada nas últimas 24h (uma por missão), health `degraded`.
- Registro consultável só do Master: `GET /observability` (ganhou
  `alerts` e `stateBackend`), `GET /observability/alerts`,
  `POST /observability/alerts/:id/ack`. Dedupe por chave enquanto o
  alerta está aberto; ack libera nova ocorrência.
- **Nenhum alerta externo é enviado** (sem e-mail/WhatsApp/webhook):
  é só registro/fila em memória do processo (some em reinício, como o
  anel de erros atual). Canal/destino de alerta externo é decisão
  futura do dono.

## 5. Ferramentas além de código (Fase D) — registro feito e provado

`src/tool-registry.js` + `GET /tools`, `PUT /tools/:id`
(`agents:manage`), `POST /tools/:id/run` (`missions:create`,
`agentTypeId` opcional para checar permissão do agente).

- Catálogo configurável por workspace com permissão por agente:
  ferramenta ligada no workspace **e** allowlist de agentes (vazia =
  todos) **e** permissão exigida no agente.
- Locais seguras, implementadas e testadas sem rede:
  `document_summary` (resumo extrativo determinístico, exige
  `repo:read` do agente) e `calculator` (parser aritmético próprio,
  sem `eval`).
- Externas (`web_search`, `http_webhook`): **nascem desligadas**,
  exigem permissão própria (`tools:web`/`tools:webhook`, que nenhum
  agente tem hoje) e **não estão implementadas** — ligar na
  configuração não habilita rede livre; executar continua negado
  (403 desligada / 501 sem implementação provada).

## 6. Grafo e paralelismo — modelo feito e provado; fila continua serial

`src/task-graph.js` + `POST /platform/task-graph/validate`
(`missions:read`), `GET|PUT /platform/concurrency` (PUT: Master ou
`permissions:manage`).

- Grafo de tarefas: nós/dependências, validação (id duplicado,
  dependência desconhecida, auto-dependência, **ciclo com caminho
  reportado**), ordem topológica determinística, nós prontos dado o
  conjunto concluído e ondas paralelas (níveis sem dependência
  mútua).
- Concorrência de missões vira configuração com **teto seguro 4** e
  **padrão 1**. Limite honesto: a fila atual (`src/missions.js`,
  serial) **não foi alterada** — a configuração fica registrada e
  consultável (`queue: "serial"` na resposta), mas paralelismo de
  verdade muda comportamento vivo (tokens, disco, repo) e pede
  autorização/prova próprias antes de a fila passar a lê-la. Pipeline
  atual intacto.

## 7. Evals mínimas — feitas e provadas

`src/evals.js`, `npm run eval`, `GET /evals` (`missions:read`) e
testes na suíte.

- Suíte determinística sem LLM real: casos fixture com checagens de
  contrato de saída (`contains`, `not_contains`, `regex`,
  `json_valid`, limites de caracteres/palavras), relatório de
  qualidade agregado por agente e por modelo, com falhas listadas.
- Fixture inicial cobre contratos que o time já promete (revisor veta
  sem testes, relatório cita arquivos, ação de negócio nunca afirma
  envio, saída JSON válida, segredo nunca aparece): 5/5.
- Limite honesto: mede contrato, não qualidade semântica. Eval com
  juiz LLM ou saídas reais gravadas é passo futuro.

## 8. Onboarding guiado (backend) — feito e provado

`src/onboarding.js` + `GET /onboarding` (`missions:read`).

- Checklist por workspace com estado **derivado do que já existe**:
  provedor/modelo LLM padrão configurado, repositório já usado em
  missão, persona própria criada, conector configurado, missão de
  exemplo rodada (+ chave de integração como passo opcional).
  Progresso, `complete` e `nextStep` calculados; nenhum dado
  inventado e nenhuma marcação manual guardada.
- Limite honesto: a chave LLM do cliente vive no painel/cofre; o
  servidor só enxerga o provedor/modelo padrão salvo em `/settings`,
  então o passo reflete isso (detalhe explica na resposta).

## Complemento — dados e fim da TEAM_API_KEY

### Tabelas próprias: mapeamento estendido (feito e provado)

`src/state-tables.js` agora mapeia as **10 tabelas** do SQL v6: as 6
originais + `strata_business_connectors`, `strata_business_triggers`,
`strata_business_actions` e `strata_workspace_settings`, com
round-trip sem perda testado a partir de estado real montado pelas
APIs do `StrataState` (conectores/gatilhos/ações/settings voltam
idênticos; ações ordenadas da mais recente). Coleções novas desta
rodada (`triggerEvents`, `executorRuns`, `connectorChannels`,
`executorConfig`, `toolSettings`, `missionConcurrency`) ainda **não
têm tabela no SQL v6** e ficam só no espelho — documentado no módulo.
Aplicar o SQL e virar leitura/escrita continua dependendo de prova em
Postgres/Supabase real (externo; ver `docs/RUNBOOK-TABELAS-RLS.md`).

### Escopo `notify:send` (feito e provado; legada intacta)

- Novo escopo `notify:send` em `API_SCOPES` (chave `strata_live_…`
  pode ser gerada só com ele) e rota **`POST /api/v1/notify/whatsapp`**
  aceitando chave escopada, com o mesmo comportamento da rota legada
  (destino é sempre o número configurado no servidor, nunca do corpo;
  rate limit de escrita; auditoria `notify.whatsapp` com a org da
  chave).
- **Compatibilidade mantida**: `POST /notify/whatsapp` continua
  aceitando chave legada/Master exatamente como antes; chave de
  integração fora da `/api/v1` continua recebendo 401. A
  `TEAM_API_KEY` **não** foi removida nem a notificação viva foi
  tocada. Troca do conector clyroagents e remoção da variável no
  Render são o passo operacional posterior
  (`docs/RUNBOOK-APOSENTAR-TEAM-KEY.md`), com o sim do Bruno.
- Provado em HTTP local: com escopo autentica (502 `sent:false` com
  notificação desativada no ambiente de teste — sem rede), sem escopo
  403, sem credencial 401, rota legada viva.

### Flag `STRATA_STATE_BACKEND` (feita, só leitura)

`src/state-backend.js`: `mirror` (padrão) | `tables`. A flag é lida,
logada na subida e reportada em `GET /observability`
(`stateBackend: {requested, effective, tablesProven, warning}`), mas
o backend **efetivo continua `mirror`** — pedir `tables` gera aviso
explícito e **não** vira leitura/escrita sem prova em Postgres real.

## Arquivos desta rodada

Novos em `src/`: `trigger-engine.js`, `connector-executor.js`,
`semantic-memory.js`, `alerts.js`, `tool-registry.js`,
`task-graph.js`, `evals.js`, `onboarding.js`, `state-backend.js`.
Editados: `server.js` (wiring mínimo + versão 2.5.0),
`src/state-tables.js` (4 coleções), `src/strata-state.js` (só o
escopo `notify:send` em `API_SCOPES`), `package.json` (2.5.0, testes
novos no script, `npm run eval`). Testes novos:
`test/trigger-executor.test.js`, `test/platform-extensions.test.js`,
`test/state-tables-business.test.js`, `test/http-platform.test.js`
(29 testes). Painel e billing não foram tocados; nenhum deploy/push.

## O que falta / aguardando decisão do Bruno

1. **Executor real (Fase C)**: caso de negócio (atendimento,
   comercial ou financeiro) + canal provado. Estrutura dry-run pronta
   atrás das travas.
2. **Telas do painel** para conectores/gatilhos/fila de aprovação/
   executor/ferramentas/onboarding/alertas (frente do painel).
3. **Webhook público assinado** para disparo externo sem login, se
   quiser; hoje o disparo é autenticado.
4. **Paralelismo real** de missões: configuração pronta (padrão 1,
   teto 4); ligar muda comportamento vivo e pede prova própria.
5. **Tabelas RLS**: aplicar SQL v6 em Supabase de teste, conferir
   contagens e só então virar `STRATA_STATE_BACKEND` de verdade
   (externo). Coleções novas ainda sem tabela.
6. **Aposentar TEAM_API_KEY**: gerar chave `notify:send`, trocar o
   conector, provar e remover a variável no Render (runbook pronto;
   passo operacional com o sim do Bruno).
7. **Ferramentas externas reais** (busca web/webhook) e **embeddings/
   pgvector**: interfaces prontas, implementação depende de decisão,
   ambiente e custo.
8. **Gateway/billing por último** (Fase E), como decidido — não
   tocado nesta rodada.
