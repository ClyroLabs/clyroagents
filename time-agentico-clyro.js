export const meta = { name: "time-agentico-clyro", description: "Time agêntico da Clyro Labs: missões de programação com arquiteto, implementadores em paralelo, revisor e reparo. Regras (Bruno, 10/12/2026): sem ler .env; Supabase e Vercel liberados dentro do escopo, com revisão e teste; fora do escopo passa pelo Bruno.", phases: [{ name: "inspect", title: "Arquiteto planeja a missão" }, { name: "implement", title: "Implementação em paralelo" }, { name: "verify", title: "Verificação e reparo" }, { name: "report", title: "Entrega" }] };

const inputs = args ?? {};
const mission = inputs.mission || "Etapa 5 — API clínica (Clyro Med)";
const repo = "workspace/clyro-med/clyro-med-unificada";
const rules = "REGRAS DO TIME (definidas pelo Bruno em 10/12/2026):\n- Supabase: o time pode ler, editar e gravar, e aprovar mudanças em produção, DESDE QUE não altere nem viole dados sensíveis (documentos pessoais, senhas ou dados sem autorização). Acesso a dados sensíveis só com aprovação do Bruno antes.\n- Vercel: o time pode fazer deploys depois que o código for revisado pelo Revisor/QA e testado. Sem revisão e teste, sem deploy.\n- Fora do escopo: qualquer acesso ou decisão fora do escopo da missão precisa passar pelo Bruno antes.\n- No resto, automatizar ao máximo: não esperar o Bruno para o que está dentro do escopo.\n- NUNCA ler arquivos .env ou .env.local em lugar nenhum, nem trivy_report*.txt (contêm fragmentos de segredos). Acesso ao Supabase só por via provisionada (conector ou credencial no cofre seguro) — nunca caçando chaves em arquivos.\n- NUNCA reproduzir valores de segredos. SEGREDOS.md é só lista, sem valores.\n- GitHub: pushes só como snapshot para a main, depois da aprovação do Revisor/QA e com a aprovação do Bruno (cartão).\n- Fazer commits locais com mensagens claras ao final do seu trabalho.\n- Escrever em pt-BR nos relatórios e mensagens de commit.";

phase("inspect");
const plan = await agent(
  "Você é o Arquiteto do time agêntico da Clyro. Missão: " + mission + ".\n" +
  "Repositório: ~/" + repo + "/. Leia ETAPA4.md (resultado da Etapa 4), ETAPA3.md §7 (pontos de integração da API clínica) e §8 (o que continua scaffold/mock), e SEGREDOS.md. Não aplicar nada no Supabase live além do que a missão pedir e dentro das regras do time.\n" +
  rules + "\n" +
  "Produza a lista concreta de tarefas da missão, dividida em 3 trilhas: (1) API clínica FastAPI, (2) Storage e biometria, (3) cliente API no frontend. Para cada tarefa: título, arquivos envolvidos e critério de pronto. Retorne JSON.",
  { key: "inspect-1", label: "Arquiteto: planejar missão", timeoutMs: 1200000, schema: { type: "object", properties: { tasks: { type: "array", items: { type: "object", properties: { id: { type: "string" }, title: { type: "string" }, track: { type: "string" }, files: { type: "array", items: { type: "string" } }, done_when: { type: "string" } }, required: ["id", "title", "track"] } }, notes: { type: "string" } }, required: ["tasks"] } }
);
log("Plano pronto: " + plan.tasks.length + " tarefas.");

phase("implement");
const planText = JSON.stringify(plan);
const workerSchema = { type: "object", properties: { files_changed: { type: "array", items: { type: "string" } }, summary: { type: "string" }, blockers: { type: "array", items: { type: "string" } } }, required: ["files_changed", "summary"] };

const results = await parallel([
  () => agent(
    "Você é o Engenheiro de Plataforma do time agêntico da Clyro. Trilha: API clínica FastAPI. Missão: " + mission + ".\n" +
    "Repositório: ~/" + repo + "/. Plano do Arquiteto: " + planText + "\n" +
    rules + "\n" +
    "Tarefas: ligar os 8 módulos de endpoints criados na Etapa 3 (auth, biometrics, diagnostics, quantum, health, data_portal, compliance, appointments) aos serviços reais (clinical_graph, GeminiService, Supabase); exigir JWT via deps.get_current_user nas rotas protegidas; criar o proxy do Gemini no backend para a chave não ir para o bundle do Angular; plugar os guardrails padrão aiJson do intelscandoc ANTES de cada chamada ao gemini_service (rate limit via ai_calls_last_minute, bloqueio de injeção, mascaramento de PII, DLP de saída, abstenção, telemetria em ai_runs — tabela criada na Etapa 4). Trabalhe dentro das regras do time, com testes quando a missão pedir. Documentar em ETAPA5.md o que foi implementado, onde, e o que falta. Retorne JSON.",
    { key: "impl-api-1", label: "Plataforma: API clínica", timeoutMs: 3600000, schema: workerSchema }
  ),
  () => agent(
    "Você é o Engenheiro de Dados do time agêntico da Clyro. Trilha: Storage e biometria. Missão: " + mission + ".\n" +
    "Repositório: ~/" + repo + "/. Plano do Arquiteto: " + planText + "\n" +
    rules + "\n" +
    "Tarefas: implementar o upload de avatar no Supabase Storage (pendente desde a Etapa 4) e os pontos de integração da verificação de biometria/liveness na API (o campo biometric_verified começa false e a verificação no cadastro hoje é mock); ligar o fluxo ao endpoint de biometria e ao schema unificado da Etapa 4. Não portar domínio urbano/cartorial do intelscandoc. Aplicar no Supabase live só se a missão pedir e dentro das regras do time; caso contrário, apenas escrever o código e documentar os passos em ETAPA5.md. Retorne JSON.",
    { key: "impl-storage-1", label: "Dados: Storage e biometria", timeoutMs: 3600000, schema: workerSchema }
  ),
  () => agent(
    "Você é o Engenheiro Frontend do time agêntico da Clyro. Trilha: cliente API no frontend. Missão: " + mission + ".\n" +
    "Repositório: ~/" + repo + "/. Plano do Arquiteto: " + planText + "\n" +
    rules + "\n" +
    "Tarefas: criar o módulo cliente da API (Next.js em frontend/src/lib/api e equivalente no Angular) que anexa Authorization: Bearer <jwt> em cada chamada ao FastAPI, usando a sessão do Supabase; fazer o Angular parar de chamar o Gemini direto e passar a usar o proxy do backend (a chave não pode ir para o bundle). Não quebrar fluxos existentes. Documentar em ETAPA5.md. Retorne JSON.",
    { key: "impl-frontend-1", label: "Frontend: cliente API", timeoutMs: 3600000, schema: workerSchema }
  ),
], { concurrency: 3 });

