# Configurabilidade restante — inventário do hardcoded

Data: 26/12/2026. Levantamento por leitura do código (`src/`, `server.js`,
`render.yaml`) e do plano de reestruturação. **Só inventário e proposta —
nenhum backend implementado nesta frente.**

Legenda de destino proposto: **[operador]** variável de ambiente/arquivo de
config do serviço · **[workspace]** configuração por cliente no painel ·
**[plano]** limite por plano comercial · **[manter]** hardcoded de propósito
(segurança/invariante — configurar seria pior).

## 1. Catálogos fechados

| Item | Onde | Proposta |
|---|---|---|
| Catálogo de 27 conexões do painel | `index.html` do painel (fixo) | **[operador]** catálogo em dado (JSON/tabela) com nome, categoria, tipo de credencial e estado; painel só renderiza. Conector customizado/OAuth é item do plano |
| Tipos de conector de negócio (7), gatilho (4), ação (8) | `src/business-automation.js` | **[manter]** por ora (são o vocabulário do executor futuro); novos tipos entram por código + teste |
| Templates de negócio (4) | `src/business-automation.js` | **[workspace]** clone/edição e template próprio do cliente; galeria na UI (plano Fase A) |
| Provedores LLM e modelos padrão | `src/config.js` (`MISSION_LLM_PROVIDERS`, defaults Groq/Anthropic/OpenAI) | **[operador]** lista de provedores/modelos sem deploy; default por workspace já existe em settings |
| Ferramentas e permissões de agente/usuário, escopos de API | `src/strata-state.js` | **[manter]** vocabulário de segurança; escopo novo (ex.: `notify:send`) entra por código |
| Tipos de memória e tetos (8 memórias, 500 chars, 7 aprendizados) | `src/memory.js` | **[workspace/plano]** teto por plano; tipos **[manter]** |

## 2. Modos, esforço e orçamentos de agente

| Item | Onde | Proposta |
|---|---|---|
| Modos de time (8) e estimativas % | `src/modes.js` | **[operador]** modos como dado; estimativa calibrada por medição |
| Níveis de esforço e fatores (passos/tokens/contexto/reparo) | `src/modes.js` | **[operador]** fatores ajustáveis sem deploy, com faixa segura |
| Orçamentos por papel (maxSteps/maxTokens/contextChars) | `src/team.js` `BUDGETS` | **[operador]** idem; teto global já é env (`MAX_AGENT_STEPS`) |
| Regras do time (texto) | `src/team.js` `DEFAULT_RULES` (override por env `TEAM_RULES`) | **[workspace]** regras por cliente no painel, com padrão da plataforma |
| Heurísticas de sugestão de modo/categoria sensível/envio a terceiro | `src/modes.js`, `src/automation.js` (regex) | **[operador]** listas de palavras/caminhos sensíveis como dado revisável; regex de segurança **[manter]** sob revisão |
| Durações permitidas de missão (1–120 dias) | `src/missions.js` | **[plano]** |

## 3. Timeouts e ritmos

| Item | Valor hoje | Onde | Proposta |
|---|---|---|---|
| Teto por comando / por missão | 120s / 4h, já env | `EXEC_TIMEOUT_MS`, `MISSION_TIMEOUT_MS` | **[plano/workspace]** por plano, com teto do operador |
| Chamada LLM | 5 min fixo | `src/llm.js` | **[operador]** env |
| Notificação WhatsApp | 30s fixo; versão da Graph API `v21.0` fixa | `src/notify.js` | **[operador]** env (versão da API sem deploy) |
| Webhook de conclusão | 10s, 3 tentativas fixos | `server.js` | **[operador]** env |
| Git clone/push, publish | 300s fixo | `src/missions.js`, `src/publish.js` | **[operador]** env |
| Varredura de automação | 1h fixa | `server.js` `setInterval` | **[operador]** env |
| Cache de autenticação do painel | 60s fixo | `src/panel-auth.js` | **[operador]** env |
| Ritmo LLM (TPM) | env `LLM_TPM_BUDGET`/`LLM_TPM_WINDOW_MS`, padrão 7000/60s | `src/llm.js` | **[operador]** por provedor/modelo, não um número global |
| Retentativas LLM (429 etc.) | números fixos no código | `src/llm.js` | **[operador]** env com faixa segura |

## 4. Rate limit, concorrência e tetos

| Item | Valor hoje | Onde | Proposta |
|---|---|---|---|
| Rate limit por chave de API | Por chave (1–600/min, padrão 60) — já configurável; criar missão teto 10/min fixo | `src/strata-state.js`, `server.js` | Teto de criação **[operador/plano]** |
| Chave inválida por IP | 30/min fixo | `server.js` | **[operador]** env |
| Rate limit do painel/rotas sem chave | Não há teto geral provado | — | **[operador]** limite por IP/usuário (proteção) |
| Concorrência de missões | **1 por vez, serviço inteiro** (fila serial) | `src/missions.js` | **[plano]** fila por org + teto global (Fase D; ver `SANDBOX-POR-CLIENTE.md`) |
| Corpo de requisição | 100 KB geral; 40 MB missão | `server.js` | **[operador]** env |
| Referências por missão | 5 arquivos, 10 MB cada, 25 MB total, extensões fixas | `src/references.js` | **[plano]** tamanhos; extensões **[operador]** |
| Leitura/saída do agente | 200 KB / 20 mil chars | `src/tools.js` | **[operador]** env com teto |
| Auditoria/logs/ações por org | 500 / 200 / 500 (rotação) | `src/strata-state.js` | **[plano]** + retenção por prazo (ver `LGPD-E-SUPORTE.md`) |
| Teto de tokens/tentativas | Settings do workspace já existem; aplicação como trava a provar | `src/business-automation.js` | **[workspace]** com teto do plano por cima |
| Teto em moeda / custo por missão | Não existe (só tokens) | — | **[plano]** quando houver medição de custo; gateway por último |
| Limites por usuário/agente | Não existe além de permissões | — | **[workspace/plano]** |
| Preços/assentos dos planos | Desenhados (US$ 20/45), sem gateway | painel/plano | **[operador]** dado editável; cobrança só na Fase E |

## 5. Segurança que deve continuar hardcoded **[manter]**

- Guardrails de caminho/comando, lista de subcomandos git, bloqueio de
  rede/push pelo agente (`src/guardrails.js`, `src/tools.js`).
- Rejeição de segredo em configuração/payload (`assertNoSecrets`).
- Destino fixo da notificação ao dono; aprovação humana como padrão;
  decisão de aprovação que não reabre.
- Escopo mínimo de credenciais e 401 sem credencial (sem modo aberto em
  produção).

Configurar qualquer item desta seção por cliente anularia a garantia que
ele protege — mudança aqui é código + teste + revisão, nunca toggle.

## 6. Ordem sugerida (quando houver frente de backend)

1. **[operador]** timeouts/ritmos por env (barato, sem UI) + catálogo de
   conexões como dado.
2. **[plano]** concorrência por org, tetos de referência/retenção e teto
   de criação por chave — junto da fila distribuída (Fase D).
3. **[workspace]** templates próprios, regras do time por cliente e limites
   por usuário/agente — com as telas do painel (Fase A).
4. Teto em moeda só com medição de custo provada, antes do gateway (Fase E).
