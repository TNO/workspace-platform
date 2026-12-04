import assert from 'node:assert/strict';
import { createCipheriv, createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';
import { createD1Storage } from '../packages/storage-d1/src/index.js';
import { decryptManifest } from '../packages/migration/src/manifest.js';
import { Miniflare } from 'miniflare';

test('operator commands reopen persistent local D1 and roll back the maximum workspace selection', { timeout: 90_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-d1-operator-'));
  const sourcePath = join(directory, 'source.sqlite');
  const targetPath = join(directory, 'd1');
  const policyPath = join(directory, 'policy.json');
  const inputPath = join(directory, 'source.enc');
  const outputPath = join(directory, 'reverse.enc');
  const mappingPath = join(directory, 'mapping.json');
  const password = randomBytes(32).toString('base64url');
  const workspaceIds = ['source', ...Array.from({ length: 9 }, (_, index) => `other-${index}`)];
  const run = (command: string, provider: string, database: string, extra: string[] = []) => spawnSync(process.execPath, [
    '--import', 'tsx', 'scripts/workspace-operator.ts', command, '--provider', provider, '--database', database,
    '--policy', policyPath, ...(provider === 'd1-local' ? ['--d1-database-id', 'operator-fixture'] : []), ...extra,
  ], { encoding: 'utf8', env: { ...process.env, TEST_MIGRATION_KEY: password,
    TEST_ADMIN_SUBJECTS: '["administrator"]' }, timeout: 15_000 });
  const succeeds = (result: ReturnType<typeof run>) => assert.equal(result.status, 0,
    result.error?.message ?? result.stderr);
  try {
    const source = createSqliteStorage(new DatabaseSync(sourcePath));
    try {
      await source.migrate();
      const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
      for (const id of workspaceIds) await source.createWorkspace({ id, name: 'Persistent CLI fixture', owner });
      await source.saveDocument({ workspaceId: 'source', documentId: 'document', actor: owner,
        mutationId: 'create', expectedRevision: null, content: { private: 'persisted document' } });
    } finally { await source.close(); }
    await writeFile(policyPath, JSON.stringify({
      version: 1, allowInitialize: true, allowExport: true, allowStage: true, allowCommit: true, allowRollback: true,
      trustedIssuers: ['https://identity.example.test/'],
    }), { mode: 0o600 });
    const keyArgs = ['--passphrase-env', 'TEST_MIGRATION_KEY'];
    succeeds(run('export', 'sqlite', sourcePath, ['--workspaces', JSON.stringify(workspaceIds), '--output', inputPath, ...keyArgs]));
    succeeds(run('inspect', 'sqlite', sourcePath, ['--input', inputPath, '--output', mappingPath, ...keyArgs]));
    succeeds(run('initialize', 'd1-local', targetPath));
    const adminArgs = ['--issuer', 'https://identity.example.test/', '--administrators-env', 'TEST_ADMIN_SUBJECTS',
      '--workspace-creation', 'platform-admin'];
    assert.notEqual(run('apply-administration', 'd1-local', targetPath, adminArgs).status, 0);
    await writeFile(policyPath, JSON.stringify({
      version: 1, allowInitialize: true, allowExport: true, allowStage: true, allowCommit: true, allowRollback: true,
      allowAdministration: true, trustedIssuers: ['https://identity.example.test/'],
    }), { mode: 0o600 });
    assert.notEqual(run('apply-administration', 'd1-local', targetPath, [
      '--issuer', 'https://untrusted.example/', '--administrators-env', 'TEST_ADMIN_SUBJECTS',
      '--workspace-creation', 'platform-admin',
    ]).status, 0);
    assert.notEqual(run('apply-administration', 'sqlite', sourcePath, adminArgs).status, 0);
    succeeds(run('apply-administration', 'd1-local', targetPath, adminArgs));
    const runtime = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
      compatibilityDate: '2025-01-01', d1Databases: { DB: 'operator-fixture' }, d1Persist: targetPath });
    try {
      const database = await runtime.getD1Database('DB');
      const storage = createD1Storage(database);
      await storage.recordAdministrationConfiguration([{ issuer: 'https://identity.example.test/', subject: 'administrator' }],
        'platform-admin', new Date().toISOString());
      await assert.rejects(() => storage.recordAdministrationConfiguration([], 'authenticated', new Date().toISOString()));
      const audit = await database.prepare('SELECT operator, action FROM administration_configuration_audit').all() as {
        results: Array<{ operator: string; action: string }>;
      };
      assert.match(audit.results[0].operator, /^os-(uid|user):/);
      assert.equal(audit.results[0].action, 'administration.bootstrap');
    } finally { await runtime.dispose(); }
    const inputArgs = ['--input', inputPath, '--mapping', mappingPath, ...keyArgs];
    succeeds(run('dry-run', 'd1-local', targetPath, inputArgs));
    succeeds(run('stage', 'd1-local', targetPath, [...inputArgs, '--id', 'd1-import']));
    succeeds(run('commit', 'd1-local', targetPath, ['--id', 'd1-import', '--confirm', 'd1-import']));
    succeeds(run('export', 'd1-local', targetPath, ['--workspaces', JSON.stringify(workspaceIds), '--output', outputPath, ...keyArgs]));
    const manifest = await decryptManifest(await readFile(outputPath, 'utf8'), password);
    assert.equal(manifest.state.tables.workspaces.length, 10);
    assert.deepEqual(JSON.parse(String(manifest.state.tables.documents[0].content_json)), { private: 'persisted document' });
    succeeds(run('rollback', 'd1-local', targetPath, ['--id', 'd1-import', '--confirm', 'd1-import']));
  } finally { await rm(directory, { recursive: true }); }
});

