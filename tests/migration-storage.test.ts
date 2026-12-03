import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';
import { createD1Storage } from '../packages/storage-d1/src/index.js';
import { stateChecksum } from '../packages/migration/src/manifest.js';
import { RevisionConflictError } from '../packages/storage-contract/src/index.js';

test('restoring a post-deletion export retains tombstones and policy before bounded physical purge', async () => {
  const source = createSqliteStorage(new DatabaseSync(':memory:'));
  const restored = createSqliteStorage(new DatabaseSync(':memory:'));
  const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
  const operator = 'os:restore-fixture';
  const createdAt = '2030-01-01T00:00:00.000Z';
  const deletedAt = '2030-01-02T00:00:00.000Z';
  const purgedAt = '2030-01-03T00:00:00.000Z';
  try {
    await Promise.all([source.migrate(), restored.migrate()]);
    await source.createWorkspace({ id: 'restore', name: 'Restore fixture', owner, createdAt });
    await source.saveDocument({ workspaceId: 'restore', documentId: 'deleted', actor: owner,
      mutationId: 'create', expectedRevision: null, content: { private: 'retained-until-purge' }, updatedAt: createdAt });
    await source.setPrivacyPolicy({ workspaceId: 'restore', actor: owner, version: 0,
      retentionDays: 1, purgeAfterDays: 1, legalHold: false, updatedAt: createdAt });
    await source.runRetention('restore', owner, 1, deletedAt, 25);
    const backup = await source.exportMigration(['restore'], operator);
    await restored.stageMigration({ id: 'restore-job', state: backup, checksum: stateChecksum(backup), operator, recordedAt: deletedAt });
    await restored.commitMigration('restore-job', operator, deletedAt);
    assert.equal(await restored.getReadableDocument('restore', 'deleted', owner, 'draft'), null);
    assert.equal((await restored.getPrivacyPolicy('restore', { actor: owner, platformAdministrator: false })).purgeAfterDays, 1);
    await restored.runRetention('restore', owner, 1, purgedAt, 25);
    const afterPurge = await restored.exportMigration(['restore'], operator);
    assert.equal(afterPurge.tables.documents.length, 0);
    assert.equal(afterPurge.tables.document_revisions.length, 0);
    assert.ok(!JSON.stringify(afterPurge).includes('retained-until-purge'));
    await assert.rejects(restored.rollbackMigration('restore-job', operator, purgedAt), RevisionConflictError);
  } finally { await Promise.all([source.close(), restored.close()]); }
});

