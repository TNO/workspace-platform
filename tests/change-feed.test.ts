import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createChangeFeed, ExpiredChangeCursorError, InvalidChangeCursorError } from '../apps/api/src/sync.js';
import { AuthorizationError, createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
const member = { issuer: 'https://identity.example.test/', subject: 'member' };
const admin = { issuer: 'https://identity.example.test/', subject: 'admin' };
const secret = 'a-test-secret-long-enough-for-the-change-cursor-encryption';

async function setup() {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member, role: 'member' });
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member: admin, role: 'admin' });
  return storage;
}

async function saveAndPublish(
  storage: ReturnType<typeof createSqliteStorage>,
  documentId: string,
  revision: number | null,
  mutationId: string,
  title: string,
) {
  const document = await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId,
    actor: owner,
    mutationId,
    expectedRevision: revision,
    content: { title },
  });
  await storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId,
    actor: owner,
    revision: document.revision,
  });
}

test('provides a consistent snapshot watermark and paginates only authorized published revisions', async () => {
  const storage = await setup();
  await saveAndPublish(storage, 'document-1', null, 'create-1', 'One');
  await saveAndPublish(storage, 'document-2', null, 'create-2', 'Two');

  const feed = createChangeFeed(storage, secret);
  const initial = await feed.snapshot('workspace-1', member);
  assert.equal(initial.documents.length, 2);
  assert.ok(initial.watermark > 0);

  await saveAndPublish(storage, 'document-1', 1, 'update-1', 'One updated');
  const page = await feed.readPage('workspace-1', member, initial.cursor, 1);
  assert.deepEqual(page.changes, []);
  assert.equal(page.resetRequired, false);
  assert.ok(page.cursor);

  const next = await feed.readPage('workspace-1', member, page.cursor!, 1);
  assert.equal(next.changes.length, 1);
  assert.deepEqual(next.changes[0]?.document.content, { title: 'One updated' });
  assert.equal(next.resetRequired, false);
  await storage.close();
});

test('forces resnapshot on grant revocation and rejects cursors after membership removal', async () => {
  const storage = await setup();
  await saveAndPublish(storage, 'document-1', null, 'create-1', 'One');
  await storage.grantDocumentAccess({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    grantee: admin,
    permission: 'read',
    granted: true,
  });
  let now = 1_800_000_000_000;
  const feed = createChangeFeed(storage, secret, { now: () => now, cursorLifetimeMs: 60_000 });
  const snapshot = await feed.snapshot('workspace-1', admin);
  assert.equal(snapshot.documents.length, 1);

  await storage.grantDocumentAccess({
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    grantee: admin,
    permission: 'read',
    granted: false,
  });
  const revokedGrant = await feed.readPage('workspace-1', admin, snapshot.cursor);
  assert.equal(revokedGrant.resetRequired, true);
  assert.equal(revokedGrant.cursor, null);

  const memberSnapshot = await feed.snapshot('workspace-1', member);
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member, role: null });
  await assert.rejects(() => feed.readPage('workspace-1', member, memberSnapshot.cursor), AuthorizationError);

  now += 60_001;
  await assert.rejects(() => feed.readPage('workspace-1', admin, snapshot.cursor), ExpiredChangeCursorError);
  await assert.rejects(() => feed.readPage('workspace-1', admin, `${snapshot.cursor}x`), InvalidChangeCursorError);
  await storage.close();
});
