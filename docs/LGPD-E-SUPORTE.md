# LGPD e suporte — rascunho operacional

Data: 26/12/2026.

> **RASCUNHO OPERACIONAL — NÃO É DOCUMENTO LEGAL FINAL.** Este texto
> organiza o que o sistema faz hoje e o que falta decidir, para servir de
> base a termos/política de privacidade validados por advogado. Não
> publicar como política, não citar como conformidade LGPD e não prometer
> direitos/prazos a cliente a partir daqui sem validação jurídica.

## 1. Dados tratados (a partir do código/docs — sem inventar)

| Categoria | Onde aparece | Observação |
|---|---|---|
| Conta do painel: e-mail, nome/perfil, organização, papel (Master/operador) | Supabase do painel (`organizations`, `organization_members`, `user_profiles`) | Login e permissões por workspace |
| Permissões por usuário e tipos de agente (nome, papel, instruções) | Estado do Strata (espelho hoje; tabelas RLS preparadas) | Instruções podem conter texto livre do cliente |
| Missões: texto da missão, repo URL, relatórios, diffs/patches, arquivos de referência, memórias de projeto | `panel_missions` + disco efêmero do serviço | Podem conter código e dados do cliente; referência até 5 arquivos/25 MB por missão |
| Chaves de API de integração | Só **hash** + prefixo, escopos, último uso, logs de API (IP, rota, status) | Valor da chave nunca guardado |
| Auditoria | Ação, alvo, detalhe curto, ator (e-mail/tipo), data | Teto de 500 entradas por org (rotação) |
| Logs de API | Chave, método, rota, status, IP, duração | Teto de 200 por org (rotação) |
| Automação de negócios | Conectores/gatilhos (config sem segredo — servidor rejeita campo tipo token/senha), ações propostas e decisões de aprovação | Payload pode conter dados de terceiros (lead/cliente do cliente) — ver §5 |
| Configurações do workspace | Provedor/modelo LLM, tetos, retenção configurada | `retentionDays` existe como configuração; aplicação automática não provada |
| Chave LLM do cliente | Só em memória, por missão | Não persistida (nem missão, nem Supabase, nem log) |
| Notificação WhatsApp | Número de destino fixo no servidor, título/resumo do aviso | Destino é o dono, não leads |
| Assinatura/plano | `subscriptions` no painel; gateway **não ligado** (Fase E) | Sem dado de cartão no sistema hoje |

## 2. Subprocessadores conhecidos (do código/docs)

Só os que o código realmente chama. **Não é lista jurídica completa** —
contratos, região de hospedagem e DPA de cada um são verificação pendente.

| Serviço | Uso provado no código | Dado que sai |
|---|---|---|
| Render | Hospeda o backend | Tudo que o backend processa |
| Supabase | Banco do painel + missões + estado | Conta, missões, estado |
| Provedor de LLM configurado (Groq/Gemini/OpenRouter/OpenAI/Anthropic/xAI ou custom) | Execução dos agentes | Texto da missão, trechos do repo, instruções |
| GitHub | Clone/push após aprovação | Código do repo |
| Vercel / Render (deploy) | Deploy após aprovação, se configurado | Código/artefato |
| Meta/WhatsApp Cloud API (`graph.facebook.com`) | Aviso ao dono | Número destino + título/resumo |
| Vercel (painel) e provedores de conexão do painel (ex.: Lovable) | Conforme configuração do workspace | A confirmar no inventário do painel |

Pendência: inventário formal com finalidade, base legal, transferência
internacional e DPA de cada um — validação jurídica.

## 3. Retenção, exportação, exclusão — existe × falta

**Já existe (provado):**

- Rotação de auditoria (500/org), logs de API (200/org) e ações de negócio
  (500/org) — retenção por quantidade, não por prazo.
- Arquivar missão (sai da lista ativa; não é exclusão de dados).
- Revogar chave de API (hash permanece para auditoria; chave para de valer).
- Configuração `retentionDays` por workspace (campo existe; **não** há
  prova de rotina que apague por prazo).
- Segredo fora de configuração: servidor rejeita token/senha em
  conector/payload; chave LLM do cliente não é persistida.

**Falta (não prometer ao cliente):**

- Exportação dos dados do workspace (missões, agentes, configurações) em
  formato portátil — não há rota/fluxo provado.
- Exclusão de conta/workspace e de dados pessoais a pedido, com prazo e
  registro — não há fluxo provado; apagar org exige procedimento manual
  ainda não documentado/testado (inclui espelho/tabelas, missões, backups).
- Rotina de retenção por prazo aplicada (missões, referências, auditoria)
  e política de backup/expurgo.
- Registro de consentimento/aceite com versão dos termos (ver §4).
- Canal e procedimento para direitos do titular (acesso, correção,
  exclusão, portabilidade) com prazo de resposta.

## 4. Aceite no cadastro — pendência

Hoje há links externos no rodapé (plano, Fase D); **não há aceite registrado
no cadastro**. Pendente, com decisão do Bruno + validação jurídica:

- [ ] Termos de uso e política de privacidade finais (advogado).
- [ ] Checkbox/aceite no cadastro gravando quem, quando e qual versão.
- [ ] Reaceite quando os termos mudarem de forma relevante.
- [ ] DPA/modelo para cliente que trata dado de terceiros na automação.

## 5. Automação de negócios e dado de terceiro

Conectores/gatilhos/ações podem envolver dados de clientes/leads do
próprio cliente (ex.: follow-up comercial, lembrete de cobrança). Hoje
**nada é enviado** (aprovar não envia; sem executor provado) — mas payload
de ação proposta já pode conter dado pessoal. Antes do primeiro executor
(Fase C): definir papel (controlador/operador), base legal do cliente,
minimização no payload e retenção das ações decididas. Validação jurídica.

## 6. Suporte — decisão do Bruno

Inexistente na UI hoje. Decidir e só então publicar:

- [ ] Canal oficial (e-mail, WhatsApp, formulário no painel) e horário.
- [ ] SLA por plano (primeira resposta/resolução) — não prometer antes de
      ter operação para cumprir.
- [ ] FAQ/base de ajuda e página de status (observabilidade interna já
      existe: `/health`, `/observability` só Master).
- [ ] Como o cliente pede exportação/exclusão enquanto não há fluxo
      automático (procedimento manual assistido, com prazo interno).

## 7. DPO/encarregado — decisão do Bruno

- [ ] Nomear encarregado (DPO) ou registrar a avaliação de dispensa
      aplicável, com validação jurídica.
- [ ] Publicar canal de contato do encarregado quando nomeado.
- [ ] Responsável interno por incidentes e comunicação (ANPD/titulares)
      em caso de vazamento — procedimento a escrever e testar.

## 8. Resumo das decisões do Bruno

1. Validar juridicamente termos/política/DPA e nomear DPO (ou dispensa).
2. Prazos de retenção por categoria e se `retentionDays` vira rotina real.
3. Canal/SLA de suporte por plano.
4. Prioridade de exportação/exclusão automática vs. procedimento manual
   assistido no piloto.
