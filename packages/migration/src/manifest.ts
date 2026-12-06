import { createHash, createCipheriv, createDecipheriv, pbkdf2, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { MigrationValidationError, type MigrationState, type MigrationTable } from '@workspace-platform/storage-contract';

const deriveKey = promisify(pbkdf2);
export const MAX_EXPORT_BYTES = 2_000_000;
export const migrationColumns = {
  identities: ['issuer', 'subject', 'created_at', 'display_name', 'verified_email', 'registered_at', 'last_seen_at'],
  workspaces: ['id', 'name', 'description', 'owner_issuer', 'owner_subject', 'version', 'content_json', 'created_at', 'updated_at', 'directory_listed'],
  memberships: ['workspace_id', 'issuer', 'subject', 'role', 'active', 'created_at'],
  documents: ['id', 'workspace_id', 'revision', 'published_revision', 'content_json', 'created_by_issuer', 'created_by_subject', 'created_at', 'updated_at', 'deleted_at'],
  document_revisions: ['document_id', 'revision', 'content_json', 'created_by_issuer', 'created_by_subject', 'created_at'],
  document_comments: ['id', 'workspace_id', 'document_id', 'revision', 'actor_issuer', 'actor_subject', 'text', 'item_reference', 'created_at'],
  document_editing_holds: ['id', 'workspace_id', 'document_id', 'issuer', 'subject', 'created_at'],
  document_grants: ['workspace_id', 'document_id', 'issuer', 'subject', 'permission'],
  shares: ['id', 'source_workspace_id', 'target_workspace_id', 'document_id', 'allow_fork', 'status', 'created_at'],
  audit_log: ['id', 'workspace_id', 'actor_issuer', 'actor_subject', 'action', 'entity_id', 'outcome', 'created_at'],
  workspace_privacy: ['workspace_id', 'version', 'retention_days', 'purge_after_days', 'legal_hold', 'updated_at', 'updated_by_issuer', 'updated_by_subject'],
} satisfies Record<MigrationTable, string[]>;
export const migrationTables = Object.keys(migrationColumns) as MigrationTable[];
const primaryKeys: Record<MigrationTable, string[]> = {
  identities: ['issuer', 'subject'], workspaces: ['id'], memberships: ['workspace_id', 'issuer', 'subject'],
  documents: ['id'], document_revisions: ['document_id', 'revision'], document_comments: ['id'],
  document_editing_holds: ['id'], document_grants: ['document_id', 'issuer', 'subject'],
  shares: ['id'], audit_log: ['id'], workspace_privacy: ['workspace_id'],
};
const nullable = new Set(['verified_email', 'registered_at', 'last_seen_at', 'published_revision', 'deleted_at', 'retention_days', 'purge_after_days', 'item_reference']);
const integers = new Set(['version', 'revision', 'published_revision', 'directory_listed', 'active', 'allow_fork', 'retention_days', 'purge_after_days', 'legal_hold']);
const booleans = new Set(['directory_listed', 'active', 'allow_fork', 'legal_hold']);

function boundedJson(value: unknown, depth = 0): void {
  if (depth > 64) throw new MigrationValidationError('JSON content exceeds the migration depth limit.');
  if (typeof value === 'number' && !Number.isFinite(value)) throw new MigrationValidationError('Invalid JSON number.');
  if (Array.isArray(value)) for (const item of value) boundedJson(item, depth + 1);
  else if (record(value)) for (const item of Object.values(value)) boundedJson(item, depth + 1);
}

export interface MigrationManifest {
  format: 'workspace-platform-migration';
  formatVersion: 1;
  createdAt: string;
  checksum: string;
  state: MigrationState;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJson(input: string): unknown {
  try { return JSON.parse(input) as unknown; }
  catch { throw new MigrationValidationError('Invalid migration JSON.'); }
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (record(value)) return `{${Object.keys(value).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  const json = JSON.stringify(value);
  if (json === undefined) throw new MigrationValidationError('Unsupported migration value.');
  return json;
}

export function stateChecksum(state: MigrationState): string {
  return createHash('sha256').update(canonicalJson(state)).digest('hex');
}

export function validateMigrationState(value: unknown): asserts value is MigrationState {
  if (!record(value) || (value.schemaVersion !== 10 && value.schemaVersion !== 11
    && value.schemaVersion !== 12 && value.schemaVersion !== 13) || !record(value.tables)
    || Object.keys(value).some(key => !['schemaVersion', 'tables'].includes(key))
    || Buffer.byteLength(JSON.stringify(value)) > MAX_EXPORT_BYTES) {
    throw new MigrationValidationError('Unsupported or oversized migration state.');
  }
  const tablesForVersion = migrationTables.filter(table =>
    !(value.schemaVersion === 10 && table === 'document_comments')
    && !(value.schemaVersion !== 12 && value.schemaVersion !== 13 && table === 'document_editing_holds'));
  if (Object.keys(value.tables).length !== tablesForVersion.length) throw new MigrationValidationError('Unsupported migration tables.');
  let count = 0;
  for (const table of tablesForVersion) {
    const rows = value.tables[table];
    if (!Array.isArray(rows) || (count += rows.length) > 10_000) throw new MigrationValidationError('Migration row limit exceeded.');
    const keys = new Set<string>();
    for (const row of rows) {
      if (!record(row) || !Object.keys(row).length || Object.entries(row).some(([key, item]) =>
        !migrationColumns[table].includes(key) || !(item === null || typeof item === 'string'
          || (typeof item === 'number' && Number.isSafeInteger(item))))) {
        throw new MigrationValidationError(`Invalid columns or values in ${table}.`);
      }
      for (const [column, item] of Object.entries(row)) {
        if (item === null && nullable.has(column)) continue;
        if (integers.has(column)) {
          if (typeof item !== 'number' || (booleans.has(column) ? ![0, 1].includes(item) : item < 1)
            || (column.endsWith('_days') && item > 36500)) throw new MigrationValidationError(`Invalid number in ${table}.`);
        } else if (typeof item !== 'string'
          || (primaryKeys[table].includes(column) && (!item || item.length > 2048 || item.includes('\0')))
          || (column.endsWith('_at') && !Number.isFinite(Date.parse(item)))) {
          throw new MigrationValidationError(`Invalid text in ${table}.`);
        }
      }
      const key = canonicalJson(primaryKeys[table].map(column => row[column]));
      if (keys.has(key)) throw new MigrationValidationError(`Duplicate migration key in ${table}.`);
      keys.add(key);
      if ('content_json' in row) {
        if (typeof row.content_json !== 'string') throw new MigrationValidationError('Invalid JSON content.');
        let content: unknown;
        try { content = JSON.parse(row.content_json); } catch { throw new MigrationValidationError('Invalid JSON content.'); }
        boundedJson(content);
      }
    }
  }
  const tables = value.tables as MigrationState['tables'];
  if (tables.workspaces.length < 1 || tables.workspaces.length > 10) {
    throw new MigrationValidationError('Select between one and ten workspaces.');
  }
  const identity = (row: MigrationState['tables']['identities'][number], prefix = '') => JSON.stringify([row[`${prefix}issuer`], row[`${prefix}subject`]]);
  const identities = new Set(tables.identities.map(row => identity(row)));
  if (identities.size !== tables.identities.length) throw new MigrationValidationError('Duplicate migration identity.');
  for (const table of tablesForVersion) for (const row of tables[table]) {
    for (const prefix of ['', 'owner_', 'created_by_', 'actor_', 'updated_by_']) {
      if (`${prefix}issuer` in row && (typeof row[`${prefix}issuer`] !== 'string'
        || typeof row[`${prefix}subject`] !== 'string' || !row[`${prefix}issuer`] || !row[`${prefix}subject`]
        || !identities.has(identity(row, prefix)))) throw new MigrationValidationError('Unknown or invalid migration identity.');
    }
    if (migrationColumns[table].some(column => !(column in row))) throw new MigrationValidationError(`Missing columns in ${table}.`);
  }
  const workspaceIds = new Set(tables.workspaces.map(row => row.id));
  const documents = new Map(tables.documents.map(row => [row.id, row]));
  if (workspaceIds.size !== tables.workspaces.length || documents.size !== tables.documents.length) throw new MigrationValidationError('Duplicate migration object.');
  for (const table of tablesForVersion) for (const row of tables[table]) {
    if ('workspace_id' in row && !workspaceIds.has(row.workspace_id)) throw new MigrationValidationError('Unknown workspace reference.');
    if ('document_id' in row && !documents.has(row.document_id)) throw new MigrationValidationError('Unknown document reference.');
    if ('workspace_id' in row && 'document_id' in row && documents.get(row.document_id)?.workspace_id !== row.workspace_id) {
      throw new MigrationValidationError('Document crosses a workspace boundary.');
    }
  }
  for (const row of tables.memberships) {
    if (!['owner', 'admin', 'editor', 'member'].includes(String(row.role)) || ![0, 1].includes(Number(row.active))) {
      throw new MigrationValidationError('Invalid membership role or status.');
    }
    if (row.role === 'owner') {
      const workspace = tables.workspaces.find(item => item.id === row.workspace_id)!;
      if (identity(workspace, 'owner_') !== identity(row) || row.active !== 1) throw new MigrationValidationError('Invalid workspace owner.');
    }
  }
  for (const row of tables.workspaces) {
    if (!tables.memberships.some(member => member.workspace_id === row.id && member.active === 1 && member.role === 'owner'
      && identity(member) === identity(row, 'owner_'))) throw new MigrationValidationError('Workspace owner membership is missing.');
  }
  for (const row of tables.documents) {
    if (!Number.isSafeInteger(row.revision) || Number(row.revision) < 1
      || !tables.document_revisions.some(revision => revision.document_id === row.id && revision.revision === row.revision)
      || (row.published_revision !== null && !tables.document_revisions.some(revision =>
        revision.document_id === row.id && revision.revision === row.published_revision))) throw new MigrationValidationError('Invalid document revision reference.');
    const revisions = tables.document_revisions.filter(revision => revision.document_id === row.id);
    const current = revisions.find(revision => revision.revision === row.revision)!;
    if (revisions.length !== row.revision || revisions.some(revision => Number(revision.revision) > Number(row.revision))
      || current.content_json !== row.content_json || (row.deleted_at !== null && row.published_revision !== null)) {
      throw new MigrationValidationError('Inconsistent document history.');
    }
  }
  for (const row of tables.document_grants) {
    if (!['read', 'edit'].includes(String(row.permission))
      || !tables.memberships.some(member => member.workspace_id === row.workspace_id && identity(member) === identity(row))) {
      throw new MigrationValidationError('Invalid document grant.');
    }
  }
  for (const row of tables.document_comments ?? []) {
    if (!tables.document_revisions.some(revision => revision.document_id === row.document_id && revision.revision === row.revision)
      || typeof row.text !== 'string' || !row.text.trim() || row.text.length > 4000
      || !(row.item_reference === null || typeof row.item_reference === 'string'
        && row.item_reference.length > 0 && row.item_reference.length <= 512)) {
      throw new MigrationValidationError('Invalid document comment.');
    }
  }
  for (const row of tables.document_editing_holds ?? []) {
    if (typeof row.id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(row.id)) {
      throw new MigrationValidationError('Invalid editing hold.');
    }
  }
  const activeShares = new Set<string>();
  for (const row of tables.shares) {
    if (!workspaceIds.has(row.source_workspace_id) || !workspaceIds.has(row.target_workspace_id)
      || row.source_workspace_id === row.target_workspace_id || documents.get(row.document_id)?.workspace_id !== row.source_workspace_id) {
      throw new MigrationValidationError('Migration must include both workspaces of each share.');
    }
    if (!['requested', 'offered', 'accepted', 'denied', 'revoked'].includes(String(row.status))) throw new MigrationValidationError('Invalid share status.');
    if (['requested', 'offered', 'accepted'].includes(String(row.status))) {
      const key = canonicalJson([row.source_workspace_id, row.target_workspace_id, row.document_id]);
      if (activeShares.has(key)) throw new MigrationValidationError('Duplicate active share.');
      activeShares.add(key);
    }
  }
  for (const row of tables.workspace_privacy) {
    if ((row.retention_days === null) !== (row.purge_after_days === null)) throw new MigrationValidationError('Invalid retention policy.');
  }
}

export function upgradeMigrationState(state: MigrationState): MigrationState {
  validateMigrationState(state);
  if (state.schemaVersion === 13) return state;
  return {
    schemaVersion: 13,
    tables: {
      ...state.tables,
      ...(state.schemaVersion === 10 ? { document_comments: [] } : {}),
      ...(state.schemaVersion < 12 ? { document_editing_holds: [] } : {}),
    },
  };
}

export function createManifest(state: MigrationState, createdAt = new Date().toISOString()): MigrationManifest {
  validateMigrationState(state);
  return { format: 'workspace-platform-migration', formatVersion: 1, createdAt, state, checksum: stateChecksum(state) };
}

export function parseManifest(input: string): MigrationManifest {
  if (Buffer.byteLength(input) > MAX_EXPORT_BYTES + 1024) throw new MigrationValidationError('Migration manifest is too large.');
  const value = parseJson(input);
  if (!record(value) || value.format !== 'workspace-platform-migration' || value.formatVersion !== 1
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.checksum !== 'string'
    || Object.keys(value).some(key => !['format', 'formatVersion', 'createdAt', 'checksum', 'state'].includes(key))) {
    throw new MigrationValidationError('Unsupported migration manifest.');
  }
  validateMigrationState(value.state);
  if (stateChecksum(value.state) !== value.checksum) throw new MigrationValidationError('Migration checksum does not match.');
  return { format: value.format, formatVersion: value.formatVersion, createdAt: value.createdAt, state: value.state, checksum: value.checksum };
}

export async function encryptManifest(manifest: MigrationManifest, passphrase: string): Promise<string> {
  if (passphrase.length < 16) throw new MigrationValidationError('Use a passphrase of at least 16 characters.');
  parseManifest(JSON.stringify(manifest));
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveKey(passphrase, salt, 310_000, 32, 'sha256');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(manifest), 'utf8'), cipher.final()]);
  return JSON.stringify({
    format: 'workspace-platform-encrypted', formatVersion: 1, cipher: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256', iterations: 310_000, salt: salt.toString('base64'),
    iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64'),
  });
}

export async function decryptManifest(input: string, passphrase: string): Promise<MigrationManifest> {
  if (Buffer.byteLength(input) > MAX_EXPORT_BYTES * 2 || passphrase.length < 16) {
    throw new MigrationValidationError('Invalid encrypted export or passphrase.');
  }
  const value = parseJson(input);
  if (!record(value) || value.format !== 'workspace-platform-encrypted' || value.formatVersion !== 1
    || value.cipher !== 'AES-256-GCM' || value.kdf !== 'PBKDF2-SHA256' || value.iterations !== 310_000
    || !['salt', 'iv', 'tag', 'ciphertext'].every(key => typeof value[key] === 'string')) {
    throw new MigrationValidationError('Unsupported encrypted export.');
  }
  const bytes = (key: string, length?: number) => {
    const encoded = value[key];
    if (typeof encoded !== 'string') throw new MigrationValidationError('Invalid encrypted export.');
    const decoded = Buffer.from(encoded, 'base64');
    if (decoded.toString('base64') !== encoded || (length !== undefined && decoded.length !== length)) {
      throw new MigrationValidationError('Invalid encrypted export.');
    }
    return decoded;
  };
  const key = await deriveKey(passphrase, bytes('salt', 16), 310_000, 32, 'sha256');
  let plaintext: string;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes('iv', 12));
    decipher.setAuthTag(bytes('tag', 16));
    plaintext = Buffer.concat([decipher.update(bytes('ciphertext')), decipher.final()]).toString('utf8');
  } catch (cause) {
    throw new Error('Could not decrypt the migration export.', { cause });
  }
  return parseManifest(plaintext);
}
