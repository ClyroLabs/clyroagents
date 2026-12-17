import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises'; import os from 'node:os'; import path from 'node:path';
import { MissionStore } from '../src/missions.js';

test('arquiva/apaga só encerradas e some da lista', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-'));
  const store = new MissionStore(dir); await store.load();
  const failed = store.create({ mission: 'f', repo_url: 'https://github.com/ClyroLabs/clyrolabs' });
  const done = store.create({ mission: 'd', repo_url: 'https://github.com/ClyroLabs/clyrolabs' });
  const queued = store.create({ mission: 'q', repo_url: 'https://github.com/ClyroLabs/clyrolabs' });
  await store.update(failed.id, { status: 'failed' });
  await store.update(done.id, { status: 'completed' });

  await assert.rejects(() => store.archive(queued.id), /encerrada/);
  await assert.rejects(() => store.remove(queued.id), /encerrada/);

  const ids = await store.archiveFinished();
  assert.deepEqual(ids.sort(), [failed.id, done.id].sort());
  assert.deepEqual(store.list().map((m) => m.id), [queued.id]);
  assert.equal(store.list(true).length, 3);

  await store.remove(failed.id);
  assert.equal(store.get(failed.id), null);
  assert.equal(store.list(true).length, 2);
});
