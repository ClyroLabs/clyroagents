import test from 'node:test';
import assert from 'node:assert/strict';
import { cloneUrlFor } from '../src/missions.js';

test('clone de repo privado do GitHub usa o token', () => {
  assert.equal(
    cloneUrlFor('https://github.com/ClyroLabs/quantumx', 'tok123'),
    'https://x-access-token:tok123@github.com/ClyroLabs/quantumx.git',
  );
  assert.equal(
    cloneUrlFor('https://github.com/ClyroLabs/quantumx.git', 'tok123'),
    'https://x-access-token:tok123@github.com/ClyroLabs/quantumx.git',
  );
});

test('sem token ou fora do GitHub, URL fica intacta', () => {
  assert.equal(cloneUrlFor('https://github.com/ClyroLabs/quantumx', ''), 'https://github.com/ClyroLabs/quantumx');
  assert.equal(cloneUrlFor('https://gitlab.com/x/y', 'tok123'), 'https://gitlab.com/x/y');
});
