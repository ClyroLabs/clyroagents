// Ferramentas dos agentes: ler/escrever arquivos no repositório clonado,
// rodar git e comandos de shell DENTRO do repositório.
// Tudo passa pelos guardrails (src/guardrails.js). Nenhuma exfiltração:
//   - comandos de rede (curl/wget/ssh/...) são bloqueados;
//   - `git push` / `git remote` / `git config` são bloqueados (push só com
//     aprovação do Bruno, como nas regras originais);
//   - o shell dos agentes roda com ambiente limpo (sem as chaves de LLM).

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn } from 'node:child_process';
import { isBlockedCommand, isBlockedPath, normalizeRepoPath, resolveWorkPath } from './guardrails.js';

const MAX_READ_BYTES = 200 * 1024; // 200 KB por leitura
const MAX_OUTPUT_CHARS = 20000;
const EXEC_TIMEOUT_MS = 120000;

// Ambiente Python do serviço (.venv-py, criado no build — ver render.yaml):
// o Python do sistema no Render é gerenciado (pip bloqueado, sem numpy), o
// que bloqueou a missão de benchmark QuantumX 315bddd4. Com o venv na frente
// do PATH, `python3`/`pip` dos agentes usam numpy/scikit-learn/autograd.
const SERVICE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PYTHON_VENV = path.join(SERVICE_ROOT, '.venv-py');

export function buildSafeEnv(basePath = process.env.PATH) {
  const fallback = '/usr/local/bin:/usr/bin:/bin';
  return {
    PATH: `${path.join(PYTHON_VENV, 'bin')}:${basePath || fallback}`,
    VIRTUAL_ENV: PYTHON_VENV,
    HOME: process.env.HOME || '/tmp',
    LANG: 'C.UTF-8',
    TERM: 'dumb',
  };
}

const SAFE_ENV = buildSafeEnv();

function ok(output) {
  return { ok: true, output: String(output ?? '') };
}

function fail(error) {
  return { ok: false, error: String(error?.message || error) };
}

function runExecFile(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      if (err) {
        resolve(fail(`${err.message}\n${stderr || ''}`.trim().slice(0, MAX_OUTPUT_CHARS)));
      } else {
        resolve(ok(`${stdout || ''}${stderr ? `\n[stderr]\n${stderr}` : ''}`.slice(0, MAX_OUTPUT_CHARS)));
      }
    });
  });
}

function runShell(command, cwd) {
  return new Promise((resolve) => {
    const child = spawn('sh', ['-c', command], { cwd, env: SAFE_ENV, timeout: EXEC_TIMEOUT_MS });
    let out = '';
    let errOut = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errOut += d; });
    child.on('error', (err) => resolve(fail(err.message)));
    child.on('close', (code) => {
      const combined = `${out}${errOut ? `\n[stderr]\n${errOut}` : ''}`.slice(0, MAX_OUTPUT_CHARS);
      if (code === 0) resolve(ok(combined));
      else resolve(fail(`Comando saiu com código ${code}:\n${combined}`));
    });
  });
}

async function listFilesRecursive(dir, base, depth, acc) {
  if (depth > 4 || acc.length >= 500) return acc;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (isBlockedPath(rel)) continue;
    if (entry.isDirectory()) {
      acc.push(`${rel}/`);
      await listFilesRecursive(path.join(dir, entry.name), rel, depth + 1, acc);
    } else if (entry.isFile()) {
      acc.push(rel);
    }
    if (acc.length >= 500) break;
  }
  return acc;
}

// Subcomandos git permitidos aos agentes (somente leitura + commit local).
const GIT_ALLOWED = new Set(['status', 'diff', 'log', 'add', 'commit', 'branch', 'rev-parse']);
const GIT_FLAG_ALLOW = new Set(['--short', '--oneline', '--stat', '--name-only', '--cached', '-5', '-10', '-20', '-n']);

function validGitArgs(args) {
  if (!Array.isArray(args) || args.length === 0) return false;
  if (!GIT_ALLOWED.has(args[0])) return false;
  return args.slice(1).every((a) => {
    if (GIT_FLAG_ALLOW.has(a)) return true;
    if (/^[0-9]+$/.test(a)) return true; // ex.: -n 5
    return /^[A-Za-z0-9][A-Za-z0-9_.\/-]*$/.test(a) && !a.startsWith('-');
  });
}

// allowedTools (opcional): lista de ferramentas permitidas ao agente
// conforme o tipo/permissões dele no dashboard. Ferramenta fora da
// lista é negada aqui no servidor, mesmo se o modelo tentar chamá-la.
export function createTools(workdir, allowedTools = null) {
  const tools = {
    async list_files({ path: p = '.' } = {}) {
      const rel = p === '.' ? '' : normalizeRepoPath(p);
      if (rel === null) return fail(`Caminho inválido: ${p}`);
      const dir = rel ? path.join(workdir, rel) : workdir;
      const files = await listFilesRecursive(dir, rel, 0, []);
      return ok(files.join('\n') || '(diretório vazio)');
    },

    async read_file({ path: p }) {
      try {
        const file = resolveWorkPath(workdir, p);
        const stat = await fs.stat(file);
        if (!stat.isFile()) return fail(`Não é um arquivo: ${p}`);
        if (stat.size > MAX_READ_BYTES) return fail(`Arquivo grande demais para ler (${stat.size} bytes): ${p}`);
        return ok(await fs.readFile(file, 'utf8'));
      } catch (err) {
        return fail(err.message);
      }
    },

    async write_file({ path: p, content = '' }) {
      try {
        const file = resolveWorkPath(workdir, p);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, String(content), 'utf8');
        return ok(`Arquivo escrito: ${p}`);
      } catch (err) {
        return fail(err.message);
      }
    },

    async edit_file({ path: p, old_text, new_text }) {
      try {
        const file = resolveWorkPath(workdir, p);
        const current = await fs.readFile(file, 'utf8');
        const occurrences = current.split(old_text).length - 1;
        if (occurrences === 0) return fail(`Trecho não encontrado em ${p}`);
        if (occurrences > 1) return fail(`Trecho aparece ${occurrences} vezes em ${p} — seja mais específico`);
        await fs.writeFile(file, current.replace(old_text, new_text), 'utf8');
        return ok(`Arquivo editado: ${p}`);
      } catch (err) {
        return fail(err.message);
      }
    },

    async exec({ command }) {
      if (isBlockedCommand(command)) {
        return fail(`Comando bloqueado pelas regras do time: ${command}`);
      }
      return runShell(command, workdir);
    },

    async git({ args }) {
      if (!validGitArgs(args)) {
        return fail(`Comando git não permitido: git ${(args || []).join(' ')}`);
      }
      return runExecFile('git', args, { cwd: workdir });
    },
  };
  if (Array.isArray(allowedTools)) {
    for (const name of Object.keys(tools)) {
      if (!allowedTools.includes(name)) {
        tools[name] = async () => fail(
          `Ferramenta ${name} não permitida para este agente (permissões do tipo de agente no dashboard Strata AI).`,
        );
      }
    }
  }
  return tools;
}
