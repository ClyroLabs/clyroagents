# Sandbox por cliente — limites atuais e proposta

Data: 26/12/2026. Base: `docs/FASE1-PLATAFORMA.md` §4, `src/tools.js`,
`src/guardrails.js`, `src/config.js`, `render.yaml`.
**Regra deste documento: não prometer isolamento que não existe.**

## 1. O que existe hoje (provado)

O agente roda shell **no mesmo serviço** (um processo Node no Render,
plano `free` no `render.yaml`), com estas contenções:

- Workdir isolado por missão (clone próprio) e `HOME` isolado por missão
  fora do repo (`sandboxHomeFor`), sem compartilhar cache/credencial entre
  missões.
- Ambiente do shell limpo (`buildSafeEnv`): só `PATH`/venv/locale/`HOME`.
  Nenhuma chave do serviço (LLM, Supabase, tokens de publish) entra no
  ambiente do agente.
- Guardrails de caminho/comando: leitura/escrita confinadas ao workdir,
  inclusive contra symlink para fora (caminho real conferido); `.ssh`,
  `.aws`, `.gnupg`, `*.pem|*.key|id_rsa…`, `credentials.*`, `.netrc`
  bloqueados; comandos de rede (`curl`/`wget`/`ssh`…), `git push`/`remote`/
  `config`, `printenv`/`env`, `/proc/…` e eco de `$API_KEY`/`$TOKEN`
  bloqueados; subcomandos git em lista fechada.
- Tetos de tempo: `EXEC_TIMEOUT_MS` (padrão 120s por comando) e
  `MISSION_TIMEOUT_MS` (padrão 4h por missão, checado entre passos).
- Tetos de tamanho: leitura de arquivo 200 KB, saída de comando 20 mil
  caracteres, `maxBuffer` de 10 MB por processo filho.
- Fila serial: **1 missão por vez** para o serviço inteiro
  (`enqueueMission` encadeia numa Promise única). Isso limita dano
  concorrente — e também é o teto de escala atual.
- Ferramentas por permissão: tipo de agente sem `repo:write` perde
  write/edit/exec/git de verdade no servidor.

## 2. O que NÃO existe (limite honesto)

- **Não há container/VM por cliente nem por missão.** Todos os clientes
  compartilham o mesmo processo, o mesmo sistema de arquivos do serviço e
  o mesmo usuário de sistema. Um escape de guardrail (bug, comando não
  previsto) alcança o ambiente do serviço — os guardrails são lista de
  bloqueio + confinamento de caminho, não fronteira de kernel.
- **Sem limite de CPU/memória por missão**: um comando pode consumir a CPU
  e a RAM do serviço inteiro até o timeout; no plano free isso derruba ou
  atrasa todo mundo (a fila serial já faz um cliente esperar o outro).
- **Sem limite de disco**: clone grande, artefatos e logs ocupam o disco
  efêmero compartilhado; sem cota por cliente nem limpeza garantida por
  tamanho.
- **Rede**: comandos de rede do agente são bloqueados por guardrail, mas
  não há firewall/namespace de rede — o processo do agente herda a rede do
  serviço para qualquer caminho não previsto na lista de bloqueio. As
  chamadas legítimas (LLM, GitHub, Supabase, WhatsApp) saem do processo
  principal, não do shell do agente.
- **Sem isolamento de segredo por cliente no mesmo host**: chaves de LLM do
  cliente valem só para a missão e não são persistidas (provado no
  desenho), mas vivem na memória do processo compartilhado durante a
  missão.
- Disco efêmero: estado fora do Supabase some em restart/deploy.

Conclusão para venda: hoje é **piloto controlado** (clientes conhecidos,
missões revisadas, aprovação humana antes de publicar). Não vender como
"isolamento por cliente" nem para carga de terceiros não confiáveis sem a
Fase D.

## 3. Limites propostos (configuração/documentação, sem implementar)

Valores de partida para quando houver container por cliente/missão —
**proposta a validar com medição**, não compromisso:

| Recurso | Proposta inicial | Observação |
|---|---|---|
| CPU | 1 vCPU por missão (burst curto) | Missão é majoritariamente espera de LLM |
| Memória | 1 GB por missão, OOM mata só a missão | Build/teste pesado pode pedir 2 GB por plano |
| Disco | 2 GB por workdir, limpeza ao fim + retenção curta do patch | Clone raso quando possível |
| Rede de saída | Negada por padrão; allowlist por conector aprovado | LLM/GitHub saem pelo processo principal ou proxy |
| Tempo | Manter 120s/comando e teto de missão por plano | Já configurável por env hoje |
| Processos | `pids` limitado (ex.: 256), sem root, `no-new-privileges` | Evita fork bomb |
| Concorrência | 1 missão/cliente no piloto; fila por org com teto global | Substitui a fila serial única |
| Logs/saída | Manter tetos atuais de leitura/saída | Já existem |

Configuração que já pode ser feita **sem código novo** (operador):
`EXEC_TIMEOUT_MS`, `MISSION_TIMEOUT_MS` e `MAX_AGENT_STEPS` por ambiente;
plano do Render dimensionado para a fila serial atual. Todo o resto da
tabela exige a implementação da §4.

## 4. Checklist — container por cliente (Fase D)

- [ ] Decisão do Bruno: isolamento exigido já para o primeiro cliente
      pagante ou piloto controlado no sandbox atual (decisão nº 3 do plano).
- [ ] Modelo: container efêmero **por missão** (preferível) ou por cliente
      com workdirs separados; imagem mínima versionada (Node/Python/git),
      sem segredos na imagem.
- [ ] Montagem: só o workdir da missão, `HOME` tmpfs, raiz somente leitura,
      usuário sem privilégio, capabilities removidas.
- [ ] Limites cgroups de CPU/memória/pids/disco conforme §3, com erro claro
      na missão quando estourar (não derrubar o serviço).
- [ ] Rede: namespace sem saída por padrão; saída só via proxy/allowlist
      para destinos aprovados do workspace; DNS controlado.
- [ ] Segredos: nenhum no container; chave LLM do cliente continua só no
      processo principal (ou injetada por missão com vida curta, se o
      desenho mudar — decisão registrada).
- [ ] Ciclo de vida: criar → clonar → executar com timeout → coletar
      patch/relatório → destruir; resíduo zero entre clientes.
- [ ] Fila por org com teto de concorrência global e justiça entre
      clientes (um cliente não monopoliza).
- [ ] Observabilidade por missão: consumo de CPU/memória/tempo, motivo de
      morte (timeout/OOM/limite), sem vazar conteúdo de outro cliente.
- [ ] Testes de escape: symlink, caminho absoluto, rede, leitura de
      `/proc`, fork bomb, disco cheio — provados antes de anunciar.
- [ ] Custo por missão medido para precificar (antes do gateway, Fase E).
- [ ] Texto comercial revisado: só anunciar "isolamento por cliente"
      depois dos testes de escape verdes.
