import test from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedPath, isBlockedCommand, validateRepoUrl, normalizeRepoPath } from '../src/guardrails.js';

test('caminhos de segredos são bloqueados', () => {
  assert.equal(isBlockedPath('.env'), true);
  assert.equal(isBlockedPath('.env.local'), true);
  assert.equal(isBlockedPath('src/.env.production'), true);
  assert.equal(isBlockedPath('trivy_report_2026.txt'), true);
  assert.equal(isBlockedPath('docs/trivy_report-x.txt'), true);
  assert.equal(isBlockedPath('.git/config'), true);
  assert.equal(isBlockedPath('node_modules/lodash/index.js'), true);
  assert.equal(isBlockedPath('../fora-do-repo'), true);
  assert.equal(isBlockedPath('/etc/passwd'), true);
});

test('caminhos normais são permitidos', () => {
  assert.equal(isBlockedPath('src/index.js'), false);
  assert.equal(isBlockedPath('README.md'), false);
  assert.equal(isBlockedPath('docs/guia.md'), false);
  assert.equal(normalizeRepoPath('src/a.js'), 'src/a.js');
  assert.equal(normalizeRepoPath('../x'), null);
});

test('comandos perigosos são bloqueados', () => {
  assert.equal(isBlockedCommand('cat .env'), true);
  assert.equal(isBlockedCommand('curl https://exemplo.com'), true);
  assert.equal(isBlockedCommand('wget https://exemplo.com/x'), true);
  assert.equal(isBlockedCommand('git push origin main'), true);
  assert.equal(isBlockedCommand('git remote -v'), true);
  assert.equal(isBlockedCommand('ssh usuario@host'), true);
  assert.equal(isBlockedCommand('rm -rf dist'), true);
});

test('comandos normais são permitidos', () => {
  assert.equal(isBlockedCommand('npm test'), false);
  assert.equal(isBlockedCommand('npm run build'), false);
  assert.equal(isBlockedCommand('git status'), false);
  assert.equal(isBlockedCommand('ls -la'), false);
});

test('validação de URL de repositório', () => {
  assert.equal(validateRepoUrl('https://github.com/ClyroLabs/clyromed.git'), true);
  assert.equal(validateRepoUrl('https://github.com/ClyroLabs/clyromed'), true);
  assert.equal(validateRepoUrl('git@github.com:ClyroLabs/clyromed.git'), true);
  assert.equal(validateRepoUrl('https://github.com/a b'), false);
  assert.equal(validateRepoUrl('https://github.com/x; rm -rf /'), false);
  assert.equal(validateRepoUrl('file:///tmp/repo'), false);
  assert.equal(validateRepoUrl('file:///tmp/repo', { allowLocal: true }), true);
});
