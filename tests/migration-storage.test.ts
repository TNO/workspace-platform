import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Miniflare } from 'miniflare';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';
import { createD1Storage } from '../packages/storage-d1/src/index.js';
import { stateChecksum, validateMigrationState } from '../packages/migration/src/manifest.js';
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
    await source.addDocumentComment({ workspaceId: 'restore', documentId: 'deleted', revision: 1,
      actor: owner, text: 'comment-retained-until-purge', itemReference: null, createdAt });
    await source.setPrivacyPolicy({ workspaceId: 'restore', actor: owner, version: 0,
      retentionDays: 1, purgeAfterDays: 1, legalHold: false, updatedAt: createdAt });
    await source.runRetention('restore', owner, 1, deletedAt, 25);
    const backup = await source.exportMigration(['restore'], operator);
    const invalid = structuredClone(backup);
    invalid.tables.document_comments[0].text = ' ';
    assert.throws(() => validateMigrationState(invalid), /invalid document comment/i);
    await restored.stageMigration({ id: 'restore-job', state: backup, checksum: stateChecksum(backup), operator, recordedAt: deletedAt });
    await restored.commitMigration('restore-job', operator, deletedAt);
    assert.equal(await restored.getReadableDocument('restore', 'deleted', owner, 'draft'), null);
    assert.equal((await restored.getPrivacyPolicy('restore', { actor: owner, platformAdministrator: false })).purgeAfterDays, 1);
    await restored.runRetention('restore', owner, 1, purgedAt, 25);
    const afterPurge = await restored.exportMigration(['restore'], operator);
    assert.equal(afterPurge.tables.documents.length, 0);
    assert.equal(afterPurge.tables.document_revisions.length, 0);
    assert.equal(afterPurge.tables.document_comments.length, 0);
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
    await source.addDocumentComment({ workspaceId: 'beta', documentId: 'document', revision: 1,
      actor: recipient, text: 'Shared feedback', itemReference: 'item-1', createdAt: at });
    const holdId = '00000000-0000-4000-8000-000000000001';
    await source.createEditingHold('alpha', 'document', editor, holdId, at);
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
    assert.equal((await target.listDocumentComments('beta', 'document', 1, recipient, 0))?.[0].text, 'Shared feedback');
    assert.equal((await target.listEditingHolds('alpha', editor, 'document'))[0]?.id, holdId);
    const reverse = await target.exportMigration(['alpha', 'beta'], operator);
    await restored.stageMigration({ ...input, id: 'reverse', state: reverse, checksum: stateChecksum(reverse) });
    await restored.commitMigration('reverse', operator, at);
    assert.equal(await restored.getReadableDocument('alpha', 'document', admin, 'draft'), null);
    assert.deepEqual((await restored.getReadableDocument('alpha', 'document', editor, 'draft'))?.content,
      { title: 'Private draft', items: [{ type: 'different-domain' }] });
    assert.deepEqual(await restored.listReceivedDocuments('beta', recipient), await target.listReceivedDocuments('beta', recipient));
    assert.equal((await restored.listEditingHolds('alpha', editor, 'document'))[0]?.id, holdId);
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

