# Guia do cliente — automação com aprovação humana

Bem-vindo! Este guia explica, em linguagem simples, como funciona a
automação de negócios do Strata: o que você configura, o que o agente
prepara e onde **você** decide.

> **O mais importante, logo de cara:** hoje, aprovar uma ação **não envia
> nada** para ninguém. A aprovação registra a sua decisão e a ação fica
> aguardando o canal de envio ser ligado e provado. Nenhuma mensagem,
> e-mail ou cobrança sai sem esse canal — e, quando ele existir, só sai o
> que você aprovou.

## 1. As quatro peças

### Conector
É o canal ou sistema envolvido: WhatsApp, e-mail, CRM, planilha, ERP,
webhook ou calendário. Você cadastra o conector com um nome e as
configurações dele.

- Conector nasce **desligado** e com **aprovação humana obrigatória**.
- **Nunca cole senha, token ou chave** na configuração do conector — o
  sistema recusa esse tipo de campo, de propósito. Credencial fica em
  cofre próprio, fora da configuração.

### Gatilho
É o que faz o agente preparar algo:

- **Manual** — você pede quando quiser.
- **Evento** — algo aconteceu (ex.: novo lead, nova mensagem recebida).
- **Agenda** — horário recorrente (ex.: dias úteis às 9h, segunda às 8h).
- **Webhook** — outro sistema avisa o Strata.

O gatilho guarda as **instruções**: o que o agente deve ler, preparar e
propor. Gatilho desligado não prepara nada.

### Template
É um modelo pronto por caso de uso. Ao usar um template, o sistema cria o
conector e o gatilho para você — **desligados** e com aprovação
obrigatória. Template nunca liga envio sozinho; você revisa e liga quando
quiser.

Templates atuais:

| Caso de uso | O que o agente prepara |
|---|---|
| Atendimento WhatsApp | Rascunho de resposta para você aprovar |
| Follow-up comercial | Resumo do lead e primeira abordagem para aprovar |
| Lembrete de cobrança | Lembretes de vencimento para revisar um a um |
| Relatório em planilha | Resumo da semana para conferir antes de gravar |

### Ação e aprovação
Quando o gatilho atua, o agente **propõe uma ação** (enviar mensagem,
atualizar CRM, gravar na planilha etc.). A ação nasce **pendente de
aprovação** e aparece na sua fila. Você pode:

- **Aprovar** — registra seu "sim". A ação muda para "aprovada, aguardando
  executor" e **nada é enviado ainda** (ver o aviso no topo).
- **Rejeitar** — a ação é descartada, com seu registro.
- **Cancelar** — encerra a proposta sem decisão de mérito.

Decisão não se reabre: aprovou ou rejeitou, fica registrado quem decidiu,
quando e com qual observação. Tudo fica na auditoria do seu workspace.

## 2. Quem pode o quê

- **Master** do workspace: configura tudo e aprova.
- Quem tem permissão de **gerenciar automação** (`business:manage`):
  cria/edita conectores, gatilhos e templates.
- Quem tem permissão de **aprovar** (`business:approve`): decide na fila.
- Operador comum **não** ganha essas permissões automaticamente — o Master
  concede pessoa a pessoa.

## 3. Configurações do workspace

Você pode definir: provedor/modelo de IA padrão, teto de tokens por missão
e por dia, tentativas por dia, retenção de dados e — o mais importante —
**aprovação obrigatória para ações externas**, que vem **ligada** por
padrão. Mesmo se desligar, sem canal de envio provado nada sai sozinho.

## 4. Passo a passo de um caso

Exemplo: lembrete de cobrança.

1. Use o template **"Lembrete de cobrança com aprovação"**.
2. Confira o conector de e-mail e o gatilho de agenda criados (desligados).
3. Ajuste as instruções: tom da mensagem, quantos dias antes do vencimento,
   o que nunca fazer.
4. Ligue o gatilho quando estiver satisfeito.
5. Na fila de aprovação, revise cada lembrete proposto: aprove, rejeite ou
   cancele, um a um.
6. Acompanhe na auditoria o histórico de propostas e decisões.

## 5. Perguntas frequentes

**Aprovei. A mensagem já foi enviada?**
Não. Hoje a aprovação só registra sua decisão; o envio depende de um canal
provado ligado pela equipe. Você será avisado quando o envio estiver ativo
— e ele só executará o que estiver aprovado.

**O agente pode enviar sem eu ver?**
Não neste desenho: ação externa nasce pendente e a aprovação obrigatória
vem ligada. Template e conector nascem desligados.

**Posso colar a senha do meu CRM/WhatsApp na configuração?**
Não — e o sistema bloqueia. Credenciais vivem em cofre/conector próprio;
a configuração guarda só ajustes não secretos.

**E se eu rejeitar por engano?**
A decisão fica registrada e não reabre. Gere uma nova proposta (novo
gatilho manual, por exemplo) e decida de novo.

**Quem vê as ações do meu workspace?**
Só as pessoas do seu workspace, conforme as permissões. Outro cliente não
vê suas ações, conectores ou auditoria.

## 6. Limites honestos de hoje

- Sem executor de envio ligado: o Strata **prepara e organiza a decisão**;
  o disparo real é a próxima etapa, canal a canal, com prova.
- As telas de conectores/gatilhos/templates/fila estão chegando ao painel;
  o núcleo já funciona e é auditado.
- Gatilho ainda não dispara missão sozinho em todos os casos — quando o
  motor estiver ligado, ele criará propostas pendentes, nunca envios
  diretos.
