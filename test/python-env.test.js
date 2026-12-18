import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSafeEnv } from '../src/tools.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('shell dos agentes usa o venv Python do serviço na frente do PATH', () => {
  const env = buildSafeEnv('/usr/bin:/bin');
  assert.equal(env.VIRTUAL_ENV, path.join(root, '.venv-py'));
  assert.equal(env.PATH.split(':')[0], path.join(root, '.venv-py', 'bin'));
  assert.ok(env.PATH.endsWith(':/usr/bin:/bin'));
});

test('build do Render cria o venv com numpy/scikit-learn/autograd', () => {
  const yaml = fs.readFileSync(path.join(root, 'render.yaml'), 'utf8');
  assert.match(yaml, /python3 -m venv \.venv-py/);
  assert.match(yaml, /\.venv-py\/bin\/pip install numpy scikit-learn autograd/);
});
