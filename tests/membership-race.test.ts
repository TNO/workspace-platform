import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

test('allows only one concurrent removal when two administrators remain', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-platform-admin-race-'));
  const databasePath = join(directory, 'workspace.sqlite');
  const storage = createSqliteStorage(new DatabaseSync(databasePath));
  await storage.migrate();
  const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  await storage.setMembership({
    workspaceId: 'workspace-1',
    actor: owner,
    member: { issuer: owner.issuer, subject: 'admin-1' },
    role: 'admin',
  });
  await storage.setMembership({
    workspaceId: 'workspace-1',
    actor: owner,
    member: { issuer: owner.issuer, subject: 'admin-2' },
    role: 'admin',
  });
  await storage.close();

  const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const workers = ['admin-1', 'admin-2'].map((subject) => new Worker(
    new URL('./membership-write-race.worker.ts', import.meta.url),
    {
      execArgv: ['--import', 'tsx'],
      workerData: { databasePath, gate, subject },
    },
  ));
  const outcomes = workers.map((worker) => new Promise<string>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  }));
  const ready = new Int32Array(gate);
  while (Atomics.load(ready, 0) < workers.length) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  Atomics.store(ready, 1, 1);
  Atomics.notify(ready, 1);

  try {
    assert.deepEqual((await Promise.all(outcomes)).sort(), ['rejected', 'updated']);
    const result = createSqliteStorage(new DatabaseSync(databasePath));
    const activeAdmins = await Promise.all(['admin-1', 'admin-2'].map(subject =>
      result.getMembership('workspace-1', { issuer: owner.issuer, subject })));
    assert.equal(activeAdmins.filter(membership => membership?.active && membership.role === 'admin').length, 1);
    await result.close();
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    rmSync(databasePath);
    rmdirSync(directory);
  }
});
