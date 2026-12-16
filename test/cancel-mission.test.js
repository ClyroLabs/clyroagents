import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises'; import os from 'node:os'; import path from 'node:path';
import { MissionStore, enqueueMission } from '../src/missions.js';
test('cancela missão na fila e ela não executa', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cancel-'));
  const store = new MissionStore(dir); await store.load();
  const m = store.create({ mission:'x', repo_url:'https://github.com/ClyroLabs/clyrolabs' });
  const c = await store.cancel(m.id);
  assert.equal(c.status, 'cancelled');
  await enqueueMission(store, { allowLocalRepos:false, publish:{}, llm:null }, m.id);
  assert.equal(store.get(m.id).status, 'cancelled');
  await assert.rejects(() => store.cancel(m.id), /na fila/);
});