test('operator inspection authenticates an encrypted manifest without exposing its contents', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-migration-'));
  try {
    const state = {
      schemaVersion: 10,
      tables: {
        identities: [{
          issuer: 'https://identity.example.test/', subject: 'owner', created_at: '2030-01-01T00:00:00.000Z',
          display_name: '', verified_email: null, registered_at: null, last_seen_at: null,
        }], workspaces: [{
          id: 'source', name: 'Confidential fixture name', description: '', owner_issuer: 'https://identity.example.test/',
          owner_subject: 'owner', version: 1, content_json: '{}', created_at: '2030-01-01T00:00:00.000Z',
          updated_at: '2030-01-01T00:00:00.000Z', directory_listed: 0,
        }],
        memberships: [{
          workspace_id: 'source', issuer: 'https://identity.example.test/', subject: 'owner',
          role: 'owner', active: 1, created_at: '2030-01-01T00:00:00.000Z',
        }], documents: [], document_revisions: [], document_grants: [], shares: [], audit_log: [], workspace_privacy: [],
      },
    };
    const canonical = (value: unknown): string => {
      if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
      }
      if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
      return JSON.stringify(value);
    };
    const payload = JSON.stringify({
      format: 'workspace-platform-migration', formatVersion: 1, createdAt: '2030-01-01T00:00:00.000Z',
      state, checksum: createHash('sha256').update(canonical(state)).digest('hex'),
    });
    const password = randomBytes(32).toString('base64url');
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', pbkdf2Sync(password, salt, 310_000, 32, 'sha256'), iv);
    const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
    const file = join(directory, 'export.json.enc');
    await writeFile(file, JSON.stringify({
      format: 'workspace-platform-encrypted', formatVersion: 1, cipher: 'AES-256-GCM',
      kdf: 'PBKDF2-SHA256', iterations: 310_000, salt: salt.toString('base64'),
      iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
    }));
    const mapping = join(directory, 'mapping.json');
    const inspect = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/workspace-operator.ts',
      'inspect', '--input', file, '--passphrase-env', 'TEST_MIGRATION_KEY', '--output', mapping], {
      encoding: 'utf8', env: { ...process.env, TEST_MIGRATION_KEY: password },
    });
    assert.equal(inspect.status, 0, inspect.stderr);
    assert.deepEqual(JSON.parse(inspect.stdout), { valid: true, schemaVersion: 10, workspaces: 1, documents: 0 });
    assert.equal(inspect.stdout.includes('Confidential fixture name'), false);
    assert.equal(inspect.stdout.includes(password), false);
    assert.equal((await stat(mapping)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(mapping, 'utf8')), {
      workspaces: [{ source: 'source', target: 'source' }],
      identities: [{
        source: { issuer: 'https://identity.example.test/', subject: 'owner' },
        target: { issuer: 'https://identity.example.test/', subject: 'owner' }
      }],
      approveGrantRemapping: false,
    });
    const wrongKey = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/workspace-operator.ts',
      'inspect', '--input', file, '--passphrase-env', 'TEST_MIGRATION_KEY'], {
      encoding: 'utf8', env: { ...process.env, TEST_MIGRATION_KEY: 'a-different-private-passphrase' },
    });
    assert.notEqual(wrongKey.status, 0);
    assert.ok(!wrongKey.stderr.includes('Confidential fixture name'));
    await writeFile(file, '{"private":"never-log-this-sensitive-fixture"');
    const malformed = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/workspace-operator.ts',
      'inspect', '--input', file, '--passphrase-env', 'TEST_MIGRATION_KEY'], {
      encoding: 'utf8', env: { ...process.env, TEST_MIGRATION_KEY: password },
    });
    assert.notEqual(malformed.status, 0);
    assert.ok(!malformed.stderr.includes('never-log-this-sensitive-fixture'));
  } finally {
    await rm(directory, { recursive: true });
  }
});


