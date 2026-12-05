import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import { Miniflare } from 'miniflare';
import {
  AuthorizationError,
  createPostgresStorage,
  RevisionConflictError,
} from '../packages/storage-postgres/src/index.js';
import { PostgresDatabase } from '../packages/storage-postgres/src/database.js';
import { createD1Storage } from '../packages/storage-d1/src/index.js';
import { stateChecksum } from '../packages/migration/src/manifest.js';
import { PrivacyPolicyError, type WorkspaceStorage } from '../packages/storage-contract/src/index.js';
import { LATEST_SCHEMA_VERSION } from '../packages/storage-sql/src/migrations.js';

const enabled = process.env.POSTGRES_INTEGRATION === '1';
const skip = enabled ? false : 'Set POSTGRES_INTEGRATION=1 to run the local Docker PostgreSQL contract.';
const pools: Array<ReturnType<typeof createPostgresStorage>> = [];
let containerId: string | undefined;
let connectionString: string;
let storage: ReturnType<typeof createPostgresStorage> | undefined;
let recovery: { workspaceId: string; documentId: string } | undefined;

function docker(args: string[], env: Record<string, string> = {}, input?: Buffer): Buffer {
  const result = spawnSync('docker', args, {
    env: { ...process.env, ...env },
    encoding: 'buffer',
    input,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Docker command failed (${result.status}): ${result.stderr.toString('utf8')}`);
  }
  return result.stdout;
}

function newPool(database = 'workspace') {
  const pool = createPostgresStorage({
    connectionString: connectionString.replace(/\/workspace$/u, `/${database}`),
  });
  pools.push(pool);
  return pool;
}

function requireStorage() {
  if (!storage) throw new Error('PostgreSQL integration fixture did not start.');
  return storage;
}

async function createWorkspace(name: string) {
  const database = requireStorage();
  const owner = { issuer: 'https://identity.synthetic.test/', subject: `owner-${randomUUID()}` };
  const workspaceId = randomUUID();
  await database.createWorkspace({ id: workspaceId, name, owner });
  return { owner, workspaceId };
}

before(async () => {
  if (!enabled) return;
  const name = `workspace-postgres-contract-${process.pid}-${randomUUID().slice(0, 8)}`;
  const password = randomBytes(32).toString('hex');
  containerId = docker([
    'run', '--name', name, '--detach', '--publish', '127.0.0.1::5432',
    '--env', 'POSTGRES_USER=workspace', '--env', 'POSTGRES_DB=workspace',
    '--env', 'POSTGRES_PASSWORD', 'postgres:17-bookworm',
  ], { POSTGRES_PASSWORD: password }).toString('utf8').trim();
  assert.match(containerId, /^[a-f0-9]{12,64}$/u);
  const mappedPort = docker(['port', containerId, '5432/tcp'])
    .toString('utf8').trim().match(/127\.0\.0\.1:(\d+)/u)?.[1];
  assert.ok(mappedPort, 'PostgreSQL must bind an ephemeral loopback port');
  connectionString = `postgresql://workspace:${password}@127.0.0.1:${mappedPort}/workspace`;
  storage = newPool();
  let ready = false;
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      await storage.schemaVersion();
      ready = true;
      break;
    } catch {
      await sleep(1_000);
    }
  }
  assert.ok(ready, 'ephemeral PostgreSQL container should become ready');
});

after(async () => {
  await Promise.all(pools.map(pool => pool.close().catch(() => undefined)));
  pools.length = 0;
  if (containerId) {
    const result = spawnSync('docker', ['rm', '--force', containerId], { encoding: 'utf8' });
    if (result.error) throw result.error;
  }
});

test('upgrades an initial PostgreSQL schema without losing workspace data', { skip, timeout: 120_000 }, async () => {
  const database = requireStorage();
  await database.migrate(1);
  const { owner, workspaceId } = await createWorkspace('Synthetic migration fixture');
  assert.equal(await database.schemaVersion(), 1);
  await database.migrate();
  assert.equal(await database.schemaVersion(), LATEST_SCHEMA_VERSION);
  assert.deepEqual((await database.getWorkspace(workspaceId))?.owner, owner);
});

