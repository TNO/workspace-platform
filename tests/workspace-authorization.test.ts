import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  RevisionConflictError,
  createSqliteStorage,
} from '../packages/storage-sqlite/src/index.js';

const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
const admin = { issuer: 'https://identity.example.test/', subject: 'admin' };
const editor = { issuer: 'https://identity.example.test/', subject: 'editor' };
const member = { issuer: 'https://identity.example.test/', subject: 'member' };

async function setup() {
  const db = new DatabaseSync(':memory:');
  const storage = createSqliteStorage(db);
  await storage.migrate();
  await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  return { db, storage };
}

test('enforces role boundaries and requires an explicit grant for admin content access', async () => {
  const { storage } = await setup();
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member: admin, role: 'admin' });
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member: editor, role: 'editor' });
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member, role: 'member' });

  await assert.rejects(() => storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'member-created',
    actor: member,
    mutationId: 'member-create',
    expectedRevision: null,
    content: { title: 'Not allowed' },
  }), AuthorizationError);

  const draft = await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'editor-created',
    actor: editor,
    mutationId: 'editor-create',
    expectedRevision: null,
    content: { title: 'Private draft' },
  });
  assert.equal(draft.revision, 1);
  assert.equal((await storage.getReadableDocument('workspace-1', 'editor-created', editor, 'draft'))?.id, 'editor-created');
  assert.equal(await storage.getReadableDocument('workspace-1', 'editor-created', member, 'draft'), null);
  assert.equal(await storage.getReadableDocument('workspace-1', 'editor-created', admin, 'draft'), null);

  await assert.rejects(() => storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId: 'editor-created',
    actor: editor,
    revision: 1,
  }), AuthorizationError);
  await storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId: 'editor-created',
    actor: admin,
    revision: 1,
  });
  assert.deepEqual((await storage.getReadableDocument('workspace-1', 'editor-created', member, 'published'))?.content,
    { title: 'Private draft' });
  assert.equal(await storage.getReadableDocument('workspace-1', 'editor-created', admin, 'published'), null);
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'editor-created',
    actor: editor,
    mutationId: 'editor-update',
    expectedRevision: 1,
    content: { title: 'Updated draft' },
  });
  assert.deepEqual((await storage.getReadableDocument('workspace-1', 'editor-created', member, 'published'))?.content,
    { title: 'Private draft' });
  await storage.publishDocument({
    workspaceId: 'workspace-1',
    documentId: 'editor-created',
    actor: admin,
    revision: 2,
  });
  assert.deepEqual((await storage.getReadableDocument('workspace-1', 'editor-created', member, 'published'))?.content,
    { title: 'Updated draft' });

  await storage.grantDocumentAccess({
    workspaceId: 'workspace-1',
    documentId: 'editor-created',
    actor: owner,
    grantee: admin,
    permission: 'read',
    granted: true,
  });
  assert.equal((await storage.getReadableDocument('workspace-1', 'editor-created', admin, 'published'))?.id, 'editor-created');
  await storage.close();
});

test('saves independent documents without advancing unrelated revisions', async () => {
  const { storage } = await setup();
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-a',
    actor: owner,
    mutationId: 'create-a',
    expectedRevision: null,
    content: { value: 'A1' },
  });
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-b',
    actor: owner,
    mutationId: 'create-b',
    expectedRevision: null,
    content: { value: 'B1' },
  });
  await storage.saveDocument({
    workspaceId: 'workspace-1',
    documentId: 'document-a',
    actor: owner,
    mutationId: 'update-a',
    expectedRevision: 1,
    content: { value: 'A2' },
  });

  assert.equal((await storage.getDocument('workspace-1', 'document-a'))?.revision, 2);
  assert.equal((await storage.getDocument('workspace-1', 'document-b'))?.revision, 1);
  assert.deepEqual((await storage.getDocument('workspace-1', 'document-b'))?.content, { value: 'B1' });
  await storage.close();
});

