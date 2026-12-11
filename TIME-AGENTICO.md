# Time Agêntico da Clyro

Criado em 10/12/2026 a pedido do Bruno — para trabalhar nas tarefas de programação da Clyro enquanto ele descansa.

## Como funciona

Workflow salvo `time-agentico-clyro`: o Arquiteto planeja a missão → 3 implementadores trabalham em paralelo → o Revisor verifica (só estático) → se reprovar, uma rodada de reparo → entrega com o resumo.

## Elenco

- **Arquiteto** — planeja a missão a partir dos docs (ETAPA*.md, análises) e divide em trilhas.
- **Engenheiro de Dados** — schema, banco, RLS.
- **Engenheiro de Plataforma** — middleware, guardrails, backend.
- **Engenheiro Frontend** — Angular / Next.js.
- **Revisor/QA** — verificação estática e veto: nada passa sem ele aprovar.

## Regras do time (definidas pelo Bruno em 10/12/2026)

- **Supabase:** o time pode ler, editar e gravar, e aprovar mudanças em produção — desde que não altere nem viole dados sensíveis (documentos pessoais, senhas ou dados sem autorização). Acesso a dados sensíveis só com aprovação do Bruno antes.
- **Vercel:** o time pode fazer deploys depois que o código for revisado pelo Revisor/QA e testado. Sem revisão e teste, sem deploy.
- **Publicação (decisão do Bruno, 11/12/2026):** o time deve publicar a Clyro Med na Vercel assim que tudo estiver concluído — ao fim das etapas, após revisão do Revisor/QA e testes, sem esperar outra ordem. Pré-requisitos: recriar/religar o projeto `clyromed` na Vercel (não existe na conta conectada — 404 em 10/12/2026), definir o alvo (Next.js, pelo padrão decidido), cadastrar as variáveis de ambiente e girar os segredos vazados antes de publicar com dados reais.
- **Fora do escopo:** qualquer acesso ou decisão fora do escopo da missão precisa passar pelo Bruno antes.
- **No resto, automatizar ao máximo:** não esperar o Bruno para o que está dentro do escopo.
- **Nunca ler** arquivos `.env` / `.env.local` nem `trivy_report*.txt`. Acesso ao Supabase só por via provisionada (conector ou credencial no cofre seguro) — nunca caçando chaves em arquivos.
- **Nunca reproduzir** valores de segredos.
- **GitHub:** pushes só como snapshot para a `main`, depois da aprovação do Revisor/QA e com a aprovação do Bruno (cartão), como no primeiro push.
- Commits locais com mensagens claras ao final do trabalho.

## Padrão técnico decidido (Bruno, 10/12/2026)

- Esqueleto web: **Next.js**. Backend/API: **FastAPI (Python)**. Banco: **Supabase** único com RLS.
- Angular é doador de componentes, não esqueleto. Tema: escuro **"Cyber Neural"**.
- O stack da Constituição (Flutter, Node.js/Rust) foi descartado pelo Bruno — não usar como padrão. O Lyro segue em Node no Render porque já está construído e em produção, não como prescrição para o novo.

## Base de conhecimento

- Fonte única de verdade: `~/workspace/base-de-conhecimento-clyro/` (README + um arquivo por tema + `indice.json` com 163 chunks para o futuro RAG).
- Toda missão consulta a base antes de decidir — e atualiza a base quando um fato mudar.

## Missões

1. **Etapa 4 (Clyro Med)** — lançada em 10/12/2026 à noite: schema unificado + middleware/guardrails + correção Angular (`'User'` vs `'users'`). Status: concluída em 10/12/2026, verificação aprovada, push no GitHub (snapshot `bfb5cf4`).
2. **Etapa 5 (Clyro Med) — API clínica** — lançada em 11/12/2026: ligar os 8 endpoints FastAPI aos serviços reais, JWT nas rotas protegidas, proxy do Gemini no backend, guardrails aiJson antes de cada chamada ao `gemini_service`, upload de avatar no Supabase Storage e módulo cliente da API no frontend. Status: em andamento.

## Como lançar outra missão ou pausar

É só dizer no chat: "time, a próxima missão é X" ou "pausa o time". O time trabalha sozinho dentro do escopo e das regras acima; só o que for fora do escopo volta para o Bruno decidir.
