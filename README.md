# Time Agêntico da Clyro — serviço standalone (Render)

O time agêntico da Clyro Labs como um serviço HTTP em Node.js, para o Bruno
usar o time em outros projetos, fora do Muse.

É o **mesmo time** do roteiro `time-agentico-clyro` do Muse: Arquiteto →
3 engenheiros em paralelo → Revisor/QA (com uma rodada de reparo) →
relatório final em pt-BR. Mesmos papéis, mesmas regras, mesmos contratos
JSON de saída.

## Arquitetura

```
POST /missions ──► clona o repo ──► Arquiteto planeja (3 trilhas)
                                     └─► 3 engenheiros em paralelo
                                     └─► Revisor/QA verifica
                                           └─► se reprovar: 1 rodada de reparo + 2ª verificação
                                     └─► relatório final em pt-BR
GET /missions/:id ──► status + relatório
```

Zero dependências externas — só Node 20 (fetch nativo, `http`, `git` via
linha de comando). Arquivos:

| Arquivo | Papel |
|---|---|
| `server.js` | HTTP API (`/health`, `/missions`, `/missions/:id`, `/diff`, `/file`) |
| `src/config.js` | Variáveis de ambiente e escolha do provedor de LLM |
| `src/llm.js` | Cliente de LLM (OpenAI-compatível, Anthropic, OpenAI) |
| `src/guardrails.js` | Bloqueios em código: `.env`, relatórios de scan, exfiltração |
| `src/tools.js` | Ferramentas dos agentes (arquivos, git, shell no repo) |
| `src/agent.js` | Loop agente: LLM ↔ ferramentas até `finish` |
| `src/team.js` | Orquestração das 4 fases + prompts + relatório |
| `src/missions.js` | Fila, clone, commits, armazenamento das missões |
| `src/memory.js` | Memória do projeto: validação, seleção, prompt e extração de aprendizados |
| `render.yaml` | Serviço web no Render (Node 20) |
| `test/` | Testes (`npm test`, sem chaves) |

## Provedor de LLM — gratuito (recomendado: Groq)

O serviço usa um endpoint **compatível com OpenAI**: `LLM_BASE_URL` +
`LLM_API_KEY` + `LLM_MODEL`. Sem nenhuma chave configurada, o serviço
**recusa iniciar** e diz quais variáveis faltam.

### Groq (recomendado)

Plano gratuito permanente, sem cartão.

1. Crie a conta em https://console.groq.com e, em **API Keys**, crie uma chave.
2. Use:
   - `LLM_BASE_URL=https://api.groq.com/openai/v1`
   - `LLM_MODEL=openai/gpt-oss-120b` (ou `qwen/qwen3-32b`)
   - `LLM_API_KEY=<a chave criada>`

### Gemini (Google AI Studio)

1. Em https://aistudio.google.com, crie uma chave em **Get API key**.
2. Use:
   - `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/`
   - `LLM_MODEL=gemini-2.5-flash`
   - `LLM_API_KEY=<a chave criada>`

### OpenRouter

1. Crie a conta e uma chave em https://openrouter.ai.
2. Use:
   - `LLM_BASE_URL=https://openrouter.ai/api/v1`
   - `LLM_MODEL=<modelo>:free` — ex.: `meta-llama/llama-3.3-70b-instruct:free`
   - `LLM_API_KEY=<a chave criada>`

### Alternativas pagas (se preferir)

- **Anthropic nativo:** `ANTHROPIC_API_KEY` (+ `ANTHROPIC_MODEL`, padrão `claude-sonnet-4-20250514`).
- **OpenAI nativo:** `OPENAI_API_KEY` (+ `OPENAI_MODEL`, padrão `gpt-4o`).

Prioridade quando `LLM_PROVIDER=auto` (padrão): `LLM_API_KEY` →
Anthropic → OpenAI. `LLM_PROVIDER` pode ser `auto`,
`openai-compatible`, `anthropic` ou `openai`.

> **A chave vai nas variáveis de ambiente do Render, nunca no código.**
> Nenhum arquivo deste serviço contém chaves.

## Deploy no Render (passo a passo)

