# Regras de automação de missões — Strata AI

A partir desta versão, aprovar, desaprovar, revisar, redisparar e arquivar
missões é trabalho da automação, não do usuário missão a missão. O humano
só entra quando a intervenção realmente precisa ser humana. As regras são
editáveis no painel, em **Automação** (só Master ou quem tem
`permissions:manage`), e toda decisão automática fica registrada na missão
e na auditoria do workspace, com o motivo.

## O que a automação faz sozinha

1. **Revisão e publicação automática.** Missão concluída com sucesso, com
   a verificação do Revisor/QA aprovada e dentro dos critérios de
   escopo/segurança, é aprovada, publicada (push no GitHub) e arquivada —
   sem clique. É o padrão para toda missão.
2. **Deploy automático de ferramenta e treinamento.** Missão ligada à
   construção de ferramenta (front/back) ou a treinamento QuantumX,
   além de publicar, deploya automaticamente no destino configurado do
   projeto (Vercel ou Render, conforme a regra `deployTarget`; no Render,
   o serviço vem do mapa `RENDER_SERVICES`). No QuantumX, publicam-se os
   resultados/relatório do treinamento e deploya-se o artefato publicável.
   A categoria é detectada pela missão/repo/arquivos alterados, com os
   sinais registrados na decisão auditada, e pode ser desligada por
   categoria no painel. Missão de outra categoria publica sem deploy.
   Falha ou impossibilidade de deploy (sem token/serviço mapeado) vai
   para a fila de atenção com o motivo — sem loop de redisparo.
3. **Redisparo com motivo.** Missão falhada ou reprovada na verificação,
   sem gargalo humano, é redisparada com o motivo da reprovação no texto,
   para o time corrigir sem repetir o erro. A missão original é arquivada
   e aponta para a nova tentativa. Como as chaves de LLM do cliente nunca
   são persistidas, o redisparo usa o motor da plataforma.
4. **Arquivamento automático.** Publicada/rejeitada arquiva na hora;
   encerrada já decidida ou escalada sai da lista após o prazo configurado
   (padrão: 7 dias). Missão pendente de decisão nunca some sozinha.
5. **Corte anti-desperdício.** No máximo **2 tentativas por missão por
   dia** (configurável). Estourou, a automação aborta, marca como pendente
   de revisão humana e para de gastar tokens. Orçamento de tokens por
   missão e por dia também é configurável: estourou, não redispara, não
   publica sozinha e missão nova do dia é cortada na criação.

## Critérios para publicar sozinha (todos obrigatórios)

- Verificação do Revisor/QA aprovada (pode ser desligado nas regras, não
  é o recomendado).
- Até o teto de arquivos alterados (padrão: 30) e de linhas de diff
  (padrão: 2.000). Mudança maior é escopo grande: revisão humana.
- Nenhum caminho sensível tocado: `.env`/credencial/segredo, migração ou
  pasta de banco (`migrations/`, `supabase/`), autenticação/segurança,
  pagamento e CI (`.github/workflows/`).
- Nenhum padrão de segredo no diff ou no relatório.
- A missão não pede envio a terceiro (e-mail, WhatsApp, SMS): nada sai
  para terceiros sem o sim explícito do responsável.
- Dentro do orçamento de tokens da missão e do dia.

## Quando escala para humano (fila de atenção)

- Acesso que os agentes não têm: permissão negada, credencial inválida/
  expirada, passkey/código de verificação, limite ou quota do provedor.
  Nesse caso **não redispara** — seria desperdício de tokens.
- Avanço além de limite pré-estabelecido: escopo grande, caminho sensível,
  segredo detectado, envio a terceiro, orçamento estourado.
- Gargalo insolúvel pelos agentes: verificação reprovada sem caminho de
  reparo, tentativas do dia esgotadas, publicação automática que falhou.

A escalação entra na **Fila de atenção** (painel → Automação) com o motivo
claro e, se o WhatsApp estiver configurado no servidor, avisa o
responsável. Só o que precisa de humano gera aviso.

## Garantias (Zero Trust)

- A automação nunca amplia permissão de agente ou usuário, nunca concede
  acesso, nunca envia mensagem a terceiro e nunca lê ou expõe segredo.
- Regras são validadas no servidor (tipos e faixas); entrada do painel é
  dado não confiável.
- Missão antiga pendente **não** publica sozinha quando o serviço sobe: a
  varredura periódica só arquiva encerrada antiga já decidida/escalada.
  Para avaliar as pendentes existentes, use **Executar automação agora**
  no painel — decisão sua, com o resultado de cada uma na tela.
- Cada decisão (publicar, redisparar, arquivar, escalar) é auditada com
  motivo e com as checagens que a sustentaram.

## O que continua humano

- Conceder acesso/credencial e resolver limite de provedor.
- Aprovar mudança sensível, grande ou fora do orçamento.
- Qualquer envio a terceiro e qualquer decisão de negócio.
- Ligar/desligar automações e ajustar limites no painel.
