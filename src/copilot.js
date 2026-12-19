// Copiloto de personas do Strata AI: o usuário descreve o que precisa
// (nicho, habilidade, formação, objetivo) e o copiloto SUGERE um tipo
// de agente completo para revisão humana. Nada é criado aqui — salvar
// continua sendo o CRUD normal, com confirmação do usuário.
//
// Guardrails (regras de segurança da Clyro):
//  - saída do LLM é dado bruto não confiável: JSON parseado e validado
//    por schema, tamanhos limitados, ferramentas/permissões só das
//    listas permitidas (o resto é descartado, nunca executado);
//  - permissões sugeridas nunca acima do que o usuário pode conceder
//    (privilégio mínimo: interseção com o teto do solicitante);
//  - a chave do provedor nunca aparece na resposta nem em log.

import { chat } from './llm.js';
import { parseAction } from './agent.js';
import {
  AGENT_PERMISSIONS, AGENT_TOOLS, effectiveTools, validateAgentTypeInput,
} from './strata-state.js';

export const COPILOT_PROVIDERS = ['', 'groq', 'gemini', 'openrouter', 'openai', 'anthropic', 'xai'];

export function validateCopilotBrief(input) {
  if (!input || typeof input !== 'object') throw new Error('Descreva o que você precisa do agente.');
  const field = (key, max) => {
    const v = typeof input[key] === 'string' ? input[key].trim() : '';
    if (v.length > max) throw new Error(`Campo ${key} longo demais (máx. ${max}).`);
    return v;
  };
  const brief = {
    niche: field('niche', 200),
    skills: field('skills', 500),
    background: field('background', 500),
    goal: field('goal', 1000),
  };
  if (!brief.niche && !brief.skills && !brief.background && !brief.goal) {
    throw new Error('Descreva o nicho, a habilidade, a formação ou o objetivo do agente.');
  }
  return brief;
}

// Valida/normaliza a sugestão bruta do LLM. Lança Error se inutilizável.
// grantablePermissions = teto do solicitante (privilégio mínimo).
export function validatePersonaSuggestion(raw, grantablePermissions) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('O copiloto não entregou uma sugestão válida. Tente descrever de outro jeito.');
  }
  const grantable = new Set(
    (grantablePermissions || []).filter((p) => AGENT_PERMISSIONS.includes(p)),
  );
  const permissions = [...new Set(
    (Array.isArray(raw.permissions) ? raw.permissions : [])
      .map((p) => String(p).trim())
      .filter((p) => grantable.has(p)),
  )];
  // Leitura do repo é o mínimo para qualquer agente útil; só entra se o
  // solicitante pode conceder.
  if (!permissions.length && grantable.has('repo:read')) permissions.push('repo:read');
  const declaredTools = [...new Set(
    (Array.isArray(raw.tools) ? raw.tools : [])
      .map((t) => String(t).trim())
      .filter((t) => AGENT_TOOLS.includes(t)),
  )];
  // Privilégio mínimo de verdade: ferramenta sugerida só fica se as
  // permissões da persona a sustentam. Persona sem repo:write não
  // recebe write_file/edit_file/exec/git; sem repo nenhum, nenhuma
  // ferramenta de repo (ex.: atendimento só com messages:send).
  const tools = effectiveTools({ tools: declaredTools, permissions });
  const skills = [...new Set(
    (Array.isArray(raw.skills) ? raw.skills : [])
      .map((s) => String(s).trim().slice(0, 80))
      .filter(Boolean),
  )].slice(0, 12);
  const provider = String(raw.provider || '').trim().toLowerCase();
  const candidate = {
    name: String(raw.name || '').trim().slice(0, 80),
    role: String(raw.role || '').trim().slice(0, 120),
    instructions: String(raw.instructions || '').trim().slice(0, 8000),
    provider: COPILOT_PROVIDERS.includes(provider) ? provider : '',
    model: String(raw.model || '').trim().slice(0, 200),
    tools, // sem ferramenta coerente, lista vazia — nunca todas
    permissions,
  };
  // Mesma validação do CRUD: o que o copiloto sugere passa pela mesma
  // porta do que o usuário digita à mão.
  const validated = validateAgentTypeInput(candidate);
  return {
    ...validated,
    skills,
    rationale: String(raw.rationale || '').trim().slice(0, 1000),
    effectiveTools: effectiveTools(validated),
  };
}

export async function suggestPersona({ llm, brief, grantablePermissions }) {
  const system = [
    'Você é o copiloto de personas do Strata AI, plataforma de agentes de IA da Clyro Labs.',
    'Sua tarefa: sugerir UM tipo de agente (persona) completo a partir da descrição do usuário.',
    'Responda APENAS com um objeto JSON, sem texto fora dele, neste formato:',
    '{"name":"nome curto da persona","role":"papel em uma frase","instructions":"instruções de sistema detalhadas em pt-BR (como o agente deve agir, limites, critério de pronto)","skills":["habilidade 1","habilidade 2"],"tools":["list_files","read_file"],"permissions":["repo:read"],"provider":"","model":"","rationale":"por que estas permissões são o mínimo necessário"}',
    `Ferramentas permitidas (só estas): ${AGENT_TOOLS.join(', ')}.`,
    `Permissões permitidas (só estas, e só as que você pode conceder): ${grantablePermissions.join(', ') || 'nenhuma'}.`,
    'PRIVILÉGIO MÍNIMO: peça só o necessário para o objetivo. Agente que só analisa/revisa recebe repo:read e ferramentas de leitura (list_files, read_file). write_file/edit_file/exec/git EXIGEM repo:write e só entram se ele precisa alterar código. Persona de atendimento/comunicação sem trabalho em repositório NÃO recebe ferramenta de repo nem repo:read/repo:write — só messages:send se o objetivo pedir. supabase/deploy só com justificativa explícita no objetivo.',
    'provider/model: sugira só se houver motivo claro (ex.: modelo forte para raciocínio); senão deixe vazio para usar o padrão da plataforma. Nunca invente chave de API.',
    'As instruções devem proibir ler .env, expor segredos e agir fora do escopo da missão.',
  ].join('\n');
  const user = [
    brief.niche ? `Nicho: ${brief.niche}` : '',
    brief.skills ? `Habilidades desejadas: ${brief.skills}` : '',
    brief.background ? `Formação/experiência de referência: ${brief.background}` : '',
    brief.goal ? `Objetivo do agente: ${brief.goal}` : '',
    'Sugira a persona completa em JSON.',
  ].filter(Boolean).join('\n');
  const text = await chat(llm, {
    system,
    messages: [{ role: 'user', content: user }],
    maxTokens: 2048,
  });
  const raw = parseAction(text);
  return validatePersonaSuggestion(raw, grantablePermissions);
}
