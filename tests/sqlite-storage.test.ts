import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { RevisionConflictError, createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

const owner = { issuer: 'https://id.example.test/', subject: 'owner-1' };

test('upgrades a workspace database from the initial schema without losing data', () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  storage.migrate(1);
  storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  assert.equal(storage.schemaVersion(), 1);

  storage.migrate();

  assert.equal(storage.schemaVersion(), 8);
  const workspace = storage.getWorkspace('workspace-1');
  assert.equal(workspace?.name, 'Research');
  assert.deepEqual(workspace?.owner, owner);
  assert.deepEqual(workspace?.content, {});
  assert.equal(workspace?.version, 1);
  assert.ok(workspace?.createdAt);
  storage.close();
});

test('uses expected revisions and rolls back audit rows on a conflicting write', () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  storage.migrate();
  storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  const updatedWorkspace = storage.saveWorkspaceContent({
    id: 'workspace-1',
    actor: owner,
    expectedVersion: 1,
    content: { scripts: [{ id: 'script-1' }] },
  });
  assert.equal(updatedWorkspace.version, 2);
  assert.throws(() => storage.saveWorkspaceContent({
    id: 'workspace-1',
    actor: owner,
    expectedVersion: 1,
    content: { scripts: [] },
  }), RevisionConflictError);
  assert.deepEqual(storage.getWorkspace('workspace-1')?.content, { scripts: [{ id: 'script-1' }] });

  const created = storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'create-document-1',
    expectedRevision: null,
    content: { title: 'First', body: { section: 1 } },
  });
  assert.equal(created.revision, 1);

  const updated = storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'update-document-1-2',
    expectedRevision: 1,
    content: { title: 'Second' },
  });
  assert.equal(updated.revision, 2);
  assert.throws(() => storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'stale-document-1',
    expectedRevision: 1,
    content: { title: 'Stale' },
  }), RevisionConflictError);

  assert.deepEqual(storage.getDocument('workspace-1', 'document-1')?.content, { title: 'Second' });
  assert.equal(storage.getDocument('workspace-1', 'document-1')?.revision, 2);
  assert.equal(storage.listAudit('workspace-1').filter(({ action }) => action === 'document.save').length, 2);
  storage.close();
});

test('allows only one concurrent writer to replace a given revision', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-platform-'));
  const databasePath = join(directory, 'workspace.sqlite');
  const storage = createSqliteStorage(new DatabaseSync(databasePath));
  storage.migrate();
  storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'initial-document-1',
    expectedRevision: null,
    content: { writer: 'initial' },
  });
  storage.close();

  const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const workers = ['first', 'second'].map((writer) => new Worker(
    new URL('./sqlite-write-race.worker.ts', import.meta.url),
    {
      execArgv: ['--import', 'tsx'],
      workerData: { databasePath, gate, content: { writer } },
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
    assert.deepEqual((await Promise.all(outcomes)).sort(), ['conflict', 'saved']);
    const result = createSqliteStorage(new DatabaseSync(databasePath));
    assert.equal(result.getDocument('workspace-1', 'document-1')?.revision, 2);
    assert.equal(result.listAudit('workspace-1').filter(({ action }) => action === 'document.save').length, 2);
    result.close();
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    rmSync(databasePath);
    rmdirSync(directory);
  }
});

test('prevents a published revision pointer from referencing another document', () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  storage.migrate();
  storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'create-document-1',
    expectedRevision: null,
    content: { title: 'First' },
  });
  storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-2',
    actor: owner,
    mutationId: 'create-document-2',
    expectedRevision: null,
    content: { title: 'Second' },
  });

  storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-2',
    actor: owner,
    mutationId: 'update-document-2',
    expectedRevision: 1,
    content: { title: 'Second document, revision two' },
  });
  storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    revision: 1,
  });
  assert.throws(() => storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    revision: 2,
  }));
  assert.equal(storage.getPublishedRevision('document-1'), 1);
  storage.close();
});
