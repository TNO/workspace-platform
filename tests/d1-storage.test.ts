import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { Miniflare } from 'miniflare';
import { test } from 'node:test';
import {
  AuthorizationError,
  MigrationValidationError,
  PrivacyPolicyError,
  RevisionConflictError,
} from '../packages/storage-contract/src/index.js';
import { stateChecksum } from '../packages/migration/src/manifest.js';
import { createD1Storage, type D1Database, type D1PreparedStatement } from '../packages/storage-d1/src/index.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';
import { LATEST_SCHEMA_VERSION } from '../packages/storage-sql/src/migrations.js';
import worker, { type WorkerEnv } from '../apps/cloudflare/src/index.js';

const owner = { issuer: 'https://id.example.test/', subject: 'd1-owner' };
const editor = { issuer: 'https://id.example.test/', subject: 'd1-editor' };

function createMiniflare(d1Databases: Record<string, string>): Miniflare {
  return new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2026-08-06',
    d1Databases,
  });
}

test('Worker rejects unaudited administrator configuration and accepts an attributed configuration', async () => {
  const runtime = createMiniflare({ DB: 'worker-admin-configuration' });
  try {
    const database = await runtime.getD1Database('DB');
    const storage = createD1Storage(database);
    await storage.migrate();
    const env: WorkerEnv = {
      DB: database,
      ASSETS: { async fetch() { return new Response('Not Found', { status: 404 }); } },
      OIDC_ISSUER: owner.issuer,
      OIDC_CLIENT_ID: 'client',
      OIDC_AUDIENCE: 'audience',
      CURSOR_SECRET: 'test-cursor-secret-at-least-thirty-two-bytes',
      PLATFORM_ADMIN_SUBJECTS: JSON.stringify([owner.subject]),
      WORKSPACE_CREATION_POLICY: 'platform-admin',
    };
    const request = () => worker.fetch(new Request('https://workspace.example/api/v1/config'), env);
    assert.equal((await request()).status, 503);
    await storage.recordAdministrationConfiguration([owner], 'platform-admin', new Date().toISOString(), 'os-uid:test');
    assert.equal((await request()).status, 200);
    env.PLATFORM_ADMIN_SUBJECTS = '["another-account"]';
    assert.equal((await request()).status, 503);
  } finally {
    await runtime.dispose();
  }
});

test('D1 wrappers inspect and reuse persisted schemas without implicit migration', async () => {
  const persistence = `.local/d1-lifecycle-${randomUUID()}`;
  const start = () => new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2026-08-06',
    d1Databases: { DB: 'd1-lifecycle' },
    d1Persist: persistence,
  });
  const bounded = async <T>(operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('D1 operation timed out')), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  let runtime = start();
  try {
    let database = await runtime.getD1Database('DB');
    let storage = createD1Storage(database);
    assert.equal(await bounded(storage.schemaVersion()), 0);
    assert.equal(await bounded(storage.schemaVersion()), 0);
    const schema = await bounded(database.prepare(
      "SELECT name FROM sqlite_master WHERE name IN ('schema_migrations', '__workspace_d1_batch_guard')",
    ).all() as Promise<{ results: unknown[] }>);
    assert.deepEqual(schema.results, []);
    await bounded(storage.migrate());
    await bounded(database.prepare('DROP TABLE __workspace_d1_batch_guard').run());
    await runtime.dispose();
    runtime = start();
    database = await runtime.getD1Database('DB');
    storage = createD1Storage(database);
    assert.equal(await bounded(storage.schemaVersion()), LATEST_SCHEMA_VERSION);
    const guard = await bounded(database.prepare(
      "SELECT name FROM sqlite_master WHERE name = '__workspace_d1_batch_guard'",
    ).all() as Promise<{ results: unknown[] }>);
    assert.deepEqual(guard.results, []);
    storage = createD1Storage(database);
    await bounded(storage.createWorkspace({ id: 'persisted-workspace', name: 'Persisted', owner }));
    assert.equal((await bounded(storage.getWorkspace('persisted-workspace')))?.name, 'Persisted');
    assert.equal(await bounded(createD1Storage(database).schemaVersion()), LATEST_SCHEMA_VERSION);
  } finally {
    await runtime.dispose();
    await rm(persistence, { recursive: true, force: true });
  }
});