test('SQLite and local D1 migration round trips preserve published/draft access, sharing and resumable rollback', async () => {
  const runtime = new Miniflare({
    modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2025-01-01', d1Databases: { DB: 'migration-test' },
  });
  const source = createSqliteStorage(new DatabaseSync(':memory:'));
  const target = createD1Storage(await runtime.getD1Database('DB'));
  const restored = createSqliteStorage(new DatabaseSync(':memory:'));
  const issuer = 'https://identity.example.test/';
  const owner = { issuer, subject: 'owner' };
  const admin = { issuer, subject: 'admin' };
  const editor = { issuer, subject: 'editor' };
  const recipient = { issuer, subject: 'recipient' };
  const operator = 'os:migration-fixture:1000';
  const at = '2030-01-01T00:00:00.000Z';
  try {
    await Promise.all([source.migrate(), target.migrate(), restored.migrate()]);
    await source.registerUser(owner, at, 'owner@example.test', 'Source Owner');
    await target.registerUser(owner, at, 'owner@example.test', 'Target Owner');
    await source.createWorkspace({ id: 'alpha', name: 'Alpha', owner });
    await source.createWorkspace({ id: 'beta', name: 'Beta', owner });
    await source.setMembership({ workspaceId: 'alpha', actor: owner, member: admin, role: 'admin' });
    await source.setMembership({ workspaceId: 'alpha', actor: owner, member: editor, role: 'editor' });
    await source.setMembership({ workspaceId: 'beta', actor: owner, member: recipient, role: 'member' });
    await source.saveDocument({ workspaceId: 'alpha', documentId: 'document', actor: owner, mutationId: 'create',
      expectedRevision: null, content: { title: 'Published collection', items: [{ type: 'opaque' }] } });
    await source.publishDocument({ workspaceId: 'alpha', documentId: 'document', actor: owner, revision: 1 });
    await source.saveDocument({ workspaceId: 'alpha', documentId: 'document', actor: owner, mutationId: 'update',
      expectedRevision: 1, content: { title: 'Private draft', items: [{ type: 'different-domain' }] } });
    await source.grantDocumentAccess({ workspaceId: 'alpha', documentId: 'document', actor: owner,
      grantee: editor, permission: 'edit', granted: true });
    await source.offerShare({ id: 'share', sourceWorkspaceId: 'alpha', targetWorkspaceId: 'beta',
      documentId: 'document', actor: owner, allowFork: true });
    await source.acceptShare('beta', 'share', owner);
    await source.createInvitation({ id: 'invitation', workspaceId: 'alpha', actor: owner, email: 'invitee@example.test',
      role: 'member', token: 'never-export-this-invitation-secret-token' });
    const state = await source.exportMigration(['alpha', 'beta'], operator);
    const serialized = JSON.stringify(state);
    assert.ok(!serialized.includes('never-export-this-invitation-secret-token'));
    assert.ok(!serialized.includes('token_hash'));
    assert.ok(!serialized.includes('target_email_hash'));
    await target.validateMigration(state, operator);
    assert.equal(await target.getWorkspace('alpha'), null);
    const input = { id: 'import-alpha', state, checksum: stateChecksum(state), operator, recordedAt: at };
    const staged = await target.stageMigration(input);
    assert.deepEqual(await target.stageMigration(input), staged);
    assert.equal(await target.getWorkspace('alpha'), null);
    const modified = structuredClone(state);
    modified.tables.workspaces[0].name = 'Different';
    await assert.rejects(target.stageMigration({ ...input, state: modified, checksum: stateChecksum(modified) }), RevisionConflictError);
    const committed = await target.commitMigration(input.id, operator, at);
    assert.equal(committed.status, 'committed');
    assert.deepEqual(await target.commitMigration(input.id, operator, at), committed);
    assert.equal((await target.getUser(owner))?.displayName, 'Target Owner');
    assert.deepEqual((await target.getReadableDocument('alpha', 'document', owner, 'draft'))?.content,
      { title: 'Private draft', items: [{ type: 'different-domain' }] });
    assert.equal(await target.getReadableDocument('alpha', 'document', admin, 'draft'), null);
    assert.equal((await target.listWorkspaceDocuments('alpha', editor))[0].permission, 'edit');
    assert.deepEqual((await target.listReceivedDocuments('beta', recipient))[0].content,
      { title: 'Published collection', items: [{ type: 'opaque' }] });
    const reverse = await target.exportMigration(['alpha', 'beta'], operator);
    await restored.stageMigration({ ...input, id: 'reverse', state: reverse, checksum: stateChecksum(reverse) });
    await restored.commitMigration('reverse', operator, at);
    assert.equal(await restored.getReadableDocument('alpha', 'document', admin, 'draft'), null);
    assert.deepEqual((await restored.getReadableDocument('alpha', 'document', editor, 'draft'))?.content,
      { title: 'Private draft', items: [{ type: 'different-domain' }] });
    assert.deepEqual(await restored.listReceivedDocuments('beta', recipient), await target.listReceivedDocuments('beta', recipient));
    const rolledBack = await target.rollbackMigration(input.id, operator, at);
    assert.equal(rolledBack.status, 'rolled-back');
    assert.deepEqual(await target.rollbackMigration(input.id, operator, at), rolledBack);
    assert.equal(await target.getWorkspace('alpha'), null);
    assert.equal((await target.getUser(owner))?.displayName, 'Target Owner');
    await restored.updateDisplayName(owner, 'Edited after migration', at);
    await assert.rejects(restored.rollbackMigration('reverse', operator, at), RevisionConflictError);
  } finally {
    await Promise.all([source.close(), target.close(), restored.close()]);
    await runtime.dispose();
  }
});