1. Suba este diretório para um repositório no GitHub (ex.: `ClyroLabs/time-agentico-render`).
2. No Render (https://dashboard.render.com) → **New +** → **Web Service** →
   conecte o repositório.
3. O Render detecta o `render.yaml` (Blueprint): nome
   `time-agentico-clyro`, runtime Node 20, `npm install` para build,
   `node server.js` para start, health check em `/health`.
4. Em **Environment Variables**, configure:
   - `LLM_BASE_URL=https://api.groq.com/openai/v1`
   - `LLM_MODEL=openai/gpt-oss-120b`
   - `LLM_API_KEY=<sua chave do Groq>` (o Blueprint já deixa o campo
     pendente — preencha no dashboard)
   - `TEAM_API_KEY` é gerada automaticamente pelo Render.
5. Clique em **Create Web Service** e aguarde o deploy.
6. Teste: `curl https://<sua-url>.onrender.com/health` →
   `{"status":"ok","provider":"openai-compatible","model":"openai/gpt-oss-120b"}`.

Atenção ao plano gratuito do Render: a instância dorme após inatividade e
o disco é efêmero — missões e relatórios vivem em `data/` e se perdem num
redeploy ou restart. Para uso sério, use um plano pago (a instância fica
sempre ligada) e guarde os relatórios via API. Missões rodam **uma por vez**
(fila), para não sobrecarregar a instância.

## API

Autenticação: login do painel (`X-Panel-Token`) para operar missões, ou
chave de integração `strata_live_…` na API `/api/v1`. A `TEAM_API_KEY`
legada tem escopo mínimo desde a v2.3.0 (só `POST /notify/whatsapp` e
leitura de missões legadas — ver `docs/FASE1-PLATAFORMA.md`); ela NÃO
cria nem aprova missão. O `/health` é público. Sem credencial = 401;
modo aberto só com `ALLOW_OPEN_DEV=true` (dev local).

### Criar uma missão

```bash
curl -X POST https://<sua-url>.onrender.com/missions \
  -H "X-Panel-Token: <token do login do painel>" \
  -H "Content-Type: application/json" \
  -d '{"mission":"Corrigir o bug de login e cobrir com testes","repo_url":"https://github.com/ClyroLabs/clyromed.git","branch":"main"}'
# → 202 {"id":"...","status":"queued"}
```

`repo_url` aceita `https://...` e `git@...`. `branch` é opcional (usa o
padrão do repositório).

### Consultar status e relatório

```bash
curl https://<sua-url>.onrender.com/missions/<id> \
  -H "X-Panel-Token: <token do login do painel>"
```

Resposta: `status` (`queued`, `running`, `completed`, `blocked`,
`failed`), `phase` (`clone`, `inspect`, `implement`, `verify`, `repair`,
`report`), `error` (se falhou) e `report` (quando termina):

```json
{
  "status": "completed",
  "report": {
    "summary": "...",
    "files_changed": ["src/login.js", "RELATORIO-MISSAO.md"],
    "commits": ["a1b2c3d"],
    "verification": {"passed": true, "feedback": "..."},
    "report_text": "# Relatório da missão — concluída\n..."
  }
}
```

### Segmentação de agentes por missão (`team_mode`)

Anti-desperdício de tokens: `POST /missions` aceita `team_mode` (ou
`mode`) e só os agentes necessários para a natureza da missão executam,
com menos passos/contexto nos modos enxutos. Estimativa = consumo
relativo ao time completo.

| Modo | Agentes | Estimativa |
|---|---|---|
| `full` (padrão) | Arquiteto + 3 engenheiros + Revisor/QA | 100% |
| `planning` | Só Arquiteto (plano, sem alterar código) | ~15% |
| `frontend` | Arquiteto enxuto + engenheiro frontend + Revisor | ~45% |
| `backend` | Arquiteto enxuto + engenheiro backend/dados + Revisor | ~45% |
| `review` | Só Revisor/QA (auditoria, sem implementar) | ~25% |
| `quick-fix` | 1 engenheiro generalista + verificação leve | ~30% |
| `docs` | 1 engenheiro de documentação + revisão leve | ~30% |

Sem o campo, vale `full` (missões antigas compatíveis). Nos modos sem
alteração de código (`planning`/`review`), aprovar apenas registra a
decisão (`approved-no-changes`), sem push vazio nem deploy.

### Extras (leitura do trabalho)

- `GET /missions/:id/diff` — `git diff` do trabalho contra o commit de
  onde a missão partiu (inclui o que já foi commitado localmente).
- `POST /missions/:id/approve` — aprovação do Bruno: publica o trabalho
  (push no GitHub + deploy de produção no Vercel, automáticos).
- `GET /missions/:id/file?path=src/login.js` — conteúdo de um arquivo do
  trabalho (respeita os guardrails).

## Publicação automática (após aprovação)

Decisão do Bruno em 11/12/2026: aprovado o trabalho no painel, o push
para o GitHub e o deploy no Vercel são automáticos — nada de aplicar
diff na mão. Os agentes continuam proibidos de push/deploy; quem
publica é o serviço, só no clique de aprovação de uma missão concluída.

1. **GitHub** — `POST /missions/:id/approve` faz push dos commits da
   missão para a branch de onde ela partiu (ex.: `main`). Se a branch
   avançou, os commits são reaplicados por cima (rebase); conflito gera
   erro claro e nada é forçado.
2. **Vercel** — logo após o push, cria um deploy de **produção** do
   projeto correspondente a partir daquele commit. O projeto tem o
   mesmo nome do repositório, salvo mapa em `VERCEL_PROJECTS`.
3. O resultado (link do commit, deploy ou motivo de não ter deployado)
   fica registrado na missão e aparece no painel. Aprovar de novo não
   repete push/deploy.

Configuração única (variáveis no Render, nunca no chat nem no código):

- `GIT_PUSH_TOKEN` — token fine-grained do GitHub (Settings →
  Developer settings → Personal access tokens → Fine-grained), acesso
  só aos repositórios da ClyroLabs, permissão **Contents: Read and
  write**.
- `VERCEL_TOKEN` — token da Vercel (Account Settings → Tokens), com
  escopo do time da Clyro.
- `VERCEL_TEAM_ID` — ID do time na Vercel (`team_...`).
- `VERCEL_PROJECTS` (opcional) — JSON repositório → projeto, ex.:
  `{"ClyroLabs/clyromed":"clyromed"}`.

Sem `GIT_PUSH_TOKEN`, aprovar devolve erro explicando o que falta. Sem
`VERCEL_TOKEN`, o push acontece e o deploy é pulado com o motivo
registrado.

## Variáveis de ambiente

| Variável | Obrigatória | Padrão | Descrição |
|---|---|---|---|
| `LLM_BASE_URL` | com `LLM_API_KEY` | `https://api.groq.com/openai/v1` | Base do endpoint OpenAI-compatível |
| `LLM_API_KEY` | sim (uma das 3 opções) | — | Chave do provedor OpenAI-compatível |
| `LLM_MODEL` | com `LLM_API_KEY` | `openai/gpt-oss-120b` | Modelo |
| `ANTHROPIC_API_KEY` | alternativa | — | Chave Anthropic |
| `ANTHROPIC_MODEL` | não | `claude-sonnet-4-20250514` | Modelo Anthropic |
| `OPENAI_API_KEY` | alternativa | — | Chave OpenAI |
| `OPENAI_MODEL` | não | `gpt-4o` | Modelo OpenAI |
| `LLM_PROVIDER` | não | `auto` | `auto`, `openai-compatible`, `anthropic`, `openai` |
| `TEAM_API_KEY` | recomendado | — | Chave de acesso à API do time |
| `PORT` | não | `3000` | Porta do servidor |
| `DATA_DIR` | não | `./data` | Missões e clones de trabalho |
| `MAX_AGENT_STEPS` | não | `50` | Passos máximos por agente |
| `GIT_USER_NAME` / `GIT_USER_EMAIL` | não | `Time Agêntico Clyro` / `time@clyro.local` | Autor dos commits locais |
| `TEAM_RULES` | não | regras do Bruno (10/12/2026) | Substitui o texto das regras do time |
| `ALLOW_LOCAL_REPOS` | não | `false` | Permite `file://` (só para testes locais) |
| `GIT_PUSH_TOKEN` | p/ publicar | — | Token fine-grained do GitHub (Contents: write) |
| `VERCEL_TOKEN` | p/ deploy | — | Token da Vercel (escopo do time) |
| `VERCEL_TEAM_ID` | p/ deploy | — | ID do time na Vercel (`team_...`) |
| `VERCEL_PROJECTS` | não | `{}` | JSON repositório → projeto Vercel |

## Regras do time (as mesmas do roteiro original)

- Nunca ler `.env` / `.env.local` nem `trivy_report*.txt`; nunca
  reproduzir valores de segredos. Esses bloqueios estão **em código**
  (`src/guardrails.js`), não só no prompt.
- Nada fora do escopo sem aprovação; nada de exfiltração: comandos de
  rede (`curl`, `wget`, `ssh`, `scp`...), `git push`, `git remote` e
  `git config` são bloqueados; o shell dos agentes roda com ambiente
  limpo (sem as chaves de LLM).
- Commits locais com mensagens claras, feitos durante a missão (para o
  Revisor/QA conferi-los). Push e deploy só após a aprovação do Bruno
  no painel — aí o serviço publica automaticamente (ver "Publicação
  automática").
- Relatórios e mensagens de commit em pt-BR.

## Diferenças para o roteiro do Muse (adaptações honestas)

- No roteiro do Muse, as 3 trilhas eram fixas da Etapa 5 da Clyro Med
  (API FastAPI, Storage/biometria, cliente API). Aqui o **Arquiteto
  define as 3 trilhas de cada missão** — é o que permite usar o time em
  outros projetos.
- O roteiro do Muse usava as funções do runtime (`agent()`,
  `parallel()`); aqui o loop agente↔ferramentas é implementado em
  `src/agent.js` sobre HTTP + `git` local.
- O serviço não tem acesso ao Supabase nem à Vercel: as regras sobre
  eles continuam no texto das regras (valem quando a missão pedir e o
  ambiente tiver acesso provisionado), mas o serviço em si só opera no
  repositório clonado.

## O que foi verificado (e o que não foi)

Verificado em 11/12/2026, sem chaves reais:

- ✅ Sintaxe de todos os arquivos (`node --check`).
- ✅ `npm test`: 11/11 testes (guardrails, resolução de provedor, `parseAction`).
- ✅ Boot **sem** nenhuma chave: o processo recusa iniciar (saída 1) com a
  mensagem clara listando as 3 opções de configuração.
- ✅ Boot com variáveis falsas + `GET /health` (200, provedor e modelo certos).
- ✅ `POST /missions` sem `mission` → 400 com mensagem clara.
- ✅ `POST /missions` com repositório local (`file://`, `ALLOW_LOCAL_REPOS=true`):
  missão criada (202), repositório clonado no diretório de trabalho e
  falha registrada com erro claro na primeira chamada ao LLM
  (`Falha de rede ao chamar o LLM ... fetch failed`), status `failed`.
- ✅ Servidor de teste desligado após os testes (nenhum processo restante).

**Não testado (sem chave real e sem deploy):**

- ❌ Uma missão completa de ponta a ponta com um LLM de verdade (Groq,
  Gemini, OpenRouter, Anthropic ou OpenAI) — o fluxo até a chamada ao
  LLM está verificado; a execução dos agentes com um modelo real, não.
- ❌ Chamadas reais aos provedores gratuitos (Groq/Gemini/OpenRouter).
- ❌ Deploy no Render (o `render.yaml` segue o formato padrão do
  Blueprint; o deploy em si não foi executado).
- ❌ Os endpoints extras `GET /missions/:id/diff` e `/file` ao vivo
  (código revisado, mas sem teste de ponta a ponta).

Antes de usar em produção, rode uma missão de teste com a chave do Groq
e confira o relatório.

## Persistência das missões (Supabase)

Sem persistência, as missões vivem no disco temporário do Render e somem em
reinício/deploy. Para manter a lista e os relatórios:

1. No projeto Supabase do painel (`painel-time-agentico`), execute o SQL de
   `supabase-estrutura-v3.sql` (tabela `panel_missions`).
2. No Render, defina `SUPABASE_URL` (URL do projeto) e
   `SUPABASE_SERVICE_KEY` (service_role — fica só no Render, nunca no
   painel nem no chat).

Com isso o serviço grava cada missão no Supabase e restaura a lista ao
iniciar. Missão que estava na fila/rodando num reinício é marcada como
interrompida. O clone de trabalho continua temporário: aprovar uma missão
antiga após reinício exige o clone ainda existir.

## LLM do cliente por missão (Strata AI)

`POST /missions` aceita `llm` opcional — a chave do próprio cliente,
usada só naquela missão (todos os agentes) e **nunca persistida**: não vai
para o registro da missão, `data/missions.json`, Supabase, relatório nem
logs (erros do provedor são sanitizados). No registro ficam só
`llm: { provider, model }`.

```json
{ "mission": "...", "repo_url": "https://github.com/...",
  "llm": { "provider": "groq", "api_key": "<chave do cliente>", "model": "openai/gpt-oss-120b" } }
```

Provedores: `groq`, `gemini`, `openrouter` (gratuitos), `openai`,
`anthropic` (caminho nativo), `xai` e `custom` (OpenAI-compatível, exige
`base_url` + `model`). `base_url` precisa ser https pública — localhost e
IPs privados são recusados (anti-SSRF; resolução DNS de domínio público
para IP privado não é verificada). Sem `llm`, vale o provedor do ambiente.

## Memória do projeto (Strata AI)

O time lembra do projeto entre missões sem o serviço guardar memória: quem
persiste é o **painel** (tabela própria no Supabase dele, isolada por
workspace). Em cada missão o painel seleciona as memórias relevantes e
envia no `POST /missions`; ao fim, o serviço devolve aprendizados novos no
relatório para o painel salvar (ou descartar).

### Enviar memórias

```json
{ "mission": "...", "repo_url": "https://github.com/ClyroLabs/clyromed.git",
  "project_memory": {
    "enabled": true,
    "memories": [
      { "type": "convention", "content": "Commits e relatórios sempre em pt-BR",
        "repo_url": "https://github.com/ClyroLabs/clyromed" },
      { "type": "decision", "content": "Stack: Next.js + FastAPI + Supabase" }
    ]
  } }
```

- Formas aceitas: `project_memory: { enabled?, memories }`, `memories`
  direto (lista) ou `project_memory: true/false` (só o toggle). Sem o
  campo, `enabled` vale `true` e nenhuma memória é injetada.
- **Máximo de 8 memórias por missão** (acima disso, 400 com erro claro —
  o painel seleciona antes de enviar). Cada item:
  `{ type: "convention" | "architecture" | "decision" | "lesson",
     content: "frase curta, até 500 caracteres", repo_url?: "..." }`
  (`created_at`/`id` opcionais ajudam a priorizar recentes).
- Itens inválidos ou com padrão de segredo (chave/token/senha/JWT) são
  **descartados em silêncio** — memória ruim nunca derruba a missão. Tipo
  errado do contêiner (`project_memory` string, `enabled` não-booleano,
  `memories` não-lista) é 400.
- Seleção final no serviço: só memórias do **mesmo repositório** (URL
  normalizada — https/git@/www/`.git`/caixa equivalem; memória sem
  `repo_url` é do workspace e entra), ordenadas por relevância textual com
  a missão e recência, teto de ~4.000 caracteres no prompt.
- Injeção via cabeçalho da missão: Arquiteto, engenheiros, planejamento e
  revisão recebem; o verificador, não.
- **Toggle desligado** (`enabled: false`): nada é injetado e nada é
  extraído.
- O **conteúdo enviado nunca persiste** no serviço: vive só na closure da
  fila (como referências e chaves). No registro da missão ficam só
  `memoryEnabled`, `memoryUsedCount` e `memoryTypes`.
- A resposta 202 ecoa `project_memory: { enabled, used_count }` com
  quantas memórias entraram de fato.

### Receber aprendizados

Ao concluir com relatório (`completed` ou `blocked` — nunca em falha de
clone/execução) e com o toggle ligado, o serviço faz **1 chamada enxuta**
de LLM (saída de 512/768/1024 tokens conforme a dedicação
prototype/medium/full) sobre o relatório + resumo do diff e extrai de 3 a
7 aprendizados duráveis (planejamento/revisão extraem decisões). O consumo
entra no `usage` como agente `Memória do projeto`. Falha na extração nunca
derruba a missão — `learnings` volta vazio.

`GET /missions/:id` → `report.project_memory`:

```json
{ "enabled": true, "used_count": 2,
  "learnings": [
    { "type": "architecture", "content": "API clínica em FastAPI com JWT nas rotas",
      "repo_url": "github.com/clyrolabs/clyromed" }
  ] }
```

Aprendizados vêm filtrados (sem segredos, sem duplicar as memórias
enviadas) e com `repo_url` normalizado para o painel associar ao projeto.
O relatório em texto registra quantas memórias foram usadas e lista os
aprendizados novos.

### Migração futura (pgvector)

Hoje a seleção é textual (palavras + recência) sobre as ≤8 memórias que o
painel envia. Quando o volume justificar, o painel pode migrar para uma
tabela `project_memory` com **pgvector** no Supabase dele (embedding por
memória, filtro por `workspace_id` + `repo_url` normalizado, top-k por
similaridade semântica). O contrato com o serviço não muda: continuam
chegando ≤8 itens por missão e saindo `learnings` no relatório — só a
origem da seleção muda.

## Strata AI v2 — dashboard de agentes, permissões, API e copiloto (19/12/2026)

- **Dashboard de agentes** no painel (view *Agents*): estado ao vivo de cada
  agente derivado das missões (ocioso/rodando/aguardando revisão/falhou/
  desativado), missão atual, última atividade e monitor de missões com
  leitura de relatório/diff e aprovar/rejeitar (publicação só com permissão).
- **Tipos de agente (CRUD)**: nome, papel, instruções, provedor/modelo,
  ferramentas e permissões. Os padrões do time (Arquiteto, Dados, Plataforma,
  Frontend, Revisor/QA, generalista, documentação) são editáveis e podem ser
  desativados — missão que precisa de papel desativado é bloqueada com motivo.
  Tipo novo pode receber missão sozinho via `agent_type_id`, nas permissões
  dele: ferramenta negada nem é anunciada ao modelo e é barrada no servidor.
  O modelo do tipo só troca quando o provedor combina com o motor da missão
  (tipo de agente nunca guarda chave de provedor).
- **Copiloto de personas** (`POST /copilot/persona`): descreva nicho,
  habilidades, formação ou objetivo e receba uma persona completa sugerida
  (nome, papel, instruções, habilidades, ferramentas e permissões de
  privilégio mínimo, provedor/modelo). Saída do LLM é validada no servidor
  (schema, tamanhos, listas permitidas, teto do solicitante); nada é criado
  sem revisão e confirmação humana no formulário. Rate limit 10/min.
- **Permissões por usuário e por agente**, aplicadas no servidor: o painel
  envia o token do Supabase Auth (`X-Panel-Token`), o servidor valida com o
  provedor e relê papel/workspace do banco. Operador começa sem aprovar/
  publicar, sem gerenciar agentes/chaves/permissões; Master concede na view
  *Agents*. Negado = HTTP 403. Toda mudança entra na auditoria.
- **API de integração** (`/api/v1`): chaves `strata_live_…` geradas/revogáveis
  no dashboard (mostradas uma vez, só hash guardado), escopos, rate limit
  fail-closed, logs e webhook de conclusão assinado (HMAC-SHA256).
  Documentação com exemplos curl em `docs/API-INTEGRACAO.md` e no dashboard.
- **Persistência do estado novo** (tipos, permissões, chaves, auditoria,
  logs, automação de negócios): `STRATA_STATE_BACKEND` escolhe a fonte —
  `mirror` (padrão: arquivo local + espelho JSON no Supabase do painel,
  linha reservada de `panel_missions`, invisível ao cliente pelo RLS),
  `tables-shadow` (lê do espelho; a cada gravação grava também nas 16
  tabelas próprias com RLS e registra divergência/falha, sem efeito no
  cliente) ou `tables` (tabelas são a fonte, espelho vira backup de
  transição, falha nas tabelas fecha a operação). As tabelas foram
  aplicadas em produção como cópia em 26/12/2026 (zero divergências,
  espelho intacto); shadow/tables só ligam por variável no Render, na
  ordem do `docs/RUNBOOK-TABELAS-RLS.md`. Estado do backend e última
  divergência em `GET /observability` (`stateBackend.runtime`, Master).
- **Limites honestos**: a `TEAM_API_KEY` legada tem escopo mínimo desde a
  v2.3.0 (notificar + ler missões legadas; ver `docs/FASE1-PLATAFORMA.md`),
  mas ainda existe para o conector de notificação — aposentadoria completa
  exige trocar esse conector e remover a variável do Render. Permissões
  por usuário valem para quem entra pelo login do painel. Permissões de
  agente `supabase:*`/`deploy`/`messages:send` não têm ferramenta própria
  exposta aos agentes hoje: são registradas, limitam publicação/notificação
  da missão do agente e o restante é negado por construção.
