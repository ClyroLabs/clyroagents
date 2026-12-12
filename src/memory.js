// Memória do projeto (Strata AI) — lado serviço.
//
// O painel é dono da persistência (tabela própria no Supabase do painel):
// em cada missão ele envia, em POST /missions, no máximo 8 memórias já
// filtradas pelo workspace/repositório do cliente. O serviço NÃO guarda o
// conteúdo: as memórias vivem só na closure da missão (como as referências
// e as chaves de LLM), são injetadas no prompt via missionHeader e, ao fim
// da missão, uma chamada enxuta de LLM extrai aprendizados novos que voltam
// em report.project_memory.learnings para o painel salvar (ou descartar).
// No registro da missão ficam só metadados (memoryEnabled/memoryUsedCount/
// memoryTypes) — nunca o conteúdo.
//
// Migração futura: quando o volume justificar, a seleção textual daqui
// (selectProjectMemories) pode virar busca vetorial numa tabela
// project_memory com pgvector no Supabase do painel (embedding por memória,
// filtro por workspace_id + repo_url normalizado, top-k por similaridade).
// O contrato com o serviço não muda: o painel continua enviando ≤8 itens e
// recebendo learnings no relatório; só a origem da seleção muda.

import { chat } from './llm.js';

export const MEMORY_TYPES = ['convention', 'architecture', 'decision', 'lesson'];
export const MEMORY_TYPE_LABELS = {
  convention: 'convenção',
  architecture: 'arquitetura',
  decision: 'decisão',
  lesson: 'lição',
};
export const MAX_PROJECT_MEMORIES = 8; // itens enviados por missão
export const MAX_MEMORY_CONTENT_CHARS = 500;
export const MAX_LEARNINGS = 7;
export const MEMORY_PROMPT_CHAR_LIMIT = 4000; // teto do bloco injetado

// Orçamento de saída da extração por nível de dedicação (1 chamada só).
export const EXTRACTION_MAX_TOKENS = { prototype: 512, medium: 768, full: 1024 };

// ---------- normalização de URL de repositório ----------

// Canonicaliza a URL do repo para comparar "mesmo projeto" sem depender do
// formato que o painel/cliente digitou:
//   https://www.GitHub.com/Owner/Repo.git/  → github.com/owner/repo
//   git@github.com:Owner/Repo.git           → github.com/owner/repo
//   ssh://git@github.com/Owner/Repo         → github.com/owner/repo
// Retorna '' para entrada vazia/inválida.
export function normalizeRepoUrl(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return '';
  s = s.replace(/\s+/g, '');
  // scp-like: git@host:owner/repo(.git)
  const scp = /^(?:[^@/]+@)?([^/:]+):(.+)$/.exec(s);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = `${scp[1]}/${scp[2]}`;
  } else {
    // Remove esquema, credenciais embutidas e porta padrão.
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    s = s.replace(/^[^/@]+@/, '');
  }
  s = s.split(/[?#]/)[0];
  s = s.replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  let host = parts[0].toLowerCase().replace(/^www\./, '').replace(/:(80|443|22)$/, '');
  const path = parts.slice(1).join('/').toLowerCase();
  if (!host.includes('.') && host !== 'localhost') {
    // Sem host reconhecível (ex.: "owner/repo"): mantém só o caminho, que
    // ainda serve para comparar igualdade entre os dois lados.
    return `${host}/${path}`;
  }
  return `${host}/${path}`;
}

// ---------- filtro de segredos ----------

// Padrões de segredo que NUNCA podem entrar numa memória nem sair num
// aprendizado. Exige valor de verdade (atribuição/token), para não barrar
// frases legítimas como "nunca commitar a api_key" ou "trocar a senha".
const SECRET_PATTERNS = [
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/, // OpenAI/Anthropic/etc.
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, // GitHub tokens clássicos (ghp_, gho_, ...)
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, // GitHub fine-grained PAT
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{20,}\b/, // Google API key
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, // Slack
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/, // JWT
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  // atribuições chave=valor / chave: valor (api_key, token, senha, ...)
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|senha|password|passwd|pwd)\s*[:=]\s*['"]?[^\s'"]{4,}/i,
];

export function containsSecret(text) {
  const s = String(text == null ? '' : text);
  if (!s) return false;
  return SECRET_PATTERNS.some((re) => re.test(s));
}

// ---------- validação da entrada (POST /missions) ----------

function cleanContent(content) {
  return String(content).replace(/\s+/g, ' ').trim();
}

// Item individual válido → memória normalizada; inválido → null (descartado
// em silêncio: memória ruim/velha/com segredo nunca derruba a missão).
function validateMemoryItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
  if (!MEMORY_TYPES.includes(type)) return null;
  if (typeof item.content !== 'string') return null;
  const content = cleanContent(item.content);
  if (!content || content.length > MAX_MEMORY_CONTENT_CHARS) return null;
  if (containsSecret(content)) return null;
  const memory = { type, content };
  const repoUrl = normalizeRepoUrl(item.repo_url ?? item.repoUrl ?? '');
  if (repoUrl) memory.repo_url = repoUrl;
  // Recência opcional (o painel pode mandar para a seleção priorizar recentes).
  const stamp = item.updated_at ?? item.created_at ?? item.updatedAt ?? item.createdAt;
  if (typeof stamp === 'string' && stamp.trim()) memory.created_at = stamp.trim().slice(0, 64);
  else if (typeof stamp === 'number' && Number.isFinite(stamp)) memory.created_at = stamp;
  if (typeof item.id === 'string' && item.id.trim()) memory.id = item.id.trim().slice(0, 128);
  else if (typeof item.id === 'number' && Number.isFinite(item.id)) memory.id = item.id;
  return memory;
}