const verifierSchema = { type: "object", properties: { passed: { type: "boolean" }, retryable: { type: "boolean" }, feedback: { type: "string" }, blockers: { type: "array", items: { type: "string" } } }, required: ["passed", "feedback"] };

phase("verify");
let verification = await agent(
  "Você é o Revisor/QA do time agêntico da Clyro. Verificação: revisar arquivos, commits e, quando houver, os testes feitos. Confira que tudo ficou dentro do escopo e das regras do time.\n" +
  "Repositório: ~/" + repo + "/. Resultados da implementação: " + JSON.stringify(results) + "\n" +
  rules + "\n" +
  "Verifique: (1) os endpoints estão ligados aos serviços reais e as rotas protegidas exigem JWT; (2) os guardrails aiJson estão plugados antes das chamadas ao gemini_service; (3) nenhuma chave do Gemini ou segredo aparece no bundle do frontend ou nos arquivos; (4) nenhum .env foi lido ou alterado; (5) o upload de avatar no Storage está implementado; (6) commits locais feitos com mensagens claras; (7) nada fora do escopo foi executado, instalado, aplicado ou deployado; nenhum dado sensível foi alterado; nenhum deploy na Vercel (esta etapa não é etapa de deploy). Retorne JSON com passed, retryable, feedback e blockers.",
  { key: "verify-1", label: "Revisor: verificação", timeoutMs: 1800000, schema: verifierSchema }
);

if (!verification.passed && verification.retryable) {
  log("Verificação reprovou; uma rodada de reparo.");
  const repaired = await parallel([
    () => agent(
      "Você é o Engenheiro de Plataforma do time agêntico da Clyro. Reparo da API clínica. Feedback do Revisor: " + verification.feedback + "\n" +
      "Repositório: ~/" + repo + "/. " + rules + "\nCorrija apenas o apontado, dentro das regras do time. Retorne JSON.",
      { key: "repair-api-2", label: "Reparo: API clínica", timeoutMs: 3600000, schema: workerSchema }
    ),
    () => agent(
      "Você é o Engenheiro de Dados do time agêntico da Clyro. Reparo de Storage e biometria. Feedback do Revisor: " + verification.feedback + "\n" +
      "Repositório: ~/" + repo + "/. " + rules + "\nCorrija apenas o apontado, dentro das regras do time. Retorne JSON.",
      { key: "repair-storage-2", label: "Reparo: Storage e biometria", timeoutMs: 3600000, schema: workerSchema }
    ),
    () => agent(
      "Você é o Engenheiro Frontend do time agêntico da Clyro. Reparo do cliente API. Feedback do Revisor: " + verification.feedback + "\n" +
      "Repositório: ~/" + repo + "/. " + rules + "\nCorrija apenas o apontado, dentro das regras do time. Retorne JSON.",
      { key: "repair-frontend-2", label: "Reparo: cliente API", timeoutMs: 3600000, schema: workerSchema }
    ),
  ], { concurrency: 3 });
  verification = await agent(
    "Você é o Revisor/QA do time agêntico da Clyro. Segunda verificação (mesmas regras do time).\n" +
    "Repositório: ~/" + repo + "/. Reparos: " + JSON.stringify(repaired) + "\n" + rules + "\n" +
    "Verifique os mesmos 7 pontos da primeira verificação. Retorne JSON com passed, retryable, feedback e blockers.",
    { key: "verify-2", label: "Revisor: segunda verificação", timeoutMs: 1800000, schema: verifierSchema }
  );
}

phase("report");
if (!verification.passed) {
  return { __hatchWorkflowControl: "blocked", result: { blocked_reason: verification.feedback, message: "Etapa 5 não passou na verificação após as tentativas. " + verification.feedback } };
}

const allFiles = [];
for (const r of results) { if (r && r.files_changed) { for (const f of r.files_changed) { allFiles.push(f); } } }
return "Time agêntico da Clyro concluiu a missão: " + mission + ". Verificação aprovada. Arquivos criados/alterados: " + allFiles.join(", ") + ". Detalhes em " + repo + "/ETAPA5.md. Nada fora do escopo foi executado ou alterado; dados sensíveis intactos.";