test('stores invitation hashes, requires verified-email match, expires, and rejects replay', async () => {
  const { db, storage } = await setup();
  const createdAt = '2030-01-01T00:00:00.000Z';
  const token = 'an-unpredictable-invitation-token-with-32-plus-characters';
  const invitation = await storage.createInvitation({
    id: 'invite-1',
    workspaceId: 'workspace-1',
    actor: owner,
    email: 'new.member@example.test',
    role: 'member',
    token,
    createdAt,
  });

  assert.equal(invitation.expiresAt, '2030-01-08T00:00:00.000Z');
  assert.equal('token' in invitation, false);
  const storedToken = db.prepare('SELECT token_hash FROM invitations WHERE id = ?').get('invite-1');
  assert.notEqual(storedToken?.token_hash, token);
  await assert.rejects(() => storage.acceptInvitation({
    invitationId: invitation.id,
    actor: member,
    verifiedEmail: 'someone.else@example.test',
    token,
    acceptedAt: '2030-01-02T00:00:00.000Z',
  }), InvitationRejectedError);

  assert.equal((await storage.acceptInvitation({
    invitationId: invitation.id,
    actor: member,
    verifiedEmail: 'new.member@example.test',
    token,
    acceptedAt: '2030-01-02T00:00:00.000Z',
  })).role, 'member');

  await assert.rejects(() => storage.acceptInvitation({
    invitationId: invitation.id,
    actor: member,
    verifiedEmail: 'new.member@example.test',
    token,
    acceptedAt: '2030-01-02T00:00:00.000Z',
  }), InvitationRejectedError);

  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member, role: null });
  const renewed = await storage.createInvitation({
    id: 'invite-renewed',
    workspaceId: 'workspace-1',
    actor: owner,
    email: 'new.member@example.test',
    role: 'member',
    token: 'renewed-unpredictable-invitation-token-with-32-plus-chars',
    createdAt: '2030-01-03T00:00:00.000Z',
  });
  assert.equal((await storage.acceptInvitation({
    invitationId: renewed.id,
    actor: member,
    verifiedEmail: 'NEW.MEMBER@example.test',
    token: 'renewed-unpredictable-invitation-token-with-32-plus-chars',
    acceptedAt: '2030-01-04T00:00:00.000Z',
  })).active, true);

  const expired = await storage.createInvitation({
    id: 'invite-expired',
    workspaceId: 'workspace-1',
    actor: owner,
    email: 'expired@example.test',
    role: 'editor',
    token: 'another-unpredictable-invitation-token-with-enough-entropy',
    createdAt,
  });
  await assert.rejects(() => storage.acceptInvitation({
    invitationId: expired.id,
    actor: editor,
    verifiedEmail: 'expired@example.test',
    token: 'another-unpredictable-invitation-token-with-enough-entropy',
    acceptedAt: '2030-01-08T00:00:00.000Z',
  }), InvitationRejectedError);
  await storage.close();
});

test('keeps document mutations idempotent and rejects a reused ID with different content', async () => {
  const { storage } = await setup();
  const initial = {
    workspaceId: 'workspace-1',
    documentId: 'document-1',
    actor: owner,
    mutationId: 'mutation-1',
    expectedRevision: null,
    content: { a: 1, b: 2 },
  };
  const saved = await storage.saveDocument(initial);
  const replay = await storage.saveDocument({ ...initial, content: { b: 2, a: 1 } });
  assert.deepEqual(replay, saved);
  assert.equal((await storage.listAudit('workspace-1')).filter(({ action }) => action === 'document.save').length, 1);

  await assert.rejects(() => storage.saveDocument({ ...initial, content: { a: 9 } }), MutationReplayError);
  await assert.rejects(() => storage.saveDocument({
    ...initial,
    mutationId: 'stale-mutation',
    expectedRevision: 0,
    content: { title: 'stale' },
  }), RevisionConflictError);
  await storage.close();
});

test('prevents concurrent demotion of all active administrators', async () => {
  const { storage } = await setup();
  const secondAdmin = { issuer: admin.issuer, subject: 'admin-2' };
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member: admin, role: 'admin' });
  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member: secondAdmin, role: 'admin' });

  await storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member: admin, role: 'member' });
  await assert.rejects(
    () => storage.setMembership({ workspaceId: 'workspace-1', actor: owner, member: secondAdmin, role: 'member' }),
    AuthorizationError,
  );
  assert.equal((await storage.getMembership('workspace-1', secondAdmin))?.role, 'admin');
  await storage.close();
});