test('PostgreSQL serializes editing holds against retention deletion', { skip, timeout: 120_000 }, async () => {
  const database = requireStorage();
  const concurrent = newPool();
  const { owner, workspaceId } = await createWorkspace('Editing hold race');
  await database.setPrivacyPolicy({ workspaceId, actor: owner, version: 0, retentionDays: 1,
    purgeAfterDays: 1, legalHold: false, updatedAt: '2020-01-01T00:00:00.000Z' });
  for (let index = 0; index < 5; index++) {
    const documentId = randomUUID();
    const id = randomUUID();
    await database.saveDocument({ workspaceId, documentId, actor: owner, mutationId: randomUUID(),
      expectedRevision: null, content: {}, updatedAt: '2020-01-01T00:00:00.000Z' });
    const [hold] = await Promise.allSettled([
      concurrent.createEditingHold(workspaceId, documentId, owner, id, '2024-01-01T00:00:00.000Z'),
      database.runRetention(workspaceId, owner, 1, '2024-01-01T00:00:00.000Z', 25),
    ]);
    if (hold.status === 'fulfilled') {
      assert.ok(await database.getReadableDocument(workspaceId, documentId, owner, 'draft'));
      assert.equal((await database.listEditingHolds(workspaceId, owner, documentId))[0]?.id, id);
    } else {
      assert.equal(await database.getReadableDocument(workspaceId, documentId, owner, 'draft'), null);
    }
  }
});

test('PostgreSQL comments respect revision access and membership revocation', { skip }, async () => {
  const database = requireStorage();
  const { owner, workspaceId } = await createWorkspace('Comment authorization');
  const editor = { issuer: owner.issuer, subject: randomUUID() };
  const documentId = randomUUID();
  await database.setMembership({ workspaceId, actor: owner, member: editor, role: 'editor' });
  await database.saveDocument({ workspaceId, documentId, actor: owner, mutationId: randomUUID(), expectedRevision: null, content: {} });
  await database.grantDocumentAccess({ workspaceId, documentId, actor: owner, grantee: editor, permission: 'edit', granted: true });
  const input = { workspaceId, documentId, revision: 1, actor: editor, text: 'Review', itemReference: null,
    createdAt: '2030-01-01T00:00:00.000Z' };
  assert.equal((await database.addDocumentComment(input))?.text, 'Review');
  assert.equal((await database.listDocumentComments(workspaceId, documentId, 1, editor, 0))?.[0].text, 'Review');
  await database.setMembership({ workspaceId, actor: owner, member: editor, role: null });
  assert.equal(await database.listDocumentComments(workspaceId, documentId, 1, editor, 0), null);
  assert.equal(await database.addDocumentComment(input), null);
});

test('rolls back audit rows when a document compare-and-swap fails', { skip }, async () => {
  const database = requireStorage();
  const { owner, workspaceId } = await createWorkspace('Synthetic rollback fixture');
  const document = await database.saveDocument({
    workspaceId, documentId: randomUUID(), actor: owner,
    mutationId: randomUUID(), expectedRevision: null, content: { title: 'Original' },
  });
  const before = (await database.listAudit(workspaceId)).length;
  await assert.rejects(() => database.saveDocument({
    workspaceId, documentId: document.id, actor: owner,
    mutationId: randomUUID(), expectedRevision: 0, content: { title: 'Stale' },
  }), RevisionConflictError);
  assert.equal((await database.listAudit(workspaceId)).length, before);
  assert.equal((await database.getDocument(workspaceId, document.id))?.revision, 1);
});