test('D1 stores immutable instance catalogue versions with member-read and administrator-write access', async () => {
  const runtime = createMiniflare({ DB: 'd1-instance-catalogue' });
  try {
    const database = await runtime.getD1Database('DB');
    const storage = createD1Storage(database);
    const concurrent = createD1Storage(database);
    await storage.migrate();
    await storage.createWorkspace({ id: 'catalogue', name: 'Catalogue', owner });
    await storage.setMembership({ workspaceId: 'catalogue', actor: owner, member: editor, role: 'member' });
    assert.equal(await storage.getInstanceCatalogue(editor), null);
    await assert.rejects(storage.saveInstanceCatalogue({
      actor: editor, expectedVersion: null, catalogueVersion: 'catalogue-1', content: { taxonomy: [] },
      createdAt: new Date().toISOString(),
    }), AuthorizationError);

    const saved = await storage.saveInstanceCatalogue({
      actor: owner, expectedVersion: null, catalogueVersion: 'catalogue-1', content: { taxonomy: [1] },
      createdAt: new Date().toISOString(),
    });

    assert.deepEqual(await storage.getInstanceCatalogue(editor), saved);
    await assert.rejects(storage.saveInstanceCatalogue({
      actor: owner, expectedVersion: null, catalogueVersion: 'catalogue-2', content: { taxonomy: [2] },
      createdAt: new Date().toISOString(),
    }), RevisionConflictError);
    assert.equal((await storage.getInstanceCatalogue(editor, 'catalogue-1'))?.catalogueVersion, 'catalogue-1');
    const competing = await Promise.allSettled([
      storage.saveInstanceCatalogue({ actor: owner, expectedVersion: 'catalogue-1', catalogueVersion: 'catalogue-2',
        content: { taxonomy: [2] }, createdAt: new Date().toISOString() }),
      concurrent.saveInstanceCatalogue({ actor: owner, expectedVersion: 'catalogue-1', catalogueVersion: 'catalogue-3',
        content: { taxonomy: [3] }, createdAt: new Date().toISOString() }),
    ]);
    assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = competing.find(result => result.status === 'rejected');
    assert.ok(rejected && rejected.status === 'rejected');
    assert.ok(rejected.reason instanceof RevisionConflictError);
    const active = await storage.getInstanceCatalogue(owner);
    assert.ok(active);
    const repeatedVersion = await Promise.allSettled([
      storage.saveInstanceCatalogue({ actor: owner, expectedVersion: active.catalogueVersion,
        catalogueVersion: 'catalogue-repeated', content: { taxonomy: ['repeated-a'] },
        createdAt: new Date().toISOString() }),
      concurrent.saveInstanceCatalogue({ actor: owner, expectedVersion: active.catalogueVersion,
        catalogueVersion: 'catalogue-repeated', content: { taxonomy: ['repeated-b'] },
        createdAt: new Date().toISOString() }),
    ]);
    assert.equal(repeatedVersion.filter(result => result.status === 'fulfilled').length, 1);
    const repeatedRejection = repeatedVersion.find(result => result.status === 'rejected');
    assert.ok(repeatedRejection && repeatedRejection.status === 'rejected');
    assert.ok(repeatedRejection.reason instanceof RevisionConflictError);
    await assert.rejects(storage.exportMigration(['catalogue'], 'test operator'), /catalogue reconciliation is not implemented/u);
  } finally {
    await runtime.dispose();
  }
});

test('D1 migration export rejects a catalogue published during its reads', async () => {
  const runtime = createMiniflare({ DB: 'catalogue-export-race' });
  try {
    const database = await runtime.getD1Database('DB');
    const storage = createD1Storage(database);
    await storage.migrate();
    await storage.createWorkspace({ id: 'race', name: 'Race', owner });
    let injected = false;
    const intercepted: D1Database = {
      batch: statements => database.batch(statements),
      prepare(sql) {
        const statement = database.prepare(sql);
        if (!sql.includes('FROM "documents" WHERE')) return statement;
        const wrap = (prepared: D1PreparedStatement): D1PreparedStatement => ({
          bind: (...values) => wrap(prepared.bind(...values)),
          async all<Row>() {
            if (!injected) {
              injected = true;
              await storage.saveInstanceCatalogue({ actor: owner, expectedVersion: null, catalogueVersion: 'race',
                content: {}, createdAt: new Date().toISOString() });
            }
            return prepared.all<Row>();
          },
          run: () => prepared.run(),
        });
        return wrap(statement);
      },
    };
    const racingStorage = createD1Storage(intercepted);
    await assert.rejects(racingStorage.exportMigration(['race'], 'operator'), /catalogue reconciliation is not implemented/u);
    assert.equal(injected, true);
  } finally {
    await runtime.dispose();
  }
});

