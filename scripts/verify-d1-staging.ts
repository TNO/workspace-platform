import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getPlatformProxy, unstable_readConfig } from 'wrangler';
import { createD1Storage, type D1Database } from '../packages/storage-d1/src/index.js';
import { AuthorizationError, RevisionConflictError } from '../packages/storage-contract/src/index.js';
import { LATEST_SCHEMA_VERSION } from '../packages/storage-sql/src/migrations.js';

const configPath = process.argv[2];
if (!configPath || process.argv[3] !== '--confirm-remote-staging') {
  throw new Error('Usage: tsx scripts/verify-d1-staging.ts <wrangler-config> --confirm-remote-staging');
}
const config = unstable_readConfig({ config: configPath });
const binding = config.d1_databases.find(database => database.binding === 'DB');
if (!config.name?.endsWith('-staging') || !binding?.database_name?.endsWith('-staging') || !binding.remote) {
  throw new Error('Remote verification requires an explicitly remote DB binding and staging Worker/database names.');
}

const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, remoteBindings: true, persist: false });
try {
  const storage = createD1Storage(proxy.env.DB);
  await storage.migrate();
  const schema = await storage.schemaVersion();
  assert.equal(schema, LATEST_SCHEMA_VERSION);
  const id = `staging-contract-${randomUUID()}`;
  const owner = { issuer: 'https://staging-test.invalid/', subject: `${id}-owner` };
  const editor = { issuer: owner.issuer, subject: `${id}-editor` };
  await storage.registerUser(owner, new Date().toISOString());
  const profile = await storage.registerUser(owner, new Date().toISOString(), 'synthetic@example.invalid', 'Synthetic owner');
  assert.equal(profile.displayName, 'Synthetic owner');
  assert.equal(profile.verifiedEmail, 'synthetic@example.invalid');
  await storage.createWorkspace({ id, name: 'Synthetic staging verification', owner });
  const save = (writer: string, expectedRevision: number | null) => ({
    workspaceId: id, documentId: id, actor: owner, mutationId: `${id}-${writer}`,
    expectedRevision, content: { synthetic: true, writer },
  });
  await storage.saveDocument(save('initial', null));
  const outcomes = await Promise.allSettled([
    storage.saveDocument(save('first', 1)),
    createD1Storage(proxy.env.DB).saveDocument(save('second', 1)),
  ]);
  assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
  const rejected = outcomes.find(result => result.status === 'rejected');
  assert.ok(
    rejected?.status === 'rejected' && rejected.reason instanceof RevisionConflictError,
    `Expected RevisionConflictError; received ${rejected?.status === 'rejected' ? String(rejected.reason) : 'no rejection'}`,
  );
  assert.equal((await storage.getDocument(id, id))?.revision, 2);
  assert.equal((await storage.listAudit(id)).filter(entry => entry.action === 'document.save').length, 2);
  const watermark = await storage.changeWatermark(id);

  const guard = `staging_guard_${randomUUID().replaceAll('-', '')}`;
  await proxy.env.DB.prepare(`CREATE TRIGGER ${guard}
    BEFORE INSERT ON audit_log WHEN NEW.entity_id = '${id}' AND NEW.action = 'document.save'
    BEGIN SELECT RAISE(ABORT, 'synthetic staging rollback check'); END`).run();
  try {
    await assert.rejects(storage.saveDocument(save('must-rollback', 2)));
    assert.equal((await storage.getDocument(id, id))?.revision, 2);
    assert.equal((await storage.listAudit(id)).filter(entry => entry.action === 'document.save').length, 2);
    assert.equal(await storage.changeWatermark(id), watermark);
  } finally {
    await proxy.env.DB.prepare(`DROP TRIGGER ${guard}`).run();
  }

  await storage.setMembership({ workspaceId: id, actor: owner, member: editor, role: 'editor' });
  await storage.grantDocumentAccess({
    workspaceId: id, documentId: id, actor: owner, grantee: editor, permission: 'edit', granted: true,
  });
  await storage.saveDocument({ ...save('editor', 2), actor: editor });
  await storage.grantDocumentAccess({
    workspaceId: id, documentId: id, actor: owner, grantee: editor, permission: 'edit', granted: false,
  });
  await assert.rejects(
    storage.saveDocument({ ...save('revoked', 3), actor: editor }),
    AuthorizationError,
  );
  assert.equal((await storage.getDocument(id, id))?.revision, 3);
  console.log(JSON.stringify({
    database: binding.database_name, schema, syntheticWorkspace: id,
    checks: ['profile registration and sync', 'concurrent revision conflict', 'atomic audit-failure rollback', 'grant revocation'],
  }));
} finally {
  await proxy.dispose();
}