test('enforces legal hold and purges only eligible documents and receipts', { skip }, async () => {
  const database = requireStorage();
  const { owner, workspaceId } = await createWorkspace('Synthetic receipt fixture');
  const deletedId = randomUUID();
  const retainedId = randomUUID();
  const retainedMutation = randomUUID();
  for (const [documentId, mutationId, updatedAt] of [
    [deletedId, randomUUID(), '2020-01-01T00:00:00.000Z'],
    [retainedId, retainedMutation, '2024-01-01T00:00:00.000Z'],
  ]) {
    await database.saveDocument({
      workspaceId, documentId: documentId!, actor: owner,
      mutationId: mutationId!, expectedRevision: null, content: { title: documentId! }, updatedAt,
    });
  }
  await database.setPrivacyPolicy({
    workspaceId, actor: owner, version: 0, retentionDays: 30, purgeAfterDays: 7,
    legalHold: true, updatedAt: '2021-01-01T00:00:00.000Z',
  });
  const heldPlan = await database.planRetention(workspaceId, owner, '2021-01-01T00:00:00.000Z', 10);
  assert.equal(heldPlan.legalHold, true);
  assert.deepEqual(heldPlan.candidates, []);
  const heldAuditCount = (await database.listAudit(workspaceId)).length;
  await assert.rejects(database.runRetention(workspaceId, owner, 1, '2021-01-01T00:00:00.000Z', 10),
    (error: unknown) => error instanceof PrivacyPolicyError && error.code === 'legal_hold');
  await assert.rejects(database.deleteDocument({
    workspaceId, documentId: deletedId, actor: owner, mutationId: randomUUID(), expectedRevision: 1,
  }), (error: unknown) => error instanceof PrivacyPolicyError && error.code === 'legal_hold');
  assert.ok(await database.getDocument(workspaceId, deletedId));
  assert.equal((await database.listAudit(workspaceId)).length, heldAuditCount);
  await database.setPrivacyPolicy({
    workspaceId, actor: owner, version: 1, retentionDays: 30, purgeAfterDays: 7,
    legalHold: false, updatedAt: '2021-01-01T00:00:00.000Z',
  });
  assert.equal((await database.runRetention(workspaceId, owner, 2, '2021-01-01T00:00:00.000Z', 10)).candidates[0]?.action, 'delete');
  assert.equal((await database.runRetention(workspaceId, owner, 2, '2021-02-01T00:00:00.000Z', 10)).candidates[0]?.action, 'purge');
  const driver = new PostgresDatabase({ connectionString });
  try {
    assert.equal(await driver.get('SELECT id FROM documents WHERE workspace_id = ? AND id = ?', workspaceId, deletedId), undefined);
    assert.equal((await driver.all('SELECT revision FROM document_revisions WHERE document_id = ?', deletedId)).length, 0);
    assert.ok(await database.getDocument(workspaceId, retainedId));
    const receipts = await driver.all('SELECT result_json FROM mutation_receipts WHERE workspace_id = ?', workspaceId);
    assert.equal(receipts.length, 1);
    assert.equal(JSON.parse(String(receipts[0]?.result_json)).id, retainedId);
    const replay = await database.saveDocument({
      workspaceId, documentId: retainedId, actor: owner, mutationId: retainedMutation,
      expectedRevision: null, content: { title: retainedId }, updatedAt: '2024-01-01T00:00:00.000Z',
    });
    assert.equal(replay.revision, 1);
  } finally {
    await driver.close();
  }
});

