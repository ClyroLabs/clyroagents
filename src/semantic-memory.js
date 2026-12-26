// Memória semântica local, sem serviço externo (Fase B — 26/12/2026).
//
// Busca por similaridade TF-IDF + cosseno sobre as memórias textuais
// que já existem (src/memory.js: {type, content, repo_url?}). Roda no
// processo, sem rede e sem guardar conteúdo novo: quem persiste as
// memórias continua sendo o painel; aqui só se ordena por relevância
// semântica aproximada (termos raros pesam mais que termos comuns,
// diferente da contagem simples de sobreposição de selectProjectMemories).
//
// Interface pronta para embeddings/pgvector futuro: um provedor de
// busca é { kind, search(query, docs, {topK, minScore}) }. Hoje só
// existe 'tfidf-local'. Quando houver embeddings (ex.: pgvector no
// Supabase do painel, como já anotado em src/memory.js), entra um
// provedor 'embeddings' com a mesma assinatura — embed(texts) →
// vetores, cosineSimilarity(queryVec, docVec) — sem mudar quem chama.
// cosineSimilarity já aceita vetores numéricos genéricos por isso.

import { containsSecret, normalizeRepoUrl } from './memory.js';

const STOPWORDS = new Set([
  'a', 'o', 'e', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na', 'nos', 'nas',
  'um', 'uma', 'uns', 'umas', 'para', 'por', 'com', 'sem', 'que', 'se', 'ao',
  'aos', 'é', 'são', 'ser', 'foi', 'como', 'mais', 'muito', 'já', 'não', 'sim',
  'ou', 'mas', 'quando', 'onde', 'isso', 'esse', 'essa', 'este', 'esta',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'into',
]);

// Tokens com contagem (TF precisa de frequência, não só presença).
export function tokenCounts(text) {
  const counts = new Map();
  const words = String(text == null ? '' : text)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  for (const w of words) counts.set(w, (counts.get(w) || 0) + 1);
  return counts;
}

// Cosseno entre dois vetores esparsos (Map termo→peso) ou densos
// (array numérico, formato de embedding futuro). 0 se algum é nulo.
export function cosineSimilarity(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length || !a.length) return 0;
    let dot = 0; let na = 0; let nb = 0;
    for (let i = 0; i < a.length; i += 1) {
      dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
    }
    return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
  }
  if (a instanceof Map && b instanceof Map) {
    const [small, big] = a.size <= b.size ? [a, b] : [b, a];
    let dot = 0;
    for (const [term, weight] of small) {
      const other = big.get(term);
      if (other) dot += weight * other;
    }
    const norm = (v) => Math.sqrt([...v.values()].reduce((s, w) => s + w * w, 0));
    const na = norm(a); const nb = norm(b);
    return na && nb ? dot / (na * nb) : 0;
  }
  return 0;
}

const MAX_DOCS = 1000;
const MAX_CONTENT_CHARS = 2000;

function cleanDocs(docs, repoUrl) {
  const missionRepo = normalizeRepoUrl(repoUrl || '');
  const out = [];
  for (const doc of (Array.isArray(docs) ? docs : []).slice(0, MAX_DOCS)) {
    if (!doc || typeof doc !== 'object') continue;
    const content = typeof doc.content === 'string' ? doc.content.trim()
      : typeof doc.text === 'string' ? doc.text.trim() : '';
    if (!content || content.length > MAX_CONTENT_CHARS) continue;
    if (containsSecret(content)) continue; // segredo nunca entra na busca
    const docRepo = normalizeRepoUrl(doc.repo_url ?? doc.repoUrl ?? '');
    // Isolamento igual ao de selectProjectMemories: outro repo, nunca.
    if (missionRepo && docRepo && docRepo !== missionRepo) continue;
    out.push({ doc, content });
  }
  return out;
}

// Índice TF-IDF: idf = ln((N+1)/(df+1)) + 1 (suavizado, sempre > 0).
export function buildTfidfIndex(docs, { repoUrl = '' } = {}) {
  const cleaned = cleanDocs(docs, repoUrl);
  const docCounts = cleaned.map(({ content }) => tokenCounts(content));
  const df = new Map();
  for (const counts of docCounts) {
    for (const term of counts.keys()) df.set(term, (df.get(term) || 0) + 1);
  }
  const n = cleaned.length;
  const idf = new Map();
  for (const [term, freq] of df) idf.set(term, Math.log((n + 1) / (freq + 1)) + 1);
  const vectorize = (counts) => {
    const vec = new Map();
    for (const [term, count] of counts) {
      // tf sublinear: repetir o termo ajuda, com retorno decrescente.
      vec.set(term, (1 + Math.log(count)) * (idf.get(term) || Math.log(n + 1) + 1));
    }
    return vec;
  };
  return {
    kind: 'tfidf-local',
    size: n,
    docs: cleaned.map(({ doc }, i) => ({ doc, vector: vectorize(docCounts[i]) })),
    vectorizeText: (text) => vectorize(tokenCounts(text)),
  };
}

// Busca as memórias mais similares à consulta. Retorna
// [{ memory, score }] ordenado, só score > minScore (padrão > 0).
export function searchMemories(docs, query, {
  topK = 8, minScore = 0, repoUrl = '',
} = {}) {
  const limit = Math.max(0, Math.min(100, Math.floor(Number(topK) || 0)));
  if (!limit || !String(query || '').trim()) return [];
  const index = buildTfidfIndex(docs, { repoUrl });
  if (!index.size) return [];
  const queryVec = index.vectorizeText(query);
  if (!queryVec.size) return [];
  return index.docs
    .map(({ doc, vector }) => ({ memory: doc, score: cosineSimilarity(queryVec, vector) }))
    .filter((r) => r.score > minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((r) => ({ memory: r.memory, score: Math.round(r.score * 10000) / 10000 }));
}

// Provedor de busca (interface estável para embeddings futuro).
// kind 'embeddings' ainda não existe: pedir lança erro claro em vez
// de fingir busca vetorial.
export function createMemorySearchProvider(kind = 'tfidf-local') {
  if (kind === 'tfidf-local') {
    return {
      kind,
      external: false,
      search: (docs, query, options) => searchMemories(docs, query, options),
    };
  }
  const e = new Error(`Provedor de memória semântica "${kind}" não implementado: hoje só tfidf-local (sem serviço externo). Embeddings/pgvector entram atrás desta interface quando houver decisão e ambiente.`);
  e.status = 501;
  throw e;
}
