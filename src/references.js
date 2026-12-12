// Arquivos de referência da missão (upload do painel): validação e escrita
// na pasta .strata-referencias/ dentro do clone, antes de os agentes
// trabalharem. O conteúdo vive só em memória até a escrita no clone
// temporário; no registro da missão ficam apenas nomes/metadados.
// A pasta é excluída do git (.git/info/exclude): referência não entra em
// commit, diff nem publicação.

import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_REFERENCE_FILES = 5;
export const MAX_REFERENCE_BYTES = 10 * 1024 * 1024; // 10 MB por arquivo
export const MAX_REFERENCE_TOTAL_BYTES = 25 * 1024 * 1024;
export const REFERENCES_DIR = '.strata-referencias';

// Documentos, imagens, texto e código. Nada executável, nada de segredo.
const ALLOWED_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'odt', 'rtf', 'txt', 'md', 'csv', 'tsv', 'json',
  'xml', 'yaml', 'yml', 'toml', 'ini', 'html', 'htm', 'css',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'java', 'c', 'h', 'cpp',
  'cs', 'go', 'rs', 'rb', 'php', 'swift', 'kt', 'sql', 'sh', 'vue',
  'xls', 'xlsx', 'ppt', 'pptx',
]);

export function sanitizeReferenceName(name) {
  const base = String(name || '').split(/[\\/]/).pop() || '';
  const clean = base
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 120);
  return clean;
}

function extensionOf(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}

// Valida o campo `references` do POST /missions:
// [{ name, type?, size?, content_base64 }]. Retorna [{ name, type, size, data }]
// com nomes sanitizados e únicos. Lança Error claro (sem conteúdo) se inválido.
export function validateReferences(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    throw new Error('Campo references inválido: esperado lista de arquivos.');
  }
  if (input.length > MAX_REFERENCE_FILES) {
    throw new Error(`Máximo de ${MAX_REFERENCE_FILES} arquivos de referência por missão.`);
  }
  const seen = new Set();
  const out = [];
  let total = 0;
  for (const item of input) {
    if (!item || typeof item !== 'object') {
      throw new Error('Arquivo de referência inválido.');
    }
    let name = sanitizeReferenceName(item.name);
    if (!name || name === '.env' || name.startsWith('.env.')) {
      throw new Error(`Nome de arquivo de referência inválido: ${String(item.name || '').slice(0, 60)}`);
    }
    const ext = extensionOf(name);
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new Error(`Tipo de arquivo não aceito como referência: ${name} (use documentos, imagens, texto ou código).`);
    }
    if (typeof item.content_base64 !== 'string' || !item.content_base64) {
      throw new Error(`Arquivo de referência sem conteúdo: ${name}`);
    }
    const data = Buffer.from(item.content_base64, 'base64');
    if (!data.length) throw new Error(`Arquivo de referência vazio: ${name}`);
    if (data.length > MAX_REFERENCE_BYTES) {
      throw new Error(`Arquivo de referência grande demais (máx. 10 MB): ${name}`);
    }
    total += data.length;
    if (total > MAX_REFERENCE_TOTAL_BYTES) {
      throw new Error('Arquivos de referência somam mais de 25 MB.');
    }
    if (seen.has(name.toLowerCase())) {
      const dot = name.lastIndexOf('.');
      let i = 2;
      let candidate;
      do {
        candidate = dot > 0 ? `${name.slice(0, dot)}-${i}${name.slice(dot)}` : `${name}-${i}`;
        i += 1;
      } while (seen.has(candidate.toLowerCase()));
      name = candidate;
    }
    seen.add(name.toLowerCase());
    out.push({
      name,
      type: typeof item.type === 'string' ? item.type.slice(0, 100) : '',
      size: data.length,
      data,
    });
  }
  return out;
}

// Metadados seguros para o registro/relatório (sem conteúdo).
export function referenceMeta(refs) {
  return (refs || []).map((r) => ({ name: r.name, type: r.type || '', size: r.size }));
}

// Grava as referências no clone e exclui a pasta do git local.
export async function writeReferences(workdir, refs) {
  if (!refs || !refs.length) return [];
  const dir = path.join(workdir, REFERENCES_DIR);
  await fs.mkdir(dir, { recursive: true });
  for (const ref of refs) {
    const target = path.join(dir, ref.name);
    // Defesa extra contra path traversal (nome já sanitizado).
    if (!target.startsWith(dir + path.sep)) {
      throw new Error(`Nome de referência inválido: ${ref.name}`);
    }
    await fs.writeFile(target, ref.data);
  }
  try {
    const excludeFile = path.join(workdir, '.git', 'info', 'exclude');
    const current = await fs.readFile(excludeFile, 'utf8').catch(() => '');
    if (!current.split('\n').some((l) => l.trim() === `${REFERENCES_DIR}/`)) {
      await fs.appendFile(excludeFile, `\n${REFERENCES_DIR}/\n`, 'utf8');
    }
  } catch {
    // Sem .git/info/exclude acessível: a pasta pode aparecer no diff;
    // o relatório avisa que são referências, não trabalho do time.
  }
  return referenceMeta(refs);
}

// Trecho de prompt descrevendo as referências para Arquiteto/engenheiros.
export function referencesPrompt(refsMeta) {
  if (!refsMeta || !refsMeta.length) return '';
  const lines = refsMeta.map((r) => `- ${REFERENCES_DIR}/${r.name} (${Math.max(1, Math.round(r.size / 1024))} KB)`);
  return [
    'Arquivos de referência enviados pelo solicitante (documentação/visual do projeto),',
    `gravados em ${REFERENCES_DIR}/ na raiz do repositório. Leia/consulte os relevantes antes de decidir;`,
    'imagens são referência visual (descreva o que aproveitar delas no relatório).',
    'NÃO altere, apague nem commite esses arquivos — são material de consulta, fora do trabalho.',
    ...lines,
  ].join('\n');
}
