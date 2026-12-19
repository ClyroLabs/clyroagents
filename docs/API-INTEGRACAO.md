# Strata AI — API de integração

Base: `https://clyroagents.onrender.com` (ou a URL do serviço do seu workspace).
Autenticação: chave própria gerada no dashboard (**Integration API → Generate key**),
enviada como `Authorization: Bearer strata_live_…`. A chave aparece **uma vez**;
no servidor fica só o hash SHA-256. Revogar no dashboard corta o acesso na hora.

Limites (fail-closed): 60 requisições/min por chave, 10 criações de missão/min.
Acima do teto: HTTP 429 com `Retry-After`. Toda chamada fica no log do dashboard.

## Escopos

| Escopo | Permite |
|---|---|
| `missions:create` | Criar missões |
| `missions:read` | Listar e consultar missões |
| `agents:read` | Listar tipos de agente e estado ao vivo |
| `missions:approve` | Aprovar/publicar missão (push + deploy) — conceda só se for o caso |

Sem o escopo, a chamada retorna **403** no servidor.

## Endpoints

### Listar agentes

```bash
curl https://clyroagents.onrender.com/api/v1/agents \
  -H "Authorization: Bearer YOUR_KEY"
```

Retorna cada tipo de agente (padrões do time + criados no dashboard, inclusive
personas do copiloto) com estado ao vivo derivado das missões
(`idle`, `running`, `awaiting_review`, `failed`, `disabled`), missão atual,
última atividade, ferramentas efetivas e permissões.

### Criar missão

```bash
curl -X POST https://clyroagents.onrender.com/api/v1/missions \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"mission":"Corrija o bug X","repo_url":"https://github.com/ORG/REPO","team_mode":"quick-fix","effort_level":"prototype"}'
```

Resposta `202`: `{"id":"…","status":"queued","team_mode":"quick-fix",…}`

Campos: `mission` e `repo_url` obrigatórios; `branch`, `team_mode`
(`full|planning|frontend|backend|review|quick-fix|docs`), `effort_level`
(`prototype|medium|full`), `duration_days`, `webhook_url` opcionais.
Sem `llm`, a missão usa o motor da plataforma.

Para um agente específico do dashboard (persona), use `agent_type_id`
(o `id` vem de `GET /api/v1/agents`). Agente desativado ou sem permissão
de escrita é barrado/limitado no servidor:

```bash
curl -X POST https://clyroagents.onrender.com/api/v1/missions \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"mission":"Analise o SEO do site","repo_url":"https://github.com/ORG/REPO","agent_type_id":"ID_DO_AGENTE"}'
```

### Consultar estado/resultado

```bash
curl https://clyroagents.onrender.com/api/v1/missions/ID_DA_MISSAO \
  -H "Authorization: Bearer YOUR_KEY"
```

`status`: `queued → running → completed | blocked | failed | cancelled`.
Em `completed`/`blocked`, `report` traz resumo, arquivos alterados,
verificação e o relatório completo em pt-BR. Nada é publicado sem aprovação.

### Listar missões

```bash
curl https://clyroagents.onrender.com/api/v1/missions \
  -H "Authorization: Bearer YOUR_KEY"
```

### Aprovar/publicar (escopo `missions:approve`)

```bash
curl -X POST https://clyroagents.onrender.com/api/v1/missions/ID_DA_MISSAO/approve \
  -H "Authorization: Bearer YOUR_KEY" \
  -H "Content-Type: application/json" \
  -d '{"deploy_target":"none"}'
```

`deploy_target`: `vercel` (GitHub + deploy de produção), `lovable` ou `none`
(só GitHub). Publicação é decisão humana por padrão — só conceda este escopo
a integrações em que isso é intencional.

## Webhook de conclusão

Informe `webhook_url` ao gerar a chave (ou por missão). Ao terminar, o
servidor faz `POST` https no seu endpoint:

```json
{
  "event": "mission.finished",
  "at": "2026-12-19T12:00:00.000Z",
  "mission": {
    "id": "…", "status": "completed", "phase": "report",
    "mission": "…", "repo_url": "…", "agent_type_id": null,
    "summary": "…", "files_changed": ["…"], "finished_at": "…"
  }
}
```

Assinatura no header `X-Strata-Signature: sha256=<hmac>`, onde
`hmac = HMAC-SHA256(chave = sha256_hex(SUA_CHAVE_DE_API), mensagem = corpo bruto)`.
Verifique antes de confiar no corpo. Exemplo em Node:

```js
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
const keyHash = createHash('sha256').update(process.env.STRATA_API_KEY).digest('hex');
const expected = 'sha256=' + createHmac('sha256', keyHash).update(rawBody).digest('hex');
const ok = timingSafeEqual(Buffer.from(expected), Buffer.from(req.headers['x-strata-signature']));
```

Falha de entrega: até 3 tentativas com espera crescente; o resultado fica
registrado na missão (`webhookDelivery`).

## Erros

| HTTP | Significado |
|---|---|
| 400 | Campo inválido (mensagem diz qual) |
| 401 | Chave ausente, inválida ou revogada |
| 403 | Escopo/permissão negada |
| 404 | Missão/agente não encontrado neste workspace |
| 429 | Rate limit da chave (veja `Retry-After`) |
| 503 | Estado do serviço indisponível (fail-closed) |

## Segurança

- Guarde a chave em cofre/variável de ambiente do seu sistema; nunca no código.
- Uma chave por integração, com o menor escopo possível; revogue ao trocar.
- A `TEAM_API_KEY` legada **não** vale nesta API — ela é do painel/serviço.
- Missões rodam uma por vez por serviço; instância gratuita pode hibernar
  (~50 s para acordar na primeira chamada).