test('D1 commits a document revision and its audit/change records atomically', async () => {
  const miniflare = createMiniflare({ DB: 'workspace-platform-d1-test' });

  try {
    const database = await miniflare.getD1Database('DB');
    const storage = createD1Storage(database);
    const concurrentStorage = createD1Storage(database);
    await storage.migrate(1);
    assert.equal(await storage.schemaVersion(), 1);
    await storage.createWorkspace({ id: 'workspace-d1', name: 'Research', owner });
    await storage.migrate();
    assert.equal(await storage.schemaVersion(), LATEST_SCHEMA_VERSION);
    await storage.saveDocument({
      workspaceId: 'workspace-d1',
      documentId: 'document-d1',
      actor: owner,
      mutationId: 'initial-d1',
      expectedRevision: null,
      content: { writer: 'initial' },
    });

    const attempt = (writer: string) => storage.saveDocument({
      workspaceId: 'workspace-d1',
      documentId: 'document-d1',
      actor: owner,
      mutationId: `d1-${writer}`,
      expectedRevision: 1,
      content: { writer },
    });
    const outcomes = await Promise.allSettled([
      attempt('first'),
      concurrentStorage.saveDocument({
        workspaceId: 'workspace-d1',
        documentId: 'document-d1',
        actor: owner,
        mutationId: 'd1-second',
        expectedRevision: 1,
        content: { writer: 'second' },
      }),
    ]);

    assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
    const rejection = outcomes.find(({ status }) => status === 'rejected');
    assert.ok(rejection?.status === 'rejected');
    assert.ok(rejection.reason instanceof RevisionConflictError);
    const document = await storage.getDocument('workspace-d1', 'document-d1');
    assert.equal(document?.revision, 2);
    assert.ok(['first', 'second'].includes((document?.content as { writer: string }).writer));
    const auditCount = (await storage.listAudit('workspace-d1')).filter(({ action }) => action === 'document.save').length;
    const watermark = await storage.changeWatermark('workspace-d1');
    assert.equal(auditCount, 2);
    assert.equal(watermark, 2);

    await assert.rejects(storage.saveDocument({
      workspaceId: 'workspace-d1',
      documentId: 'document-d1',
      actor: owner,
      mutationId: 'd1-already-stale',
      expectedRevision: 1,
      content: { writer: 'stale-must-not-save' },
    }), RevisionConflictError);
    assert.equal((await storage.getDocument('workspace-d1', 'document-d1'))?.revision, 2);
    assert.equal(await storage.changeWatermark('workspace-d1'), watermark);

    await database.prepare(`CREATE TRIGGER reject_document_audit
      BEFORE INSERT ON audit_log WHEN NEW.action = 'document.save'
      BEGIN SELECT RAISE(ABORT, 'audit blocked'); END`).run();
    await assert.rejects(storage.saveDocument({
      workspaceId: 'workspace-d1',
      documentId: 'document-d1',
      actor: owner,
      mutationId: 'd1-triggered-rollback',
      expectedRevision: 2,
      content: { writer: 'must-rollback' },
    }));
    assert.equal((await storage.getDocument('workspace-d1', 'document-d1'))?.revision, 2);
    assert.equal((await storage.listAudit('workspace-d1')).filter(({ action }) => action === 'document.save').length, auditCount);
    assert.equal(await storage.changeWatermark('workspace-d1'), watermark);
  } finally {
    await miniflare.dispose();
  }
});

