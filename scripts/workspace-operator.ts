import { open, readFile, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { createManifest, decryptManifest, encryptManifest, MAX_EXPORT_BYTES } from '../packages/migration/src/manifest.js';
import type { WorkspaceStorage } from '../packages/storage-contract/src/index.js';
import { LATEST_SCHEMA_VERSION } from '../packages/storage-sql/src/migrations.js';
import { planMigration } from './migration-mapping.js';
import { parsePlatformAdminSubjects } from '../apps/api/src/runtime-config.js';

const flags = ['allowInitialize', 'allowExport', 'allowStage', 'allowCommit', 'allowRollback', 'allowGrantRemapping',
  'allowAdministration'] as const;
interface OperatorPolicy {
  trustedIssuers: string[];
  flags: Record<typeof flags[number], boolean>;
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
async function jsonFile(path: string, maximum = 65_536): Promise<unknown> {
  if ((await stat(path)).size > maximum) throw new Error('Operator input exceeds its size limit.');
  const contents = await readFile(path, 'utf8');
  try { return JSON.parse(contents) as unknown; }
  catch { throw new Error('Invalid operator JSON file.'); }
}
async function writePrivateFile(path: string, contents: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(contents); await file.sync(); } finally { await file.close(); }
}
async function operatorPolicy(path: string): Promise<OperatorPolicy> {
  const value = await jsonFile(path);
  if (!record(value) || value.version !== 1 || Object.keys(value).some(key => !['version', 'trustedIssuers', ...flags].includes(key))
    || flags.some(key => value[key] !== undefined && typeof value[key] !== 'boolean')
    || (value.trustedIssuers !== undefined && (!Array.isArray(value.trustedIssuers) || value.trustedIssuers.length > 20
      || !value.trustedIssuers.every(item => typeof item === 'string' && item.length > 0 && item.length <= 2048)))) {
    throw new Error('Invalid operator policy.');
  }
  return {
    trustedIssuers: value.trustedIssuers === undefined ? [] : value.trustedIssuers as string[],
    flags: {
      allowInitialize: value.allowInitialize === true, allowExport: value.allowExport === true,
      allowStage: value.allowStage === true, allowCommit: value.allowCommit === true,
      allowRollback: value.allowRollback === true, allowGrantRemapping: value.allowGrantRemapping === true,
      allowAdministration: value.allowAdministration === true,
    },
  };
}

async function main(): Promise<void> {
  const [command, ...arguments_] = process.argv.slice(2);
  const options = new Map<string, string>();
  for (let index = 0; index < arguments_.length; index += 2) {
    const key = arguments_[index];
    const value = arguments_[index + 1];
    if (!['--input', '--output', '--passphrase-env', '--provider', '--database', '--database-url-env',
      '--policy', '--mapping', '--workspaces', '--id', '--confirm', '--d1-database-id',
      '--issuer', '--administrators-env', '--workspace-creation'].includes(key) || !value || options.has(key)) {
      throw new Error('Invalid or duplicate operator option. See docs/deployment/migration.md.');
    }
    options.set(key, value);
  }
  const required = (key: string) => {
    const value = options.get(key);
    if (!value) throw new Error(`Missing operator option ${key}.`);
    return value;
  };
  const environment = (key: string) => {
    const name = required(key);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !process.env[name]) throw new Error('The configured environment variable is missing or invalid.');
    return process.env[name]!;
  };
  const readManifest = async () => {
    const input = required('--input');
    if ((await stat(input)).size > MAX_EXPORT_BYTES * 2) throw new Error('Encrypted export is too large.');
    return decryptManifest(await readFile(input, 'utf8'), environment('--passphrase-env'));
  };
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  if (command === 'inspect') {
    const manifest = await readManifest();
    const output = options.get('--output');
    if (output) await writePrivateFile(output, JSON.stringify({
      workspaces: manifest.state.tables.workspaces.map(row => ({ source: row.id, target: row.id })),
      identities: manifest.state.tables.identities.map(row => ({
        source: { issuer: row.issuer, subject: row.subject }, target: { issuer: row.issuer, subject: row.subject },
      })),
      approveGrantRemapping: false,
    }, null, 2));
    print({ valid: true, schemaVersion: manifest.state.schemaVersion,
      workspaces: manifest.state.tables.workspaces.length, documents: manifest.state.tables.documents.length });
    return;
  }
  if (!['initialize', 'export', 'dry-run', 'stage', 'commit', 'rollback', 'apply-administration'].includes(command)) {
    throw new Error('Use initialize, export, inspect, dry-run, stage, commit, rollback, or apply-administration. See docs/deployment/migration.md.');
  }
  const policy = await operatorPolicy(required('--policy'));
  const permissions: Record<string, typeof flags[number] | undefined> = {
    initialize: 'allowInitialize', export: 'allowExport', stage: 'allowStage', commit: 'allowCommit', rollback: 'allowRollback',
    'apply-administration': 'allowAdministration',
  };
  const permission = permissions[command];
  if (permission && !policy.flags[permission]) throw new Error('This operation is disabled by operator policy.');
  const user = userInfo();
  const actor = user.uid >= 0 ? `os-uid:${user.uid}` : `os-user:${user.username}`;
  let storage: WorkspaceStorage | undefined;
  let dispose: (() => Promise<void>) | undefined;
  try {
    const provider = required('--provider');
    if (command === 'apply-administration' && provider !== 'd1-local') {
      throw new Error('Administration configuration is supported only for local D1.');
    }
    if (provider === 'sqlite') {
      const database = required('--database');
      if (command !== 'initialize' && !(await stat(database)).isFile()) throw new Error('Select an existing SQLite database.');
      const [{ DatabaseSync }, { createSqliteStorage }] = await Promise.all([
        import('node:sqlite'), import('../packages/storage-sqlite/src/index.js'),
      ]);
      storage = createSqliteStorage(new DatabaseSync(database));
    } else if (provider === 'postgres') {
      const { createPostgresStorage } = await import('../packages/storage-postgres/src/index.js');
      storage = createPostgresStorage({ connectionString: environment('--database-url-env') });
    } else if (provider === 'd1-local') {
      const database = required('--database');
      if (command !== 'initialize' && !(await stat(database)).isDirectory()) throw new Error('Select existing local D1 persistence.');
      const [{ Miniflare }, { createD1Storage }] = await Promise.all([
        import('miniflare'), import('../packages/storage-d1/src/index.js'),
      ]);
      const runtime = new Miniflare({
        modules: true, script: 'export default { fetch() { return new Response("operator-local"); } };',
        compatibilityDate: '2025-01-01', d1Databases: { DB: required('--d1-database-id') }, d1Persist: database,
      });
      dispose = () => runtime.dispose();
      storage = createD1Storage(await runtime.getD1Database('DB'));
    } else throw new Error('Unsupported provider. Use sqlite, postgres, or d1-local; this command never provisions remote D1.');
    if (command === 'initialize') {
      await storage.migrate(); print({ initialized: true, schemaVersion: await storage.schemaVersion() }); return;
    }
    if (await storage.schemaVersion() !== LATEST_SCHEMA_VERSION) {
      throw new Error(`The database must be explicitly migrated to schema version ${LATEST_SCHEMA_VERSION}.`);
    }
    if (command === 'apply-administration') {
      const issuer = new URL(required('--issuer'));
      if (issuer.protocol !== 'https:' || issuer.username || issuer.password || !policy.trustedIssuers.includes(issuer.href)) {
        throw new Error('Administration issuer must be HTTPS and explicitly trusted by operator policy.');
      }
      const subjects = parsePlatformAdminSubjects(environment('--administrators-env'));
      const workspaceCreation = required('--workspace-creation');
      if (workspaceCreation !== 'authenticated' && workspaceCreation !== 'platform-admin') {
        throw new Error('Workspace creation policy must be authenticated or platform-admin.');
      }
      await storage.recordAdministrationConfiguration(subjects.map(subject => ({ issuer: issuer.href, subject })),
        workspaceCreation, new Date().toISOString(), actor);
      print({ applied: true });
      return;
    }
    if (command === 'export') {
      let ids: unknown;
      try { ids = JSON.parse(required('--workspaces')); } catch { throw new Error('Supply --workspaces as a JSON array of workspace IDs.'); }
      if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === 'string' && !!id)) throw new Error('Invalid workspace IDs.');
      const manifest = createManifest(await storage.exportMigration(ids, actor));
      const encrypted = await encryptManifest(manifest, environment('--passphrase-env'));
      await writePrivateFile(required('--output'), encrypted);
      print({ exported: true, checksum: manifest.checksum, workspaces: ids.length });
      return;
    }
    if (command === 'dry-run' || command === 'stage') {
      const manifest = await readManifest();
      const mapping = await jsonFile(required('--mapping'));
      const plan = await planMigration(manifest.state, mapping, policy.trustedIssuers,
        policy.flags.allowGrantRemapping, actor => storage!.getUser(actor));
      if (command === 'dry-run') {
        await storage.validateMigration(plan.state, actor);
        print({ valid: true, checksum: plan.checksum, sourceChecksum: manifest.checksum,
          workspaces: plan.state.tables.workspaces.length, documents: plan.state.tables.documents.length,
          remappedWorkspaces: plan.remappedWorkspaces, remappedIdentities: plan.remappedIdentities });
      } else {
        print(await storage.stageMigration({
          id: required('--id'), state: plan.state, checksum: plan.checksum,
          operator: `${actor};source:${manifest.checksum};mapping:${plan.mappingChecksum}`, recordedAt: new Date().toISOString(),
        }));
      }
      return;
    }
    const id = required('--id');
    if (required('--confirm') !== id) throw new Error('Confirmation must exactly match the migration ID.');
    const at = new Date().toISOString();
    print(command === 'commit' ? await storage.commitMigration(id, actor, at) : await storage.rollbackMigration(id, actor, at));
  } finally {
    try { await storage?.close(); } finally { await dispose?.(); }
  }
}

void main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Operator command failed.'}\n`);
  process.exitCode = 1;
});