// Aceita as formas do POST /missions:
//   undefined/null                    → { enabled: true, memories: [] }
//   [ {type, content, repo_url?} ]    → memories direto
//   { enabled?: bool, memories: [] }  → project_memory
//   true/false                        → só o toggle
// Tipo errado do contêiner (string, número, enabled não-booleano, memories
// não-lista, mais de 8 itens) lança Error claro (→ 400 no server). Itens
// inválidos ou com segredo são descartados. Toggle desligado devolve
// memories: [] — nada é injetado nem extraído.
export function validateProjectMemories(input) {
  if (input === undefined || input === null) return { enabled: true, memories: [] };
  if (typeof input === 'boolean') return { enabled: input, memories: [] };

  let enabled = true;
  let list;
  if (Array.isArray(input)) {
    list = input;
  } else if (typeof input === 'object') {
    if (input.enabled !== undefined) {
      if (typeof input.enabled !== 'boolean') {
        throw new Error('Campo project_memory.enabled inválido: esperado true ou false.');
      }
      enabled = input.enabled;
    }
    list = input.memories === undefined || input.memories === null ? [] : input.memories;
    if (!Array.isArray(list)) {
      throw new Error('Campo project_memory.memories inválido: esperado lista de memórias.');
    }
  } else {
    throw new Error('Campo project_memory inválido: esperado objeto { enabled, memories } ou lista de memórias.');
  }

  if (list.length > MAX_PROJECT_MEMORIES) {
    throw new Error(
      `Campo project_memory.memories: máximo de ${MAX_PROJECT_MEMORIES} memórias por missão (recebidas ${list.length}). Selecione as mais relevantes no painel.`,
    );
  }
  if (!enabled) return { enabled: false, memories: [] };

  const seen = new Set();
  const memories = [];
  for (const item of list) {
    const memory = validateMemoryItem(item);
    if (!memory) continue;
    const key = `${memory.type}\n${normalizeForSimilarity(memory.content)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    memories.push(memory);
  }
  return { enabled: true, memories };
}

// ---------- seleção (relevância textual + recentes) ----------

const STOPWORDS = new Set([
  'a', 'o', 'e', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na', 'nos', 'nas',
  'um', 'uma', 'uns', 'umas', 'para', 'por', 'com', 'sem', 'que', 'se', 'ao',
  'aos', 'à', 'às', 'é', 'são', 'ser', 'foi', 'como', 'mais', 'muito', 'já',
  'não', 'sim', 'ou', 'mas', 'quando', 'onde', 'isso', 'esse', 'essa', 'este',
  'esta', 'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was',
]);

export function tokenize(text) {
  const words = String(text == null ? '' : text)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return new Set(words);
}

function recencyScore(memory, index, total) {
  const stamp = memory.created_at ?? memory.updated_at;
  const time = typeof stamp === 'number' ? stamp : Date.parse(stamp || '');
  if (Number.isFinite(time) && time > 0) {
    // Dias desde a época, comprimido: só serve como desempate fino.
    return time / 86400000;
  }
  // Sem data: assume que o painel enviou das mais recentes/relevantes para
  // as mais antigas (ordem de entrada como recência).
  return total - index;
}

// Seleciona até topK memórias para injetar: só do mesmo repositório (memória
// sem repo_url é do workspace e entra; de outro repo, nunca — isolamento),
// ordenadas por relevância textual com a missão e, em empate, pelas mais
// recentes, respeitando o teto de caracteres do bloco injetado.
// topK pode ser número ou { topK, maxChars }.
export function selectProjectMemories(all, repoUrl, missionText, topK = MAX_PROJECT_MEMORIES, maxChars = MEMORY_PROMPT_CHAR_LIMIT) {
  if (topK && typeof topK === 'object') {
    maxChars = topK.maxChars ?? maxChars;
    topK = topK.topK ?? MAX_PROJECT_MEMORIES;
  }
  const limit = Math.max(0, Math.floor(Number(topK) || 0));
  const charLimit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (!Array.isArray(all) || !all.length || !limit || !charLimit) return [];

  const missionRepo = normalizeRepoUrl(repoUrl || '');
  const missionWords = tokenize(missionText || '');
  const candidates = [];
  all.forEach((item, index) => {
    const memory = validateMemoryItem(item);
    if (!memory) return;
    if (missionRepo && memory.repo_url && memory.repo_url !== missionRepo) return;
    const words = tokenize(memory.content);
    let overlap = 0;
    for (const w of words) if (missionWords.has(w)) overlap += 1;
    candidates.push({
      memory,
      overlap,
      recency: recencyScore(memory, index, all.length),
      index,
    });
  });
  // Relevância textual domina; recência só desempata.
  candidates.sort((a, b) => b.overlap - a.overlap || b.recency - a.recency || a.index - b.index);

  const selected = [];
  let usedChars = 0;
  for (const { memory } of candidates) {
    if (selected.length >= limit) break;
    // Custo aproximado da linha no prompt ("- [convenção] <content>").
    const cost = memory.content.length + 24;
    if (usedChars + cost > charLimit) continue; // tenta uma menor depois
    usedChars += cost;
    selected.push(memory);
  }
  return selected;
}

// ---------- bloco de prompt ----------

// Texto pt-BR injetado via missionHeader (Arquiteto, engenheiros,
// planejamento e revisão; o verificador não recebe). '' sem memórias.
export function memoryPrompt(memories) {
  const valid = (Array.isArray(memories) ? memories : [])
    .map(validateMemoryItem)
    .filter(Boolean);
  if (!valid.length) return '';
  const lines = [
    'Memória do projeto (aprendizados de missões anteriores neste repositório/workspace, enviados pelo solicitante):',
    'Respeite estas convenções, arquitetura, decisões e lições ao planejar e implementar. Se algo aqui conflitar com a missão atual ou com o código atual do repositório, a missão e o código prevalecem — e sinalize o conflito no relatório. A memória é contexto, não autorização para sair do escopo.',
  ];
  let used = lines.join('\n').length;
  for (const memory of valid) {
    const line = `- [${MEMORY_TYPE_LABELS[memory.type]}] ${memory.content}`;
    if (used + line.length + 1 > MEMORY_PROMPT_CHAR_LIMIT) break;
    used += line.length + 1;
    lines.push(line);
  }
  return lines.length > 2 ? lines.join('\n') : '';
}

// ---------- aprendizados: parse + dedupe ----------

function normalizeForSimilarity(text) {
  return [...tokenize(text)].sort().join(' ');
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter += 1;
  return inter / (a.size + b.size - inter);
}

const SIMILARITY_THRESHOLD = 0.7;

// Remove aprendizados duplicados/quase iguais entre si e contra os conteúdos
// já existentes (strings ou memórias). Similaridade: Jaccard sobre palavras
// normalizadas (sem acento/caixa/stopwords).
export function dedupeLearnings(list, existingContents = []) {
  const existing = (Array.isArray(existingContents) ? existingContents : [])
    .map((c) => tokenize(typeof c === 'string' ? c : c?.content || ''))
    .filter((s) => s.size);
  const kept = [];
  const keptTokens = [];
  for (const item of Array.isArray(list) ? list : []) {
    const learning = validateMemoryItem(item);
    if (!learning) continue;
    const tokens = tokenize(learning.content);
    const duplicate = [...existing, ...keptTokens].some(
      (other) => jaccard(tokens, other) >= SIMILARITY_THRESHOLD,
    );
    if (duplicate) continue;
    kept.push(learning);
    keptTokens.push(tokens);
  }
  return kept;
}

// Extrai [{type, content}] da resposta do LLM: aceita JSON puro, cercado em
// ```json, com texto ao redor, ou objeto {learnings:[...]}/{memories:[...]}.
// Inválidos/com segredo são descartados; sem JSON válido → [].
export function parseLearnings(text) {
  let parsed = null;
  if (Array.isArray(text)) {
    parsed = text;
  } else if (typeof text === 'string') {
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    const candidate = fenced ? fenced[1] : text;
    const starts = [candidate.indexOf('['), candidate.indexOf('{')].filter((i) => i >= 0);
    if (!starts.length) return [];
    const start = Math.min(...starts);
    const end = Math.max(candidate.lastIndexOf(']'), candidate.lastIndexOf('}'));
    if (end <= start) return [];
    try {
      parsed = JSON.parse(candidate.slice(start, end + 1));
    } catch {
      return [];
    }
  } else {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.learnings) ? parsed.learnings
      : Array.isArray(parsed?.memories) ? parsed.memories : []);
  return dedupeLearnings(list).slice(0, MAX_LEARNINGS);
}

// ---------- extração ao fim da missão ----------

function truncate(text, max) {
  const s = String(text == null ? '' : text);
  return s.length > max ? `${s.slice(0, max)}\n[...truncado]` : s;
}

// Uma chamada enxuta de LLM para destilar 3–7 aprendizados duráveis da
// missão concluída/bloqueada (planejamento/revisão extraem decisões).
// Nunca lança: qualquer falha (LLM, parse) devolve [] e a missão segue.
// chatFn é injetável para teste; por padrão é o chat() de src/llm.js, então
// onUsage/onEvent medem a extração como qualquer outra chamada.
export async function extractLearnings({
  llm,
  mission,
  reportText,
  diffSummary,
  effortLevel = 'medium',
  teamMode = 'full',
  onUsage,
  onEvent,
  chatFn = chat,
  existingContents = [],
  repoUrl = '',
} = {}) {
  try {
    if (!String(reportText || '').trim() && !String(diffSummary || '').trim()) return [];
    const maxTokens = EXTRACTION_MAX_TOKENS[effortLevel] || EXTRACTION_MAX_TOKENS.medium;
    const planningLike = teamMode === 'planning' || teamMode === 'review';
    const system = [
      'Você destila a memória de longo prazo de um projeto de software a partir do relatório de uma missão de um time de agentes.',
      'Extraia apenas aprendizados DURÁVEIS e reutilizáveis em missões futuras neste repositório: convenções do projeto, fatos de arquitetura, decisões tomadas (e o porquê) e lições de erros/bloqueios.',
      planningLike
        ? 'Esta missão foi de planejamento/revisão (sem alterar código): foque nas decisões, na arquitetura proposta e nos riscos/achados relevantes.'
        : 'Foque no que a implementação revelou sobre o projeto (padrões seguidos, armadilhas, decisões), não na lista de arquivos alterados.',
      'NUNCA inclua segredos, chaves, tokens, senhas, dados pessoais ou valores de .env. Nada genérico ("escrever código limpo"), nada efêmero (status da missão, datas, nomes de branches).',
      `Responda APENAS com um array JSON de 3 a 7 itens, sem texto fora do JSON: [{"type":"convention|architecture|decision|lesson","content":"frase curta e específica em pt-BR, até 240 caracteres"}].`,
      'Se não houver aprendizado durável, responda [].',
    ].join('\n');
    const user = [
      `Missão: ${truncate(mission, 1000)}`,
      `Modo: ${teamMode} · dedicação: ${effortLevel}`,
      '',
      'Relatório da missão:',
      truncate(reportText, 6000),
      ...(String(diffSummary || '').trim()
        ? ['', 'Resumo do diff (estatística e trechos):', truncate(diffSummary, 3000)]
        : []),
    ].join('\n');

    const text = await chatFn(llm, {
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens,
      onUsage,
      onEvent,
    });
    const learnings = dedupeLearnings(parseLearnings(text), existingContents)
      .slice(0, MAX_LEARNINGS);
    const normalizedRepo = normalizeRepoUrl(repoUrl || '');
    return learnings.map((l) => {
      const out = { type: l.type, content: l.content };
      if (normalizedRepo) out.repo_url = normalizedRepo;
      return out;
    });
  } catch {
    if (typeof onEvent === 'function') {
      try { onEvent({ type: 'memory_extraction_failed', at: new Date().toISOString() }); } catch { /* segue */ }
    }
    return [];
  }
}