test('D1 rechecks membership and document grants after revocation', async () => {
  const miniflare = createMiniflare({ DB: 'workspace-platform-d1-access-test' });

  try {
    const storage = createD1Storage(await miniflare.getD1Database('DB'));
    await storage.migrate();
    await storage.createWorkspace({ id: 'workspace-access', name: 'Research', owner });
    const ownerScope = { actor: owner, platformAdministrator: false };
    assert.equal(await storage.getDirectoryListed('workspace-access', ownerScope), false);
    await storage.setDirectoryListed('workspace-access', owner, true);
    assert.equal(await storage.getDirectoryListed('workspace-access', ownerScope), true);
    await assert.rejects(
      storage.getDirectoryListed('workspace-access', { actor: editor, platformAdministrator: false }),
      AuthorizationError,
    );
    await storage.setMembership({
      workspaceId: 'workspace-access', actor: owner, member: editor, role: 'editor',
    });
    await storage.saveDocument({
      workspaceId: 'workspace-access',
      documentId: 'document-access',
      actor: owner,
      mutationId: 'initial-access',
      expectedRevision: null,
      content: { title: 'Private' },
    });
    await storage.grantDocumentAccess({
      workspaceId: 'workspace-access',
      documentId: 'document-access',
      actor: owner,
      grantee: editor,
      permission: 'edit',
      granted: true,
    });
    await storage.saveDocument({
      workspaceId: 'workspace-access',
      documentId: 'document-access',
      actor: editor,
      mutationId: 'editor-save',
      expectedRevision: 1,
      content: { title: 'Edited' },
    });
    const comment = { workspaceId: 'workspace-access', documentId: 'document-access',
      revision: 2, actor: editor, text: 'Private review', itemReference: null, createdAt: '2030-01-01T00:00:00.000Z' };
    assert.equal((await storage.addDocumentComment(comment))?.text, 'Private review');
    await storage.grantDocumentAccess({
      workspaceId: 'workspace-access',
      documentId: 'document-access',
      actor: owner,
      grantee: editor,
      permission: 'edit',
      granted: false,
    });
    assert.equal(await storage.addDocumentComment(comment), null);
    assert.equal(await storage.listDocumentComments('workspace-access', 'document-access', 2, editor, 0), null);
    await assert.rejects(storage.saveDocument({
      workspaceId: 'workspace-access',
      documentId: 'document-access',
      actor: editor,
      mutationId: 'editor-after-grant-revocation',
      expectedRevision: 2,
      content: { title: 'Unauthorized' },
    }), AuthorizationError);

    await storage.grantDocumentAccess({
      workspaceId: 'workspace-access',
      documentId: 'document-access',
      actor: owner,
      grantee: editor,
      permission: 'edit',
      granted: true,
    });
    await storage.setMembership({
      workspaceId: 'workspace-access', actor: owner, member: editor, role: null,
    });
    await assert.rejects(storage.saveDocument({
      workspaceId: 'workspace-access',
      documentId: 'document-access',
      actor: editor,
      mutationId: 'editor-after-membership-revocation',
      expectedRevision: 2,
      content: { title: 'Unauthorized' },
    }), AuthorizationError);
  } finally {
    await miniflare.dispose();
  }
});