test('preserves draft and published authorization through D1 to PostgreSQL and back', { skip, timeout: 120_000 }, async () => {
  const postgres = requireStorage();
  const runtime = new Miniflare({
    modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2025-01-01', d1Databases: { SOURCE: 'pg-roundtrip-source', TARGET: 'pg-roundtrip-target' },
  });
  const source = createD1Storage(await runtime.getD1Database('SOURCE'));
  const restored = createD1Storage(await runtime.getD1Database('TARGET'));
  const issuer = 'https://identity.synthetic.test/';
  const owner = { issuer, subject: `owner-${randomUUID()}` };
  const admin = { issuer, subject: `admin-${randomUUID()}` };
  const editor = { issuer, subject: `editor-${randomUUID()}` };
  const member = { issuer, subject: `member-${randomUUID()}` };
  const workspaceId = randomUUID();
  const documentId = randomUUID();
  const at = '2030-01-01T00:00:00.000Z';
  const operator = 'os:synthetic-postgres-roundtrip';
  const published = { title: 'Published', items: [{ type: 'synthetic' }] };
  const draft = { title: 'Private draft', items: [{ type: 'changed' }] };

  async function checkSemantics(database: WorkspaceStorage) {
    assert.equal((await database.getMembership(workspaceId, admin))?.role, 'admin');
    assert.equal(await database.getReadableDocument(workspaceId, documentId, admin, 'draft'), null);
    assert.equal(await database.getReadableDocument(workspaceId, documentId, admin, 'published'), null);
    assert.equal(await database.getReadableDocument(workspaceId, documentId, member, 'draft'), null);
    assert.deepEqual((await database.getReadableDocument(workspaceId, documentId, member, 'published'))?.content, published);
    assert.equal((await database.getReadableDocument(workspaceId, documentId, member, 'published'))?.revision, 1);
    assert.deepEqual((await database.getReadableDocument(workspaceId, documentId, editor, 'draft'))?.content, draft);
    assert.equal((await database.getReadableDocument(workspaceId, documentId, editor, 'draft'))?.revision, 2);
    assert.equal((await database.listWorkspaceDocuments(workspaceId, editor))[0]?.permission, 'edit');
    assert.deepEqual((await database.getReadableDocument(workspaceId, documentId, owner, 'draft'))?.content, draft);
  }

  try {
    await Promise.all([source.migrate(), restored.migrate()]);
    await source.createWorkspace({ id: workspaceId, name: 'Synthetic migration', owner });
    await source.setMembership({ workspaceId, actor: owner, member: admin, role: 'admin' });
    await source.setMembership({ workspaceId, actor: owner, member: editor, role: 'editor' });
    await source.setMembership({ workspaceId, actor: owner, member, role: 'member' });
    await source.saveDocument({ workspaceId, documentId, actor: owner, mutationId: randomUUID(), expectedRevision: null, content: published });
    await source.publishDocument({ workspaceId, documentId, actor: owner, revision: 1 });
    await source.saveDocument({ workspaceId, documentId, actor: owner, mutationId: randomUUID(), expectedRevision: 1, content: draft });
    await source.grantDocumentAccess({ workspaceId, documentId, actor: owner, grantee: editor, permission: 'edit', granted: true });
    await checkSemantics(source);

    const state = await source.exportMigration([workspaceId], operator);
    await postgres.validateMigration(state, operator);
    const staged = { id: randomUUID(), state, checksum: stateChecksum(state), operator, recordedAt: at };
    assert.equal((await postgres.stageMigration(staged)).status, 'staged');
    assert.equal(await postgres.getWorkspace(workspaceId), null);
    assert.equal((await postgres.commitMigration(staged.id, operator, at)).status, 'committed');
    await checkSemantics(postgres);

    const reverse = await postgres.exportMigration([workspaceId], operator);
    await restored.validateMigration(reverse, operator);
    const restoreId = randomUUID();
    assert.equal((await restored.stageMigration({
      id: restoreId, state: reverse, checksum: stateChecksum(reverse), operator, recordedAt: at,
    })).status, 'staged');
    assert.equal((await restored.commitMigration(restoreId, operator, at)).status, 'committed');
    await checkSemantics(restored);
    const updated = await restored.saveDocument({
      workspaceId, documentId, actor: editor, mutationId: randomUUID(), expectedRevision: 2,
      content: { title: 'Edited by restored grantee' },
    });
    assert.equal(updated.revision, 3);
    assert.deepEqual((await restored.getReadableDocument(workspaceId, documentId, member, 'published'))?.content, published);
  } finally {
    await Promise.all([source.close(), restored.close()]);
    await runtime.dispose();
  }
});

