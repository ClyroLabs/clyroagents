# Runbook — aposentar a TEAM_API_KEY legada

Data: 26/12/2026. Contexto: `docs/FASE1-PLATAFORMA.md` §1 e `src/team-key.js`.
**Nada aqui foi executado** — é o passo a passo coordenado para quando o
Bruno autorizar mexer no serviço vivo. Nenhum segredo neste documento.

## 0. Bloqueio exato atual (ler primeiro)

Hoje **não dá** para simplesmente trocar o conector para uma chave
`strata_live_…`, porque o backend não aceita essa chave nos dois usos vivos.
Verificado no código:

1. `POST /notify/whatsapp` só aceita ator `team-key` (a chave legada) ou
   Master do painel logado. Chave de integração nem chega lá:
   `resolveActor` sem `allowApiKey` responde 401 para token `strata_…`
   fora de `/api/v1`.
2. Os escopos criáveis de chave de integração são só
   `missions:create`, `missions:read`, `agents:read`, `missions:approve`
   (`API_SCOPES` em `src/strata-state.js`). **Não existe escopo de
   notificação** (`messages:send` é permissão de usuário/agente, não escopo
   de chave).
3. Leitura de missões, por outro lado, **já funciona** com chave escopada:
   `GET /api/v1/missions` e `GET /api/v1/agents` com `missions:read` /
   `agents:read` — mas enxergando só as missões **da org da chave**, não as
   legadas/sem org que a chave legada vê. Quem monitora missão legada
   precisa decidir: chave na org legada/Clyro ou aceitar não ver as antigas.

Ou seja: a aposentadoria exige **uma mudança pequena de backend antes**
(frente de backend, não esta): criar o escopo de notificação e aceitar
chave escopada no endpoint de aviso. Desenho mínimo proposto:

- Novo escopo `notify:send` em `API_SCOPES` (nome a confirmar; reutilizar
  `messages:send` mistura permissão de usuário com escopo de chave).
- `POST /notify/whatsapp` passa a aceitar ator `api-key` com `notify:send`
  (via `allowApiKey` só nessa rota), mantendo destino fixo no servidor e
  auditoria com a org da chave. Rate limit por chave igual ao de `/api/v1`.
- Alternativa equivalente: rota nova `POST /api/v1/notify/whatsapp` com o
  mesmo escopo, e a rota antiga morre junto com a chave legada. Preferível:
  tudo que é chave de integração vive em `/api/v1`.

Sem isso, remover `TEAM_API_KEY` do Render **quebra a notificação do
conector `custom.clyroagents`** (401) — é o único uso vivo conhecido, além
da leitura de monitoramento.

## 1. Pré-requisitos

- [ ] Backend com escopo de notificação deployado e provado em teste
      (chave com escopo notifica; chave sem escopo recebe 403; sem chave,
      401).
- [ ] Inventário de quem usa a chave legada: conector `custom.clyroagents`
      (header `X-Team-Key`, cofre seguro) e qualquer automação que leia
      missões sem login. Confirmar com o Bruno/Lyro se há outro consumidor
      (AI Sales watcher usa o helper do conector — mesma credencial).
- [ ] `ALLOW_OPEN_DEV` ausente/`false` em produção (sem chave legada e sem
      login, o serviço tem de responder 401 — nunca abrir como master).

## 2. Criar a(s) chave(s) escopada(s)

Princípio: **uma chave por consumidor, escopo mínimo, nunca reaproveitar**.

1. No painel (Master da org Clyro/legada conforme decisão do §0.3), criar:
   - Chave `clyroagents-notify`: escopos só `notify:send` (+ `missions:read`
     apenas se o mesmo consumidor realmente lê missões).
   - Se monitoramento for consumidor separado: chave própria só
     `missions:read` + `agents:read`.
2. A chave `strata_live_…` aparece uma vez: guardar direto no cofre do
   conector (fluxo de conexão segura), nunca em chat, arquivo ou variável
   solta. No servidor fica só o hash (já é assim hoje).
3. Anotar nome, org, escopos e data de criação (sem o valor) no registro da
   operação.

## 3. Trocar o conector (sem derrubar a notificação)

1. Reconectar `custom.clyroagents` com a nova credencial pelo fluxo seguro
   de conexão (mesmo host registrado; header conforme o desenho escolhido:
   `Authorization: Bearer` em `/api/v1/...` é o padrão das chaves
   `strata_live_…`). Atualizar o helper e o `CONNECTOR.md` do conector —
   **sem** valor de chave em nenhum arquivo.
2. Manter a `TEAM_API_KEY` no Render durante a prova (convivência curta):
   se a troca falhar, o caminho antigo ainda existe para voltar.
3. Provar, nesta ordem:
   - Leitura: `GET /api/v1/missions` com a nova chave → 200, só missões da
     org da chave.
   - Notificação: **um** envio de teste aprovado pelo Bruno (destino fixo
     no servidor — é o número do próprio Bruno) → 200 com `sent: true`;
     conferir a linha de auditoria `notify.whatsapp` com a org da chave.
   - Negativos: chave sem `notify:send` → 403; sem credencial → 401;
     chave revogada → 401. (Script de apoio: `scripts/verificar-aposentadoria-team-key.mjs`.)
4. Observar um ciclo real (ex.: próximo aviso do AI Sales) chegando pela
   credencial nova antes de remover a antiga.

## 4. Remover a variável do Render

1. Com a prova do §3 verde e o sim do Bruno: remover `TEAM_API_KEY` das
   Environment Variables do serviço no Render e redeployar/restartar
   conforme o fluxo do Render. Remover também do `render.yaml` a declaração
   `TEAM_API_KEY generateValue` (senão um serviço recriado do blueprint
   nasce com chave legada nova) — mudança de arquivo, frente de backend/
   infra, com revisão.
2. Conferir `GET /health` (200) e login do painel funcionando (o painel não
   depende da chave legada).

## 5. Verificação final (401/403 onde deve)

- [ ] Requisição com a chave legada antiga (se ainda houver cópia no cofre
      para o teste, depois apagar): `POST /notify/whatsapp` → **401**.
- [ ] Sem credencial: `/missions`, `/notify/whatsapp`, `/api/v1/missions`
      → **401**. (Nunca 200: isso indicaria `ALLOW_OPEN_DEV` ligado.)
- [ ] Nova chave escopada: notificação → 200; leitura da própria org → 200;
      criar/aprovar missão sem os escopos → **403**; missão de outra org →
      404/invisível.
- [ ] Auditoria registra os usos da chave nova; nenhum uso `team-key` novo
      após a remoção.
- [ ] Apagar a credencial antiga do cofre/conector e registrar a data da
      aposentadoria.

## 6. Rollback

Se a notificação quebrar após a remoção: recriar `TEAM_API_KEY` no Render
com valor novo, reconectar o conector com ela pelo fluxo seguro e
investigar — a chave antiga não precisa (nem deve) ser ressuscitada com o
mesmo valor. Rollback não reabre escopo: a chave legada continua só
`missions:read` + `messages:send` (`src/team-key.js`).

## 7. Decisões do Bruno

1. Autorizar a mudança de backend (escopo `notify:send` + rota) e o deploy.
2. Org da chave nova (legada/Clyro) e se monitoramento continua vendo
   missões legadas.
3. Momento da troca viva e do envio de teste; janela para remover a
   variável do Render.