test('operator commands require explicit policy, dry-run without mutation and resume approved identity/workspace remapping', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-operator-'));
  const sourcePath = join(directory, 'source.sqlite');
  const targetPath = join(directory, 'target.sqlite');
  const policyPath = join(directory, 'policy.json');
  const mappingPath = join(directory, 'mapping.json');
  const encryptedPath = join(directory, 'export.enc');
  const sourceOwner = { issuer: 'https://source.example.test/', subject: 'source-owner' };
  const targetOwner = { issuer: 'https://target.example.test/', subject: 'verified-target-owner' };
  const password = randomBytes(32).toString('base64url');
  const run = (command: string, database: string, extra: string[] = []) => spawnSync(process.execPath, [
    '--import', 'tsx', 'scripts/workspace-operator.ts', command, '--provider', 'sqlite', '--database', database,
    '--policy', policyPath, ...extra,
  ], { encoding: 'utf8', env: { ...process.env, TEST_MIGRATION_KEY: password } });
  try {
    await writeFile(policyPath, JSON.stringify({ version: 1 }), { mode: 0o600 });
    assert.notEqual(run('initialize', targetPath).status, 0);
    await assert.rejects(stat(targetPath), { code: 'ENOENT' });
    await writeFile(policyPath, JSON.stringify({ version: 1, allowInitialize: true }));
    const initialized = run('initialize', targetPath);
    assert.equal(initialized.status, 0, initialized.stderr);
    const source = createSqliteStorage(new DatabaseSync(sourcePath));
    const target = createSqliteStorage(new DatabaseSync(targetPath));
    try {
      await source.migrate();
      assert.equal(await target.schemaVersion(), 12);
      await source.registerUser(sourceOwner, '2030-01-01T00:00:00.000Z');
      await target.registerUser(targetOwner, '2030-01-01T00:00:00.000Z', undefined, 'Verified target');
      await source.createWorkspace({ id: 'source', name: 'Confidential migration fixture', owner: sourceOwner });
      await source.saveDocument({
        workspaceId: 'source', documentId: 'document', actor: sourceOwner,
        mutationId: 'create', expectedRevision: null, content: { opaque: 'private-consumer-content' }
      });
      await source.createEditingHold('source', 'document', sourceOwner,
        '00000000-0000-4000-8000-000000000005', '2030-01-01T00:00:00.000Z');
    } finally { await source.close(); await target.close(); }
    await writeFile(policyPath, JSON.stringify({ version: 1 }), { mode: 0o600 });
    const exportArgs = ['--workspaces', '["source"]', '--output', encryptedPath, '--passphrase-env', 'TEST_MIGRATION_KEY'];
    assert.notEqual(run('export', sourcePath, exportArgs).status, 0);
    await writeFile(policyPath, JSON.stringify({
      version: 1, allowExport: true, allowStage: true, allowCommit: true, allowRollback: true,
      allowGrantRemapping: true, trustedIssuers: [sourceOwner.issuer, targetOwner.issuer],
    }));
    const exported = run('export', sourcePath, exportArgs);
    assert.equal(exported.status, 0, exported.stderr);
    assert.equal((await stat(encryptedPath)).mode & 0o777, 0o600);
    assert.ok(!(await readFile(encryptedPath, 'utf8')).includes('private-consumer-content'));
    assert.notEqual(run('export', sourcePath, exportArgs).status, 0);
    const mapping = {
      workspaces: [{ source: 'source', target: 'destination' }],
      identities: [{ source: sourceOwner, target: targetOwner }], approveGrantRemapping: true,
    };
    await writeFile(mappingPath, JSON.stringify(mapping), { mode: 0o600 });
    const inputArgs = ['--input', encryptedPath, '--mapping', mappingPath, '--passphrase-env', 'TEST_MIGRATION_KEY'];
    await writeFile(mappingPath, JSON.stringify({ ...mapping, approveGrantRemapping: false }));
    assert.notEqual(run('dry-run', targetPath, inputArgs).status, 0);
    await writeFile(mappingPath, JSON.stringify({
      ...mapping,
      identities: [{ source: sourceOwner, target: { ...targetOwner, subject: 'unregistered-target' } }]
    }));
    assert.notEqual(run('dry-run', targetPath, inputArgs).status, 0);
    await writeFile(mappingPath, JSON.stringify(mapping));
    const before = createHash('sha256').update(await readFile(targetPath)).digest('hex');
    const dryRun = run('dry-run', targetPath, inputArgs);
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.equal(createHash('sha256').update(await readFile(targetPath)).digest('hex'), before);
    const staged = run('stage', targetPath, [...inputArgs, '--id', 'approved-import']);
    assert.equal(staged.status, 0, staged.stderr);
    assert.equal(run('stage', targetPath, [...inputArgs, '--id', 'approved-import']).status, 0);
    assert.notEqual(run('commit', targetPath, ['--id', 'approved-import']).status, 0);
    const commit = run('commit', targetPath, ['--id', 'approved-import', '--confirm', 'approved-import']);
    assert.equal(commit.status, 0, commit.stderr);
    assert.equal(run('commit', targetPath, ['--id', 'approved-import', '--confirm', 'approved-import']).status, 0);
    const migrated = createSqliteStorage(new DatabaseSync(targetPath));
    try {
      assert.equal((await migrated.getMembership('destination', targetOwner))?.role, 'owner');
      assert.equal(await migrated.getMembership('destination', sourceOwner), null);
      assert.deepEqual((await migrated.getReadableDocument('destination', 'document', targetOwner, 'draft'))?.content,
        { opaque: 'private-consumer-content' });
      assert.equal((await migrated.listEditingHolds('destination', targetOwner, 'document'))[0]?.id,
        '00000000-0000-4000-8000-000000000005');
      const state = await migrated.exportMigration(['destination'], 'os:fixture');
      assert.equal(state.tables.documents[0].created_by_subject, sourceOwner.subject);
    } finally { await migrated.close(); }
    assert.equal(run('rollback', targetPath, ['--id', 'approved-import', '--confirm', 'approved-import']).status, 0);
    const rolledBack = createSqliteStorage(new DatabaseSync(targetPath));
    try { assert.equal(await rolledBack.getWorkspace('destination'), null); } finally { await rolledBack.close(); }
    for (const result of [exported, dryRun, staged, commit]) {
      assert.ok(!result.stdout.includes(password));
      assert.ok(!result.stdout.includes('private-consumer-content'));
      assert.ok(!result.stdout.includes('Confidential migration fixture'));
    }
  } finally { await rm(directory, { recursive: true }); }
});
