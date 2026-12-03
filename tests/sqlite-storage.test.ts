import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import { RevisionConflictError, createSqliteStorage } from '../packages/storage-sqlite/src/index.js';
import { SqliteDatabase } from '../packages/storage-sqlite/src/driver.js';
import { PrivacyPolicyError } from '../packages/storage-contract/src/index.js';
import { LATEST_SCHEMA_VERSION } from '../packages/storage-sql/src/migrations.js';

const owner = { issuer: 'https://id.example.test/', subject: 'owner-1' };

test('keeps other SQLite operations outside an in-flight transaction', async () => {
  const database = new SqliteDatabase(new DatabaseSync(':memory:'));
  await database.exec('CREATE TABLE ordering (value TEXT NOT NULL)');
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const transaction = database.transaction(async () => {
    await database.run('INSERT INTO ordering VALUES (?)', 'transaction-start');
    markStarted();
    await gate;
    await database.run('INSERT INTO ordering VALUES (?)', 'transaction-end');
  });
  await started;
  const outsideWrite = database.run('INSERT INTO ordering VALUES (?)', 'outside');
  release();
  await Promise.all([transaction, outsideWrite]);
  assert.deepEqual((await database.all('SELECT value FROM ordering')).map(row => row.value), [
    'transaction-start', 'transaction-end', 'outside',
  ]);
  await database.close();
});

test('upgrades a workspace database from the initial schema without losing data', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate(1);
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  assert.equal(await storage.schemaVersion(), 1);

  await storage.migrate();

  assert.equal(await storage.schemaVersion(), LATEST_SCHEMA_VERSION);
  const workspace = await storage.getWorkspace('workspace-1');
  assert.equal(workspace?.name, 'Research');
  assert.deepEqual(workspace?.owner, owner);
  assert.deepEqual(workspace?.content, {});
  assert.equal(workspace?.version, 1);
  assert.ok(workspace?.createdAt);
  await storage.close();
});

test('uses expected revisions and rolls back audit rows on a conflicting write', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  const updatedWorkspace = await storage.saveWorkspaceContent({
    id: 'workspace-1',
    actor: owner,
    expectedVersion: 1,
    content: { scripts: [{ id: 'script-1' }] },
  });

  assert.equal(updatedWorkspace.version, 2);
  await assert.rejects(() => storage.saveWorkspaceContent({
    id: 'workspace-1',
    actor: owner,
    expectedVersion: 1,
    content: { scripts: [] },
  }), RevisionConflictError);
  assert.deepEqual((await storage.getWorkspace('workspace-1'))?.content, { scripts: [{ id: 'script-1' }] });

  const created = await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'create-document-1',
    expectedRevision: null,
    content: { title: 'First', body: { section: 1 } },
  });
  assert.equal(created.revision, 1);

  const updated = await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'update-document-1-2',
    expectedRevision: 1,
    content: { title: 'Second' },
  });
  assert.equal(updated.revision, 2);
  await assert.rejects(() => storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'stale-document-1',
    expectedRevision: 1,
    content: { title: 'Stale' },
  }), RevisionConflictError);

  assert.deepEqual((await storage.getDocument('workspace-1', 'document-1'))?.content, { title: 'Second' });
  assert.equal((await storage.getDocument('workspace-1', 'document-1'))?.revision, 2);
  assert.equal((await storage.listAudit('workspace-1')).filter(({ action }) => action === 'document.save').length, 2);
  await storage.close();
});

test('enforces legal hold inside the document deletion transaction', async () => {
  const database = new DatabaseSync(':memory:');
  const storage = createSqliteStorage(database);
  await storage.migrate();
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  const document = await storage.saveDocument({
    workspaceId: 'workspace-1', documentId: 'document-1', actor: owner,
    mutationId: 'create-document', expectedRevision: null, content: { title: 'Held' },
  });
  await storage.setPrivacyPolicy({
    workspaceId: 'workspace-1', actor: owner, version: 0, retentionDays: null, purgeAfterDays: null,
    legalHold: true, updatedAt: new Date().toISOString(),
  });
  const auditCount = (await storage.listAudit('workspace-1')).length;
  await assert.rejects(() => storage.deleteDocument({
    workspaceId: 'workspace-1', documentId: document.id, actor: owner,
    mutationId: 'delete-held-document', expectedRevision: document.revision,
  }), PrivacyPolicyError);
  assert.equal((await storage.getDocument('workspace-1', document.id))?.revision, document.revision);
  assert.equal((await storage.listAudit('workspace-1')).length, auditCount);
  await storage.close();
});

test('allows only one concurrent writer to replace a given revision', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-platform-'));
  const databasePath = join(directory, 'workspace.sqlite');
  const storage = createSqliteStorage(new DatabaseSync(databasePath));
  await storage.migrate();
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'initial-document-1',
    expectedRevision: null,
    content: { writer: 'initial' },
  });
  await storage.close();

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
    assert.equal((await result.getDocument('workspace-1', 'document-1'))?.revision, 2);
    assert.equal((await result.listAudit('workspace-1')).filter(({ action }) => action === 'document.save').length, 2);
    await result.close();
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    rmSync(databasePath);
    rmdirSync(directory);
  }
});

test('prevents a published revision pointer from referencing another document', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'create-document-1',
    expectedRevision: null,
    content: { title: 'First' },
  });
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-2',
    actor: owner,
    mutationId: 'create-document-2',
    expectedRevision: null,
    content: { title: 'Second' },
  });

  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-2',
    actor: owner,
    mutationId: 'update-document-2',
    expectedRevision: 1,
    content: { title: 'Second document, revision two' },
  });
  await storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    revision: 1,
  });
  await assert.rejects(() => storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    revision: 2,
  }));
  assert.equal(await storage.getPublishedRevision('document-1'), 1);
  await storage.close();
});
