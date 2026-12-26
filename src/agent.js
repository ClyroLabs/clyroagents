// Loop de um agente: LLM ↔ ferramentas, até a ação `finish` ou o limite de passos.
// O agente responde SEMPRE com um único objeto JSON por mensagem.
//
// Ações:
//   {"action":"list_files","path":"."} | {"action":"read_file","path":"..."} |
//   {"action":"write_file","path":"...","content":"..."} |
//   {"action":"edit_file","path":"...","old_text":"...","new_text":"..."} |
//   {"action":"exec","command":"..."} | {"action":"git","args":["status"]} |
//   {"action":"finish","result":{...}}

import { chat } from './llm.js';
import { createTools } from './tools.js';
import { emptyUsage, addUsage } from './usage.js';

const TOOL_LINES = {
  list_files: '  {"action":"list_files","path":"."}',
  read_file: '  {"action":"read_file","path":"caminho/relativo/do/arquivo"}',
  write_file: '  {"action":"write_file","path":"caminho/relativo/do/arquivo","content":"conteúdo completo"}',
  edit_file: '  {"action":"edit_file","path":"caminho/relativo/do/arquivo","old_text":"trecho exato","new_text":"novo trecho"}',
  exec: '  {"action":"exec","command":"comando de shell dentro do repositório"}',
  git: '  {"action":"git","args":["status"]}',
};

// Instruções só com as ferramentas permitidas ao agente: ferramenta
// negada pela permissão do tipo nem é anunciada — e, se o modelo
// tentar mesmo assim, o servidor nega em createTools.
export function toolInstructions(allowedTools = null) {
  const names = Object.keys(TOOL_LINES)
    .filter((name) => !Array.isArray(allowedTools) || allowedTools.includes(name));
  return `
Você usa ferramentas respondendo APENAS com um objeto JSON por mensagem, sem texto fora do JSON.
Formato das ações (uma por mensagem):
${names.map((name) => TOOL_LINES[name]).join('\n')}
  {"action":"finish","result":{...resultado final em JSON...}}
Regras de uso:
- NUNCA emita chamadas de ferramenta nativas (tool calls, functions.*, repo_browser.*): nenhuma ferramenta está declarada. A única forma de agir é o objeto JSON de texto acima.
- Todos os caminhos são relativos à raiz do repositório. Nunca use caminhos absolutos.
- Leia os arquivos relevantes antes de mudar qualquer coisa.
- Nunca tente ler, listar ou escrever arquivos .env / .env.local, nem relatórios trivy_report*.txt — eles são bloqueados.
- Nunca escreva valores de segredos, chaves ou senhas em nenhum arquivo.
- Para concluir, use SEMPRE a ação finish com o resultado em JSON no formato pedido.
`.trim();
}

export const TOOL_INSTRUCTIONS = toolInstructions();

// Extrai o primeiro objeto JSON de um texto (tolera cercas ```json e texto ao redor).
export function parseAction(text) {
  if (typeof text !== 'string') return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
  const candidate = fenced ? fenced[1] : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

function compactTranscript(transcript, maxChars = 100000) {
  const total = transcript.reduce((sum, m) => sum + m.content.length, 0);
  if (total <= maxChars) return transcript;
  // Mantém a primeira mensagem (a missão) e as 6 trocas mais recentes.
  const first = transcript[0];
  const rest = transcript.slice(1);
  const keep = rest.slice(-12);
  return [first, { role: 'user', content: '[histórico antigo resumido pelo sistema para economizar contexto]' }, ...keep];
}

export async function runAgent({ llm, role, system, user, workdir, maxSteps = 50, onStep = () => {}, maxTokens = undefined, contextChars = 100000, onUsage = null, onEvent = null, allowedTools = null, deadlineAtMs = null, execTimeoutMs = undefined }) {
  const usage = { role, ...emptyUsage(), providers: [] };
  const events = [];
  const recordUsage = (u) => { addUsage(usage, u); const k = `${u.provider || '?'}/${u.model || '?'}`; if (!usage.providers.includes(k)) usage.providers.push(k); if (onUsage) onUsage({ role, ...u }); };
  const recordEvent = (e) => { const ev = { role, ...e }; events.push(ev); if (onEvent) onEvent(ev); };
  const tools = createTools(workdir, allowedTools, { execTimeoutMs });
  const systemPrompt = `${system}\n\n${toolInstructions(allowedTools)}`;
  let transcript = [{ role: 'user', content: user }];

  for (let step = 1; step <= maxSteps; step += 1) {
    // Teto de tempo da missão: checado entre passos (não mata chamada
    // em andamento, mas nenhum passo novo começa depois do limite).
    if (deadlineAtMs && Date.now() >= deadlineAtMs) {
      recordEvent({ type: 'mission_timeout', at: new Date().toISOString() });
      return {
        result: null, steps: step - 1, finished: false, usage, events,
        error: 'Limite de tempo da missão atingido (MISSION_TIMEOUT_MS); trabalho parcial preservado para revisão.',
      };
    }
    const text = await chat(llm, {
      system: systemPrompt,
      messages: compactTranscript(transcript, contextChars),
      maxTokens,
      onUsage: recordUsage,
      onEvent: recordEvent,
    });
    const action = parseAction(text);
    if (!action || typeof action.action !== 'string') {
      recordEvent({ type: 'invalid_json', at: new Date().toISOString() });
      transcript.push({ role: 'assistant', content: text });
      transcript.push({
        role: 'user',
        content: 'Sua resposta não veio como um objeto JSON válido. Responda APENAS com um objeto JSON de ação.',
      });
      continue;
    }
    if (action.action === 'finish') {
      return { result: action.result ?? {}, steps: step, finished: true, usage, events };
    }
    const tool = tools[action.action];
    if (!tool) {
      transcript.push({ role: 'assistant', content: text });
      transcript.push({
        role: 'user',
        content: `Ação desconhecida ou não permitida para este agente: ${action.action}. Ações válidas: ${(Array.isArray(allowedTools) ? allowedTools : Object.keys(TOOL_LINES)).join(', ')}, finish.`,
      });
      continue;
    }
    onStep({ role, step, action: action.action, args: action });
    const outcome = await tool(action).catch((err) => ({ ok: false, error: String(err?.message || err) }));
    transcript.push({ role: 'assistant', content: text });
    transcript.push({
      role: 'user',
      content: outcome.ok
        ? `Resultado de ${action.action}:\n${outcome.output || '(sem saída)'}`
        : `ERRO em ${action.action}: ${outcome.error}\nCorrija e tente de outra forma, ou conclua com finish informando o bloqueio.`,
    });
  }

  return {
    result: null,
    steps: maxSteps,
    finished: false,
    usage, events,
    error: `Limite de ${maxSteps} passos atingido sem concluir (ação finish não recebida).`,
  };
}
