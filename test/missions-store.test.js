import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MissionStore } from '../src/missions.js';

test('missões persistem no Supabase e restauram após reinício', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'missions-'));
  const rows = new Map();
  const fetchImpl = async (url, options = {}) => {
    if ((options.method || 'GET') === 'POST') {
      for (const row of JSON.parse(options.body)) rows.set(row.id, row);
      return { ok: true, status: 201, json: async () => [] };
    }
    return { ok: true, status: 200, json: async () => [...rows.values()].map((r) => ({ record: r.record })) };
  };
  const supabase = { url: 'https://exemplo.supabase.co', serviceKey: 'chave-de-teste' };

  const store1 = new MissionStore(dir, supabase, fetchImpl);
  await store1.load();
  const record = store1.create({ mission: 'teste', repo_url: 'https://github.com/ClyroLabs/clyroagents', branch: 'main' });
  await store1.save();
  await store1.update(record.id, { status: 'completed', finishedAt: new Date().toISOString() });
  assert.equal(rows.size, 1);

  // Novo processo, disco vazio: restaura do Supabase.
  const dir2 = await fs.mkdtemp(path.join(os.tmpdir(), 'missions2-'));
  const store2 = new MissionStore(dir2, supabase, fetchImpl);
  await store2.load();
  assert.equal(store2.get(record.id).status, 'completed');
});

test('missão em execução ao reiniciar vira interrompida', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'missions3-'));
  const store = new MissionStore(dir);
  await store.load();
  const record = store.create({ mission: 'x', repo_url: 'https://github.com/a/b', branch: 'main' });
  record.status = 'running';
  await store.save();
  const store2 = new MissionStore(dir);
  await store2.load();
  assert.equal(store2.get(record.id).status, 'failed');
  assert.match(store2.get(record.id).error, /interrompida/);
});