test('allows only one PostgreSQL writer to replace a given revision', { skip }, async () => {
  const database = requireStorage();
  const { owner, workspaceId } = await createWorkspace('Synthetic CAS fixture');
  const document = await database.saveDocument({
    workspaceId, documentId: randomUUID(), actor: owner,
    mutationId: randomUUID(), expectedRevision: null, content: { writer: 'initial' },
  });
  recovery = { workspaceId, documentId: document.id };
  const first = newPool();
  const second = newPool();
  const results = await Promise.allSettled([
    first.saveDocument({
      workspaceId, documentId: document.id, actor: owner,
      mutationId: randomUUID(), expectedRevision: 1, content: { writer: 'first' },
    }),
    second.saveDocument({
      workspaceId, documentId: document.id, actor: owner,
      mutationId: randomUUID(), expectedRevision: 1, content: { writer: 'second' },
    }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected'
    && result.reason instanceof RevisionConflictError).length, 1);
});

test('serializes last-admin and membership-revocation races with writes', { skip }, async () => {
  const database = requireStorage();
  const { owner, workspaceId } = await createWorkspace('Synthetic authorization fixture');
  const firstAdmin = { issuer: owner.issuer, subject: `admin-${randomUUID()}` };
  const secondAdmin = { issuer: owner.issuer, subject: `admin-${randomUUID()}` };
  await database.setMembership({ workspaceId, actor: owner, member: firstAdmin, role: 'admin' });
  await database.setMembership({ workspaceId, actor: owner, member: secondAdmin, role: 'admin' });
  const first = newPool();
  const second = newPool();
  const adminRace = await Promise.allSettled([
    first.setMembership({ workspaceId, actor: owner, member: firstAdmin, role: null }),
    second.setMembership({ workspaceId, actor: owner, member: secondAdmin, role: null }),
  ]);
  assert.equal(adminRace.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(adminRace.filter(result => result.status === 'rejected'
    && result.reason instanceof AuthorizationError).length, 1);

  const editor = { issuer: owner.issuer, subject: `editor-${randomUUID()}` };
  await database.setMembership({ workspaceId, actor: owner, member: editor, role: 'editor' });
  const document = await first.saveDocument({
    workspaceId, documentId: randomUUID(), actor: editor,
    mutationId: randomUUID(), expectedRevision: null, content: { title: 'Editor draft' },
  });
  const currentRevision = document.revision;
  const beforeRace = (await database.listAudit(workspaceId)).length;
  const revocationRace = await Promise.allSettled([
    second.saveDocument({
      workspaceId, documentId: document.id, actor: editor,
      mutationId: randomUUID(), expectedRevision: currentRevision, content: { title: 'Racing write' },
    }),
    database.setMembership({ workspaceId, actor: owner, member: editor, role: null }),
  ]);
  assert.ok(revocationRace.every(result => result.status === 'fulfilled'
    || result.reason instanceof AuthorizationError || result.reason instanceof RevisionConflictError));
  const afterRace = await database.getDocument(workspaceId, document.id);
  assert.ok(afterRace);
  const beforeRejectedWrite = (await database.listAudit(workspaceId)).length;
  await assert.rejects(() => second.saveDocument({
    workspaceId, documentId: document.id, actor: editor,
    mutationId: randomUUID(), expectedRevision: afterRace.revision, content: { title: 'After revocation' },
  }), AuthorizationError);
  assert.equal((await database.listAudit(workspaceId)).length, beforeRejectedWrite);
  assert.ok(beforeRejectedWrite >= beforeRace);
});

test('restores a synthetic PostgreSQL dump and recovers a document', { skip, timeout: 120_000 }, async () => {
  assert.ok(containerId && recovery);
  const dump = docker(['exec', containerId, 'pg_dump', '-U', 'workspace', '-Fc', 'workspace']);
  assert.ok(dump.length > 0);
  docker(['exec', containerId, 'createdb', '-U', 'workspace', 'workspace_restore']);
  docker(['exec', '-i', containerId, 'pg_restore', '-U', 'workspace',
    '-d', 'workspace_restore', '--clean', '--if-exists'], {}, dump);
  const restored = newPool('workspace_restore');
  const document = await restored.getDocument(recovery.workspaceId, recovery.documentId);
  assert.ok(document);
  assert.equal(document.revision, 2);
});

test('PostgreSQL serializes instance catalogue publication and preserves historical versions', { skip, timeout: 120_000 }, async () => {
  const database = requireStorage();
  const concurrent = newPool();
  const { owner, workspaceId } = await createWorkspace('Instance catalogue');
  const member = { issuer: owner.issuer, subject: randomUUID() };
  await database.setMembership({ workspaceId, actor: owner, member, role: 'member' });
  const publications = await Promise.allSettled([
    database.saveInstanceCatalogue({ actor: owner, expectedVersion: null, catalogueVersion: 'catalogue-a',
      content: { taxonomy: ['a'] }, createdAt: new Date().toISOString() }),
    concurrent.saveInstanceCatalogue({ actor: owner, expectedVersion: null, catalogueVersion: 'catalogue-b',
      content: { taxonomy: ['b'] }, createdAt: new Date().toISOString() }),
  ]);
  assert.equal(publications.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = publications.find(result => result.status === 'rejected');
  assert.ok(rejected && rejected.status === 'rejected');
  assert.ok(rejected.reason instanceof RevisionConflictError);
  const latest = await database.getInstanceCatalogue(member);
  assert.ok(latest);
  assert.deepEqual(await database.getInstanceCatalogue(member, latest.catalogueVersion), latest);
  const repeatedVersion = await Promise.allSettled([
    database.saveInstanceCatalogue({ actor: owner, expectedVersion: latest.catalogueVersion,
      catalogueVersion: 'catalogue-repeated', content: { taxonomy: ['repeated-a'] },
      createdAt: new Date().toISOString() }),
    concurrent.saveInstanceCatalogue({ actor: owner, expectedVersion: latest.catalogueVersion,
      catalogueVersion: 'catalogue-repeated', content: { taxonomy: ['repeated-b'] },
      createdAt: new Date().toISOString() }),
  ]);
  assert.equal(repeatedVersion.filter(result => result.status === 'fulfilled').length, 1);
  const repeatedRejection = repeatedVersion.find(result => result.status === 'rejected');
  assert.ok(repeatedRejection && repeatedRejection.status === 'rejected');
  assert.ok(repeatedRejection.reason instanceof RevisionConflictError);
  await assert.rejects(database.exportMigration([workspaceId], 'test operator'), /catalogue reconciliation is not implemented/u);
});