test('version-ten and version-eleven backups with documents remain restorable', async () => {
  const source = createSqliteStorage(new DatabaseSync(':memory:'));
  const target = createSqliteStorage(new DatabaseSync(':memory:'));
  const target11 = createSqliteStorage(new DatabaseSync(':memory:'));
  const runtime = new Miniflare({
    modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2025-01-01', d1Databases: { DB: 'legacy-comments', DB11: 'legacy-comments-11' },
  });

  const d1 = createD1Storage(await runtime.getD1Database('DB'));
  const d1v11 = createD1Storage(await runtime.getD1Database('DB11'));
  const owner = { issuer: 'https://identity.example.test/', subject: 'legacy-owner' };
  const at = '2030-01-01T00:00:00.000Z';
  try {
    await Promise.all([source.migrate(), target.migrate(), target11.migrate(), d1.migrate(), d1v11.migrate()]);
    await source.createWorkspace({ id: 'legacy', name: 'Legacy', owner });
    await source.saveDocument({ workspaceId: 'legacy', documentId: 'doc', actor: owner,
      mutationId: 'legacy-create', expectedRevision: null, content: { title: 'Preserved' }, updatedAt: at });
    await source.addDocumentComment({ workspaceId: 'legacy', documentId: 'doc', revision: 1,
      actor: owner, text: 'Preserved comment', itemReference: null, createdAt: at });
    const state = await source.exportMigration(['legacy'], 'operator');
    const { document_comments: _comments, document_editing_holds: _holds, ...tables } = state.tables;
    assert.equal(_comments.length, 1);
    assert.deepEqual(_holds, []);
    const legacy = { schemaVersion: 10, tables };
    validateMigrationState(legacy);
    await target.stageMigration({ id: 'legacy', state: legacy, checksum: stateChecksum(legacy), operator: 'operator', recordedAt: at });
    await target.commitMigration('legacy', 'operator', at);
    assert.equal((await target.getWorkspace('legacy'))?.name, 'Legacy');
    await d1.stageMigration({ id: 'legacy', state: legacy, checksum: stateChecksum(legacy), operator: 'operator', recordedAt: at });
    await d1.commitMigration('legacy', 'operator', at);
    assert.equal((await d1.getWorkspace('legacy'))?.name, 'Legacy');
    for (const storage of [target, d1]) {
      assert.deepEqual((await storage.getReadableDocument('legacy', 'doc', owner, 'draft'))?.content, { title: 'Preserved' });
      assert.deepEqual(await storage.listDocumentComments('legacy', 'doc', 1, owner, 0), []);
    }
    const legacy11 = { schemaVersion: 11, tables: { ...tables, document_comments: _comments } };
    validateMigrationState(legacy11);
    for (const storage of [target11, d1v11]) {
      await storage.stageMigration({ id: 'legacy11', state: legacy11, checksum: stateChecksum(legacy11), operator: 'operator', recordedAt: at });
      await storage.commitMigration('legacy11', 'operator', at);
      assert.equal((await storage.listDocumentComments('legacy', 'doc', 1, owner, 0))?.[0].text, 'Preserved comment');
      assert.deepEqual(await storage.listEditingHolds('legacy', owner, 'doc'), []);
    }
  } finally {
    await Promise.all([source.close(), target.close(), target11.close(), d1.close(), d1v11.close()]);
    await runtime.dispose();
  }
});

test('version-twelve holds survive import and rollback with an active target catalogue', async () => {
  const runtime = new Miniflare({
    modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2025-01-01', d1Databases: { DB: 'migration-catalogue-target' },
  });
  const source = createSqliteStorage(new DatabaseSync(':memory:'));
  const sqlite = createSqliteStorage(new DatabaseSync(':memory:'));
  const d1 = createD1Storage(await runtime.getD1Database('DB'));
  const owner = { issuer: 'https://identity.example.test/', subject: 'migration-owner' };
  const at = '2030-01-01T00:00:00.000Z';
  const hold = '00000000-0000-4000-8000-000000000001';
  try {
    await Promise.all([source.migrate(), sqlite.migrate(), d1.migrate()]);
    await source.createWorkspace({ id: 'imported', name: 'Imported', owner });
    await source.saveDocument({ workspaceId: 'imported', documentId: 'held', actor: owner,
      mutationId: 'create-held', expectedRevision: null, content: {}, updatedAt: at });
    await source.createEditingHold('imported', 'held', owner, hold, at);
    const state = { ...await source.exportMigration(['imported'], 'operator'), schemaVersion: 12 };
    for (const target of [sqlite, d1]) {
      await target.createWorkspace({ id: 'existing', name: 'Existing', owner });
      await target.saveInstanceCatalogue({ actor: owner, expectedVersion: null, catalogueVersion: 'active',
        content: {}, createdAt: at });
      await target.stageMigration({ id: 'import', state, checksum: stateChecksum(state), operator: 'operator', recordedAt: at });
      await target.commitMigration('import', 'operator', at);
      assert.equal((await target.listEditingHolds('imported', owner, 'held'))[0]?.id, hold);
      await assert.rejects(target.exportMigration(['imported'], 'operator'), /catalogue reconciliation is not implemented/u);
      assert.equal((await target.rollbackMigration('import', 'operator', at)).status, 'rolled-back');
    }
  } finally {
    await Promise.all([source.close(), sqlite.close(), d1.close()]);
    await runtime.dispose();
  }
});