test('D1 comment authorization is checked with reads and rechecked at write commit', async () => {
  const runtime = createMiniflare({ DB: 'd1-comment-revocation-race' });
  try {
    const database = await runtime.getD1Database('DB');
    const setup = createD1Storage(database);
    await setup.migrate();
    await setup.createWorkspace({ id: 'comment-race', name: 'Comments', owner });
    await setup.setMembership({ workspaceId: 'comment-race', actor: owner, member: editor, role: 'editor' });
    await setup.saveDocument({ workspaceId: 'comment-race', documentId: 'doc', actor: owner,
      mutationId: 'create', expectedRevision: null, content: {} });
    await setup.grantDocumentAccess({ workspaceId: 'comment-race', documentId: 'doc',
      actor: owner, grantee: editor, permission: 'edit', granted: true });
    const at = '2030-01-01T00:00:00.000Z';
    await setup.addDocumentComment({ workspaceId: 'comment-race', documentId: 'doc', revision: 1,
      actor: owner, text: 'Private', itemReference: null, createdAt: at });
    const revoke = () => setup.setMembership({ workspaceId: 'comment-race', actor: owner, member: editor, role: null });
    let injectRead = true;
    let injectWrite = false;
    const guarded = new Proxy(database, {
      get(target, property) {
        if (property === 'prepare') return (sql: string) => {
          const wrap = (prepared: ReturnType<typeof database.prepare>): ReturnType<typeof database.prepare> => new Proxy(prepared, {
            get(statement, method) {
              if (method === 'bind') return (...parameters: unknown[]) => wrap(statement.bind(...parameters));
              if (method === 'all') return async () => {
                if (injectRead && sql.includes('FROM document_comments')) {
                  injectRead = false;
                  await revoke();
                }
                return statement.all();
              };
              const value: unknown = Reflect.get(statement, method, statement);
              return typeof value === 'function' ? value.bind(statement) : value;
            },
          });
          return wrap(target.prepare(sql));
        };
        if (property === 'batch') return async (statements: Parameters<typeof database.batch>[0]) => {
          if (injectWrite) { injectWrite = false; await revoke(); }
          return target.batch(statements);
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const concurrent = createD1Storage(guarded);
    assert.equal(await concurrent.listDocumentComments('comment-race', 'doc', 1, editor, 0), null);
    assert.equal(injectRead, false);
    await setup.setMembership({ workspaceId: 'comment-race', actor: owner, member: editor, role: 'editor' });
    injectWrite = true;
    await assert.rejects(concurrent.addDocumentComment({ workspaceId: 'comment-race', documentId: 'doc',
      revision: 1, actor: editor, text: 'Should not persist', itemReference: null, createdAt: at }), AuthorizationError);
    assert.equal(injectWrite, false);
    assert.deepEqual((await setup.listDocumentComments('comment-race', 'doc', 1, owner, 0))?.map(comment => comment.text), ['Private']);
  } finally { await runtime.dispose(); }
});

test('D1 retention cannot delete a document when an editing hold commits during its batch', async () => {
  const runtime = createMiniflare({ DB: 'd1-editing-retention-race' });
  try {
    const database = await runtime.getD1Database('DB');
    const setup = createD1Storage(database);
    await setup.migrate();
    await setup.createWorkspace({ id: 'hold-race', name: 'Hold race', owner });
    await setup.saveDocument({ workspaceId: 'hold-race', documentId: 'doc', actor: owner,
      mutationId: 'create', expectedRevision: null, content: {}, updatedAt: '2020-01-01T00:00:00.000Z' });
    await setup.setPrivacyPolicy({ workspaceId: 'hold-race', actor: owner, version: 0,
      retentionDays: 1, purgeAfterDays: 1, legalHold: false, updatedAt: '2020-01-01T00:00:00.000Z' });
    const id = '00000000-0000-4000-8000-000000000004';
    let inject = true;
    const guarded = new Proxy(database, {
      get(target, property) {
        if (property === 'batch') return async (statements: Parameters<typeof database.batch>[0]) => {
          if (inject) {
            inject = false;
            await setup.createEditingHold('hold-race', 'doc', owner, id, '2024-01-01T00:00:00.000Z');
          }
          return target.batch(statements);
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const retention = createD1Storage(guarded);
    const [outcome] = await Promise.allSettled([retention.runRetention('hold-race', owner, 1, '2024-01-01T00:00:00.000Z', 25)]);
    if (outcome.status === 'fulfilled') assert.deepEqual(outcome.value.candidates, []);
    else assert.ok(outcome.reason instanceof RevisionConflictError || outcome.reason instanceof AuthorizationError);
    assert.equal(inject, false);
    assert.equal((await setup.listEditingHolds('hold-race', owner, 'doc'))[0]?.id, id);
    assert.ok(await setup.getReadableDocument('hold-race', 'doc', owner, 'draft'));
  } finally { await runtime.dispose(); }
});

test('D1 cannot create an editing hold after concurrent retention deletes the document', async () => {
  const runtime = createMiniflare({ DB: 'd1-retention-hold-race' });
  try {
    const database = await runtime.getD1Database('DB');
    const setup = createD1Storage(database);
    await setup.migrate();
    await setup.createWorkspace({ id: 'retention-race', name: 'Retention race', owner });
    await setup.saveDocument({ workspaceId: 'retention-race', documentId: 'doc', actor: owner,
      mutationId: 'create', expectedRevision: null, content: {}, updatedAt: '2020-01-01T00:00:00.000Z' });
    await setup.setPrivacyPolicy({ workspaceId: 'retention-race', actor: owner, version: 0,
      retentionDays: 1, purgeAfterDays: 1, legalHold: false, updatedAt: '2020-01-01T00:00:00.000Z' });
    let inject = true;
    const guarded = new Proxy(database, {
      get(target, property) {
        if (property === 'batch') return async (statements: Parameters<typeof database.batch>[0]) => {
          if (inject) {
            inject = false;
            await setup.runRetention('retention-race', owner, 1, '2024-01-01T00:00:00.000Z', 25);
          }
          return target.batch(statements);
        };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const concurrent = createD1Storage(guarded);
    await assert.rejects(concurrent.createEditingHold('retention-race', 'doc', owner,
      '00000000-0000-4000-8000-000000000006', '2024-01-01T00:00:00.000Z'), RevisionConflictError);
    assert.equal(inject, false);
    assert.equal(await setup.getReadableDocument('retention-race', 'doc', owner, 'draft'), null);
    assert.deepEqual(await setup.listEditingHolds('retention-race', owner, 'doc'), []);
  } finally { await runtime.dispose(); }
});

test('D1 privacy retention honors legal holds and purges only eligible documents', async () => {
  const miniflare = createMiniflare({ DB: 'workspace-platform-d1-privacy-test' });

  try {
    const database = await miniflare.getD1Database('DB');
    const storage = createD1Storage(database);
    await storage.migrate();
    await storage.createWorkspace({ id: 'workspace-privacy-d1', name: 'Privacy', owner });
    await storage.saveDocument({
      workspaceId: 'workspace-privacy-d1',
      documentId: 'expired-d1',
      actor: owner,
      mutationId: 'expired-d1',
      expectedRevision: null,
      content: { title: 'Expired' },
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    await storage.saveDocument({
      workspaceId: 'workspace-privacy-d1',
      documentId: 'current-d1',
      actor: owner,
      mutationId: 'current-d1',
      expectedRevision: null,
      content: { title: 'Current' },
      updatedAt: '2024-01-06T00:00:00.000Z',
    });
    await storage.addDocumentComment({ workspaceId: 'workspace-privacy-d1', documentId: 'expired-d1',
      revision: 1, actor: owner, text: 'Recent comment', itemReference: null, createdAt: '2024-01-03T00:00:00.000Z' });
    await storage.setPrivacyPolicy({
      workspaceId: 'workspace-privacy-d1',
      actor: owner,
      version: 0,
      retentionDays: 1,
      purgeAfterDays: 2,
      legalHold: false,
      updatedAt: '2024-01-03T00:00:00.000Z',
    });
    await storage.setPrivacyPolicy({
      workspaceId: 'workspace-privacy-d1',
      actor: owner,
      version: 1,
      retentionDays: 1,
      purgeAfterDays: 2,
      legalHold: true,
      updatedAt: '2024-01-03T00:00:00.000Z',
    });

    await assert.rejects(storage.runRetention(
      'workspace-privacy-d1', owner, 2, '2024-01-03T00:00:00.000Z', 25,
    ), PrivacyPolicyError);
    await assert.rejects(storage.deleteDocument({
      workspaceId: 'workspace-privacy-d1', documentId: 'expired-d1', actor: owner,
      mutationId: 'held-delete-d1', expectedRevision: 1, deletedAt: '2024-01-03T00:00:00.000Z',
    }), PrivacyPolicyError);

    await storage.setPrivacyPolicy({
      workspaceId: 'workspace-privacy-d1',
      actor: owner,
      version: 2,
      retentionDays: 1,
      purgeAfterDays: 2,
      legalHold: false,
      updatedAt: '2024-01-03T00:00:00.000Z',
    });
    const plan = await storage.runRetention(
      'workspace-privacy-d1', owner, 3, '2024-01-03T00:00:00.000Z', 25,
    );
    assert.deepEqual(plan.candidates.map(({ documentId, action }) => ({ documentId, action })), [
      { documentId: 'expired-d1', action: 'delete' },
    ]);

    const purge = await storage.runRetention(
      'workspace-privacy-d1', owner, 3, '2024-01-06T00:00:00.000Z', 25,
    );
    assert.deepEqual(purge.candidates.map(({ documentId, action }) => ({ documentId, action })), [
      { documentId: 'expired-d1', action: 'purge' },
    ]);
    assert.equal(await storage.getDocument('workspace-privacy-d1', 'expired-d1'), null);
    const remaining = await database.prepare('SELECT COUNT(*) AS count FROM document_comments WHERE document_id = ?')
      .bind('expired-d1').all<{ count: number }>();
    assert.equal(remaining.results?.[0]?.count, 0);
    assert.ok(await storage.getDocument('workspace-privacy-d1', 'current-d1'));
    const expiredReceipts = await database.prepare(`SELECT COUNT(*) AS count FROM mutation_receipts
      WHERE workspace_id = ? AND json_extract(result_json, '$.id') = ?`)
      .bind('workspace-privacy-d1', 'expired-d1').all<{ count: number }>();
    const currentReceipts = await database.prepare(`SELECT COUNT(*) AS count FROM mutation_receipts
      WHERE workspace_id = ? AND json_extract(result_json, '$.id') = ?`)
      .bind('workspace-privacy-d1', 'current-d1').all<{ count: number }>();
    assert.equal(expiredReceipts.results?.[0]?.count, 0);
    assert.equal(currentReceipts.results?.[0]?.count, 1);
  } finally {
    await miniflare.dispose();
  }
});

test('D1 retention makes atomic progress through a large purge backlog', async () => {
  const runtime = createMiniflare({ DB: 'd1-retention-backlog' });
  try {
    const storage = createD1Storage(await runtime.getD1Database('DB'));
    await storage.migrate();
    await storage.createWorkspace({ id: 'backlog', name: 'Backlog', owner });
    for (let index = 0; index < 26; index++) {
      const documentId = `backlog-${String(index).padStart(2, '0')}`;
      await storage.saveDocument({
        workspaceId: 'backlog', documentId, actor: owner, mutationId: `create-${index}`,
        expectedRevision: null, content: { index }, updatedAt: '2020-01-01T00:00:00.000Z',
      });
      await storage.deleteDocument({
        workspaceId: 'backlog', documentId, actor: owner, mutationId: `delete-${index}`,
        expectedRevision: 1, deletedAt: '2020-01-02T00:00:00.000Z',
      });
    }
    await storage.setPrivacyPolicy({
      workspaceId: 'backlog', actor: owner, version: 0, retentionDays: 1, purgeAfterDays: 1,
      legalHold: false, updatedAt: '2020-01-03T00:00:00.000Z',
    });
    let remaining = 26;
    while (remaining > 0) {
      const plan = await storage.planRetention('backlog', owner, '2020-02-01T00:00:00.000Z', 25);
      assert.ok(plan.candidates.length > 0 && plan.candidates.length <= Math.min(25, remaining));
      assert.ok(plan.candidates.every(candidate => candidate.action === 'purge'));
      assert.equal(plan.hasMore, remaining > plan.candidates.length);
      const result = await storage.runRetention('backlog', owner, 1, '2020-02-01T00:00:00.000Z', 25);
      assert.deepEqual(result, plan);
      remaining -= result.candidates.length;
    }
    assert.deepEqual((await storage.planRetention('backlog', owner, '2020-02-01T00:00:00.000Z', 25)).candidates, []);
    assert.equal((await storage.listAudit('backlog')).filter(row => row.action === 'retention.purge').length, 26);
  } finally {
    await runtime.dispose();
  }
});

test('D1 rolls back a migration with many added identities without deleting unrelated users', async () => {
  const runtime = createMiniflare({ DB: 'd1-many-migration-identities' });
  const source = createSqliteStorage(new DatabaseSync(':memory:'));
  try {
    const target = createD1Storage(await runtime.getD1Database('DB'));
    await source.migrate();
    await target.migrate();
    const at = '2024-01-01T00:00:00.000Z';
    const members = Array.from({ length: 100 }, (_, index) => ({
      issuer: owner.issuer, subject: `migration-member-${index}`,
    }));
    await source.createWorkspace({ id: 'large-import', name: 'Large import', owner });
    await source.registerUser(members[0], at, 'member@example.test', 'Retained member');
    for (const member of members) {
      await source.setMembership({ workspaceId: 'large-import', actor: owner, member, role: 'member' });
    }
    await target.registerUser(owner, at, 'owner@example.test', 'Existing owner');
    await target.createWorkspace({ id: 'unrelated-workspace', name: 'Unrelated', owner });
    const state = await source.exportMigration(['large-import'], 'operator:test');
    await target.stageMigration({
      id: 'large-import-job', state, checksum: stateChecksum(state),
      operator: 'operator:test', recordedAt: at,
    });
    await target.commitMigration('large-import-job', 'operator:test', at);
    await target.exportPersonalData(members[0], at);
    await target.setMembership({ workspaceId: 'unrelated-workspace', actor: owner, member: members[1], role: 'member' });
    assert.equal((await target.rollbackMigration('large-import-job', 'operator:test', at)).status, 'rolled-back');
    assert.equal(await target.getWorkspace('large-import'), null);
    assert.equal((await target.getWorkspace('unrelated-workspace'))?.name, 'Unrelated');
    assert.equal((await target.getUser(owner))?.displayName, 'Existing owner');
    assert.equal((await target.getUser(members[0]))?.displayName, 'Retained member');
    assert.ok(await target.getUser(members[1]));
    assert.equal(await target.getUser(members[2]), null);
  } finally {
    await source.close();
    await runtime.dispose();
  }
});

test('D1 stages and commits migration data, clears retained state, and guards rollback', async () => {
  const miniflare = createMiniflare({
    SOURCE: 'workspace-platform-d1-migration-source',
    TARGET: 'workspace-platform-d1-migration-target',
  });

  try {
    const source = createD1Storage(await miniflare.getD1Database('SOURCE'));
    const targetDatabase = await miniflare.getD1Database('TARGET');
    const target = createD1Storage(targetDatabase);
    await source.migrate();
    await target.migrate();
    await source.createWorkspace({ id: 'workspace-migration-clean', name: 'Clean', owner });
    await source.createWorkspace({ id: 'workspace-migration-edited', name: 'Edited', owner });
    await source.createWorkspace({ id: 'workspace-migration-collision', name: 'Collision', owner });
    await source.saveDocument({
      workspaceId: 'workspace-migration-collision',
      documentId: 'document-global-collision',
      actor: owner,
      mutationId: 'source-global-collision',
      expectedRevision: null,
      content: { title: 'Source' },
    });
    await target.createWorkspace({ id: 'workspace-target-existing', name: 'Existing', owner });
    await target.saveDocument({
      workspaceId: 'workspace-target-existing',
      documentId: 'document-global-collision',
      actor: owner,
      mutationId: 'target-global-collision',
      expectedRevision: null,
      content: { title: 'Target' },
    });

    const cleanState = await source.exportMigration(['workspace-migration-clean'], 'operator:test');
    const changedState = await source.exportMigration(['workspace-migration-edited'], 'operator:test');
    const collidingState = await source.exportMigration(['workspace-migration-collision'], 'operator:test');
    const cleanChecksum = stateChecksum(cleanState);
    const changedChecksum = stateChecksum(changedState);
    await target.validateMigration(cleanState, 'operator:test');
    await assert.rejects(
      target.validateMigration({ ...cleanState, schemaVersion: 9 }, 'operator:test'),
      MigrationValidationError,
    );
    await assert.rejects(target.validateMigration(collidingState, 'operator:test'), RevisionConflictError);
    await assert.rejects(target.stageMigration({
      id: 'migration-collision',
      state: collidingState,
      checksum: stateChecksum(collidingState),
      operator: 'operator:test',
      recordedAt: '2024-01-01T00:00:00.000Z',
    }), RevisionConflictError);
    for (const [id, state, checksum] of [
      ['migration-clean', cleanState, cleanChecksum],
      ['migration-edited', changedState, changedChecksum],
    ] as const) {
      await target.stageMigration({
        id, state, checksum, operator: 'operator:test', recordedAt: '2024-01-01T00:00:00.000Z',
      });
      await target.commitMigration(id, 'operator:test', '2024-01-01T00:00:01.000Z');
      const saved = await targetDatabase.prepare('SELECT state_json FROM migration_jobs WHERE id = ?')
        .bind(id).all<{ state_json: string | null }>();
      assert.equal(saved.results?.[0]?.state_json, null);
      if (id === 'migration-clean') {
        await assert.rejects(target.validateMigration(cleanState, 'operator:test'), RevisionConflictError);
        assert.equal((await target.stageMigration({
          id, state, checksum, operator: 'operator:test', recordedAt: '2024-01-01T00:00:00.000Z',
        })).status, 'committed');
      }
    }

    await target.saveDocument({
      workspaceId: 'workspace-migration-edited',
      documentId: 'edited-after-import',
      actor: owner,
      mutationId: 'edited-after-import',
      expectedRevision: null,
      content: { title: 'Changed after import' },
    });
    await assert.rejects(
      target.rollbackMigration('migration-edited', 'operator:test', '2024-01-02T00:00:00.000Z'),
      RevisionConflictError,
    );
    assert.ok(await target.getWorkspace('workspace-migration-edited'));

    const rolledBack = await target.rollbackMigration(
      'migration-clean', 'operator:test', '2024-01-02T00:00:00.000Z',
    );
    assert.equal(rolledBack.status, 'rolled-back');
    assert.equal(await target.getWorkspace('workspace-migration-clean'), null);
    await assert.rejects(
      target.commitMigration('migration-clean', 'operator:test', '2024-01-02T00:00:00.000Z'),
      RevisionConflictError,
    );
    const cleared = await targetDatabase.prepare('SELECT state_json FROM migration_jobs WHERE id = ?')
      .bind('migration-clean').all<{ state_json: string | null }>();
    assert.equal(cleared.results?.[0]?.state_json, null);
    const audits = await targetDatabase.prepare(
      'SELECT action FROM migration_audit WHERE migration_id = ? ORDER BY created_at, id',
    ).bind('migration-clean').all<{ action: string }>();
    assert.deepEqual(
      audits.results?.map((row: { action: string }) => row.action),
      ['migration.stage', 'migration.commit', 'migration.rollback'],
    );
  } finally {
    await miniflare.dispose();
  }
});
