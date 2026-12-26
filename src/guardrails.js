// Guardrails de segurança do time — aplicados EM CÓDIGO, não só no prompt.
// Portados das regras definidas pelo Bruno (10/12/2026):
//   - NUNCA ler .env / .env.local nem relatórios de scan com segredos.
//   - NUNCA reproduzir valores de segredos.
//   - Nada fora do escopo sem aprovação; nada de exfiltrar dados.
//
// Atenção: este arquivo menciona os nomes dos arquivos proibidos apenas como
// padrões de bloqueio. Ele não lê nenhum arquivo .env.

import path from 'node:path';

// Caminhos que os agentes nunca podem ler, escrever ou listar.
const BLOCKED_PATH_PATTERNS = [
  /(^|\/)\.env(\..*)?$/, // .env, .env.local, .env.production, ...
  /(^|\/)trivy_report[^/]*\.txt$/i, // relatórios de scan (contêm segredos)
  /(^|\/)\.git(\/|$)/, // internals do git (o git em si usa comandos próprios)
  /(^|\/)node_modules(\/|$)/, // dependências: grandes e fora do escopo
  /(^|\/)\.ssh(\/|$)/, // chaves SSH
  /(^|\/)\.aws(\/|$)/, // credenciais AWS
  /(^|\/)\.gnupg(\/|$)/, // chaves GPG
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\..*)?$/i, // chaves privadas SSH
  /\.(pem|key|p12|pfx)$/i, // certificados/chaves privadas
  /(^|\/)credentials(\.(json|txt|ya?ml|ini|env))?$/i, // arquivos de credenciais
  /(^|\/)\.netrc$/i,
];

// Palavras/comandos bloqueados em comandos de shell dos agentes.
const BLOCKED_COMMAND_TOKENS = [
  '.env',
  'trivy_report',
  'curl',
  'wget',
  'ssh',
  'scp',
  'sftp',
  'nc ',
  'ncat',
  'telnet',
  'ftp ',
  'sudo',
  'git push',
  'git remote',
  'git config',
  '/dev/tcp',
  'rm -rf',
  'mkfifo',
  'base64 -d',
  'base64 --decode',
];

// Normaliza um caminho relativo ao repositório. Retorna null se for inválido.
export function normalizeRepoPath(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  if (path.posix.isAbsolute(input) || path.win32.isAbsolute(input)) return null;
  const normalized = path.posix.normalize(input.replace(/\\/g, '/'));
  if (normalized === '.' || normalized.startsWith('../') || normalized === '..') return null;
  return normalized;
}

export function isBlockedPath(input) {
  const normalized = normalizeRepoPath(input);
  if (normalized === null) return true;
  return BLOCKED_PATH_PATTERNS.some((re) => re.test(normalized));
}

// Padrões de comando que vazam ambiente/segredo ou escapam do workdir,
// mesmo sem citar .env: dump de variáveis, /proc, chaves SSH/AWS e
// leitura de caminhos absolutos fora do repositório via cat/head/tail.
const BLOCKED_COMMAND_PATTERNS = [
  /(^|[\s;&|])printenv(\s|$|[;&|])/, // dump do ambiente do processo
  /(^\s*|[;&|]\s*)env(\s|$|[;&|])/,
  /\/proc\//, // /proc/self/environ e afins
  /\.ssh(\/|\s|$)/,
  /\.aws(\/|\s|$)/,
  /id_(rsa|ed25519|ecdsa|dsa)\b/,
  /\.(pem|key|p12|pfx)\b/,
  /(^|[\s;&|])(cat|head|tail|less|more|strings|xxd|od)\s+[^;&|]*\/(etc|home|root|var)\//,
  /\$\{?[a-z_]*(api_key|token|secret|password|senha)[a-z_]*\}?/i, // ecoar segredo do ambiente
];

export function isBlockedCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return true;
  const lower = ` ${command.trim().toLowerCase()} `;
  if (BLOCKED_COMMAND_TOKENS.some((token) => lower.includes(token))) return true;
  return BLOCKED_COMMAND_PATTERNS.some((re) => re.test(lower));
}

// Resolve um caminho dentro do workdir; lança se escapar dele ou for bloqueado.
export function resolveWorkPath(workdir, input) {
  const normalized = normalizeRepoPath(input);
  if (normalized === null || isBlockedPath(normalized)) {
    throw new Error(`Caminho bloqueado pelas regras do time: ${String(input)}`);
  }
  const resolved = path.resolve(workdir, normalized);
  if (!resolved.startsWith(path.resolve(workdir) + path.sep) && resolved !== path.resolve(workdir)) {
    throw new Error(`Caminho fora do repositório: ${String(input)}`);
  }
  return resolved;
}

// Valida a URL do repositório a clonar. Aceita https:// e git@.
// file:// só quando allowLocal=true (testes locais).
export function validateRepoUrl(url, { allowLocal = false } = {}) {
  if (typeof url !== 'string' || !url.trim() || /\s/.test(url)) return false;
  if (/^https:\/\/[A-Za-z0-9._:-]+\/[A-Za-z0-9._/~+-]+(\.git)?$/.test(url)) return true;
  if (/^git@[A-Za-z0-9._:-]+:[A-Za-z0-9._/~+-]+(\.git)?$/.test(url)) return true;
  if (allowLocal && /^file:\/\/\/.+/.test(url)) return true;
  return false;
}
