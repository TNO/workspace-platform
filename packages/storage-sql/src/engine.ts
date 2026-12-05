import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SqlDatabase, SqlRow } from './database.js';
import { LATEST_SCHEMA_VERSION, migrations } from './migrations.js';
import { createPrivacyOperations } from './privacy.js';
import { createMigrationOperations } from './migration.js';
import type { JsonValue } from '@workspace-platform/contracts';
import type {
  AuditEntry,
  AdministrativeWorkspace,
  AdministrativeUser,
  AdministrativeMember,
  UserRecord,
  AcceptInvitation,
  CreateInvitation,
  CreateShare,
  CreateWorkspace,
  DocumentRecord,
  DocumentComment,
  GrantDocumentAccess,
  DeleteDocument,
  InvitationRecord,
  IdentityKey,
  InstanceCatalogueVersion,
  ManagedWorkspace,
  PublishDocument,
  RateLimitRequest,
  SaveDocument,
  SaveInstanceCatalogue,
  SaveWorkspaceContent,
  ShareSummary,
  SetWorkspaceMembership,
  WorkspaceRecord,
  WorkspaceMembership,
  WorkspaceRole,
  WorkspaceChange,
  WorkspaceDocument,
  WorkspaceSnapshot,
  WorkspaceStorage,
} from '@workspace-platform/storage-contract';
import {
  AdministrationConfigurationError,
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  PrivacyPolicyError,
  RevisionConflictError,
} from '@workspace-platform/storage-contract';

export { AuthorizationError, InvitationRejectedError, MutationReplayError, RevisionConflictError };

export type SqlEngineStorage = WorkspaceStorage;

function userRecord(row: SqlRow): UserRecord {
  return {
    issuer: rowString(row, 'issuer'), subject: rowString(row, 'subject'),
    displayName: rowString(row, 'display_name'),
    verifiedEmail: row.verified_email === null ? null : rowString(row, 'verified_email'),
    addedAt: rowString(row, 'created_at'),
    registeredAt: row.registered_at === null ? null : rowString(row, 'registered_at'),
    lastSeenAt: row.last_seen_at === null ? null : rowString(row, 'last_seen_at'),
  };
}

const administrativeWorkspaceCondition = `(? = 1 OR EXISTS (
  SELECT 1 FROM memberships permitted WHERE permitted.workspace_id = w.id
    AND permitted.issuer = ? AND permitted.subject = ? AND permitted.active = 1
    AND permitted.role IN ('owner', 'admin')
))`;

function timestamp(value?: string): string {
  return value ?? new Date().toISOString();
}

function isRecord(value: unknown): value is SqlRow {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== 'object') return false;
  return Object.values(value).every(isJsonValue);
}

function parseJson(value: unknown): JsonValue {
  if (typeof value !== 'string') throw new Error('Stored JSON value is invalid.');
  const parsed: unknown = JSON.parse(value);
  if (!isJsonValue(parsed)) throw new Error('Stored JSON value is invalid.');
  return parsed;
}

function rowString(row: SqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new Error(`Stored ${column} is invalid.`);
  return value;
}

function rowNumber(row: SqlRow, column: string): number {
  const value = row[column];
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isSafeInteger(number)) throw new Error(`Stored ${column} is invalid.`);
  return number;
}

function workspaceRecord(row: SqlRow): WorkspaceRecord {
  return {
    id: rowString(row, 'id'),
    name: rowString(row, 'name'),
    description: rowString(row, 'description'),
    owner: {
      issuer: rowString(row, 'owner_issuer'),
      subject: rowString(row, 'owner_subject'),
    },
    version: rowNumber(row, 'version'),
    content: parseJson(row.content_json),
    createdAt: rowString(row, 'created_at'),
    updatedAt: rowString(row, 'updated_at'),
  };
}

function documentRecord(row: SqlRow): DocumentRecord {
  return {
    id: rowString(row, 'id'),
    workspaceId: rowString(row, 'workspace_id'),
    revision: rowNumber(row, 'revision'),
    content: parseJson(row.content_json),
    createdAt: rowString(row, 'created_at'),
    updatedAt: rowString(row, 'updated_at'),
  };
}

function parseDocumentRecord(value: unknown): DocumentRecord {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.workspaceId !== 'string'
    || typeof value.revision !== 'number' || !isJsonValue(value.content)
    || typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') {
    throw new Error('Stored mutation result is invalid.');
  }
  return {
    id: value.id,
    workspaceId: value.workspaceId,
    revision: value.revision,
    content: value.content,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function membershipRecord(row: SqlRow): WorkspaceMembership {
  const role = rowString(row, 'role');
  if (!['owner', 'admin', 'editor', 'member'].includes(role)) {
    throw new Error('Stored membership role is invalid.');
  }
  return {
    workspaceId: rowString(row, 'workspace_id'),
    identity: {
      issuer: rowString(row, 'issuer'),
      subject: rowString(row, 'subject'),
    },
    role: role as WorkspaceRole,
    active: rowNumber(row, 'active') === 1,
  };
}

function invitationRecord(row: SqlRow): InvitationRecord {
  const role = rowString(row, 'role');
  if (!['admin', 'editor', 'member'].includes(role)) {
    throw new Error('Stored invitation role is invalid.');
  }
  return {
    id: rowString(row, 'id'),
    workspaceId: rowString(row, 'workspace_id'),
    role: role as Exclude<WorkspaceRole, 'owner'>,
    expiresAt: rowString(row, 'expires_at'),
    acceptedAt: row.accepted_at === null ? null : rowString(row, 'accepted_at'),
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function normalizedEmailHash(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(normalized)) {
    throw new Error('A valid email address is required.');
  }
  return sha256(normalized);
}

function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key]!)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function actorHasMembership(
  db: SqlDatabase,
  workspaceId: string,
  actor: IdentityKey,
  roles: WorkspaceRole[],
): Promise<boolean> {
  const row = await db.get(`
    SELECT role FROM memberships
    WHERE workspace_id = ? AND issuer = ? AND subject = ? AND active = 1
  `, workspaceId, actor.issuer, actor.subject);
  return !!row && roles.includes(rowString(row, 'role') as WorkspaceRole);
}

async function documentGrant(
  db: SqlDatabase,
  workspaceId: string,
  documentId: string,
  identity: IdentityKey,
  permission: 'read' | 'edit',
): Promise<boolean> {
  const row = await db.get(`
    SELECT 1 AS found FROM document_grants
    WHERE workspace_id = ? AND document_id = ? AND issuer = ? AND subject = ?
      AND (permission = ? OR (? = 'read' AND permission = 'edit'))
  `, workspaceId, documentId, identity.issuer, identity.subject, permission, permission);
  return !!row;
}

async function insertIdentity(db: SqlDatabase, identity: IdentityKey, createdAt: string): Promise<void> {
  await db.run('INSERT INTO identities (issuer, subject, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', identity.issuer, identity.subject, createdAt);
}

async function insertMembership(
  db: SqlDatabase,
  workspaceId: string,
  identity: IdentityKey,
  role: WorkspaceRole,
  createdAt: string,
): Promise<void> {
  await db.run(`
    INSERT INTO memberships (workspace_id, issuer, subject, role, active, created_at)
    VALUES (?, ?, ?, ?, 1, ?)
  `, workspaceId, identity.issuer, identity.subject, role, createdAt);
}

function digestMatches(stored: string, digest: string): boolean {
  const expected = Buffer.from(stored, 'hex');
  const actual = Buffer.from(digest, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function hashMatches(stored: string, value: string): boolean {
  return digestMatches(stored, sha256(value));
}

async function hasTable(db: SqlDatabase, name: string): Promise<boolean> {
  return db.tableExists(name);
}

async function insertAudit(
  db: SqlDatabase,
  input: {
    workspaceId: string;
    actor: IdentityKey;
    action: string;
    entityId: string;
    createdAt: string;
    outcome?: string;
  },
): Promise<void> {
  await db.run(`
    INSERT INTO audit_log
      (id, workspace_id, actor_issuer, actor_subject, action, entity_id, outcome, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `, randomUUID(), input.workspaceId, input.actor.issuer, input.actor.subject, input.action, input.entityId, input.outcome ?? 'success', input.createdAt);
}

async function insertChange(
  db: SqlDatabase,
  change: Omit<WorkspaceChange, 'changeId'>,
): Promise<void> {
  await db.run(`
    INSERT INTO change_log (workspace_id, document_id, revision, kind, created_at)
    VALUES (?, ?, ?, ?, ?)
  `, change.workspaceId, change.documentId, change.revision, change.kind, change.createdAt);
}

function serializeStorage(storage: SqlEngineStorage): SqlEngineStorage {
  const context = new AsyncLocalStorage<boolean>();
  let tail = Promise.resolve();
  const proxy: SqlEngineStorage = new Proxy(storage, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...parameters: unknown[]) => {
        if (context.getStore()) return (value as (...args: unknown[]) => Promise<unknown>).apply(proxy, parameters);
        const result = tail.then(() => context.run(true,
          () => (value as (...args: unknown[]) => Promise<unknown>).apply(proxy, parameters)));
        tail = result.then(() => undefined, () => undefined);
        return result;
      };
    },
  });
  return proxy;
}

export function createSqlEngine(db: SqlDatabase): SqlEngineStorage {
  const transaction = <T>(run: () => Promise<T>): Promise<T> => db.transaction(run);

  const getWorkspace = async (id: string): Promise<WorkspaceRecord | null> => {
    const row = await db.get('SELECT * FROM workspaces WHERE id = ?', id);
    return row ? workspaceRecord(row) : null;
  };

  const getDocument = async (workspaceId: string, documentId: string): Promise<DocumentRecord | null> => {
    const row = await db.get('SELECT * FROM documents WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL', workspaceId, documentId);
    return row ? documentRecord(row) : null;
  };
  const getMembership = async (workspaceId: string, identity: IdentityKey): Promise<WorkspaceMembership | null> => {
    const row = await db.get(`
      SELECT workspace_id, issuer, subject, role, active FROM memberships
      WHERE workspace_id = ? AND issuer = ? AND subject = ?
    `, workspaceId, identity.issuer, identity.subject);
    return row ? membershipRecord(row) : null;
  };
  const getUser = async (actor: IdentityKey): Promise<UserRecord | null> => {
    const row = await db.get('SELECT * FROM identities WHERE issuer = ? AND subject = ?', actor.issuer, actor.subject);
    return row ? userRecord(row) : null;
  };

  const commentAccess = `
    SELECT d.id AS document_id, d.workspace_id FROM documents d
    JOIN memberships m ON m.workspace_id = ? AND m.issuer = ? AND m.subject = ? AND m.active = 1
    LEFT JOIN document_grants g ON g.workspace_id = d.workspace_id AND g.document_id = d.id
      AND g.issuer = m.issuer AND g.subject = m.subject
    WHERE d.id = ? AND d.deleted_at IS NULL AND (
      d.workspace_id = m.workspace_id AND (
        d.revision = ? AND (d.created_by_issuer = m.issuer AND d.created_by_subject = m.subject OR g.issuer IS NOT NULL)
        OR d.published_revision = ? AND (m.role <> 'admin' OR g.issuer IS NOT NULL)
      )
      OR d.workspace_id <> m.workspace_id AND m.role <> 'admin' AND d.published_revision = ?
        AND EXISTS (SELECT 1 FROM shares s WHERE s.source_workspace_id = d.workspace_id
          AND s.target_workspace_id = m.workspace_id AND s.document_id = d.id AND s.status = 'accepted')
    )
  `;
  const commentAccessParameters = (workspaceId: string, documentId: string, revision: number, actor: IdentityKey) =>
    [workspaceId, actor.issuer, actor.subject, documentId, revision, revision, revision];

  const commentRecord = (row: SqlRow): DocumentComment => ({
    id: rowString(row, 'id'), documentId: rowString(row, 'document_id'), revision: rowNumber(row, 'revision'),
    authorName: rowString(row, 'author_name'),
    text: rowString(row, 'text'), itemReference: row.item_reference === null ? null : rowString(row, 'item_reference'),
    createdAt: rowString(row, 'created_at'),
  });

  const storage: SqlEngineStorage = {
    ...createPrivacyOperations(db, transaction, { getUser, listWorkspaces: actor => storage.listWorkspaces(actor) }),
    ...createMigrationOperations(db, transaction, () => storage.schemaVersion()),
    async migrate(targetVersion = LATEST_SCHEMA_VERSION) {
      if (!Number.isInteger(targetVersion) || targetVersion < 0 || targetVersion > LATEST_SCHEMA_VERSION) {
        throw new Error(`Unsupported schema version: ${targetVersion}`);
      }
      await db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL
        )
      `);
      await transaction(async () => {
        const applied = (await db.all('SELECT version FROM schema_migrations'))
          .map((row) => rowNumber(row, 'version'));
        const currentVersion = applied.length ? Math.max(...applied) : 0;
        if (targetVersion < currentVersion) {
          throw new Error('Database schema cannot be downgraded.');
        }
        for (const migration of migrations) {
          if (migration.version > currentVersion && migration.version <= targetVersion) {
            await db.exec(migration.sql);
            await db.run('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)', migration.version, timestamp());
          }
        }
      });
    },
    async schemaVersion() {
      const table = await db.tableExists('schema_migrations');
      if (!table) return 0;
      const row = await db.get('SELECT MAX(version) AS version FROM schema_migrations');
      return row?.version == null ? 0 : rowNumber(row, 'version');
    },
    getUser,
    async recordAdministrationConfiguration(administrators, workspaceCreation, recordedAt, operator) {
      await transaction(async () => {
        const configuration = JSON.stringify(administrators);
        const previous = await db.get('SELECT administrators_json, workspace_creation, operator FROM administration_configuration_audit ORDER BY id DESC LIMIT 1');
        if (!previous && !administrators.length && workspaceCreation === 'authenticated') return;
        if (previous?.administrators_json === configuration && previous.workspace_creation === workspaceCreation
          && previous.operator !== 'not-recorded') return;
        if (!operator?.trim()) {
          throw new AdministrationConfigurationError();
        }
        await db.run(`INSERT INTO administration_configuration_audit
          (source, administrators_json, workspace_creation, created_at, operator, action, outcome)
          VALUES ('deployment-configuration', ?, ?, ?, ?, ?, 'success')`, configuration, workspaceCreation, recordedAt, operator, previous ? 'administration.configure' : 'administration.bootstrap');
      });
    },
    async registerUser(actor, seenAt, verifiedEmail, displayName) {
      return transaction(async () => {
        await insertIdentity(db, actor, seenAt);
        const user = (await getUser(actor))!;
        await db.run(`UPDATE identities SET registered_at = COALESCE(registered_at, ?),
          last_seen_at = ?, verified_email = COALESCE(?, verified_email),
          display_name = CASE WHEN display_name = '' THEN COALESCE(?, display_name) ELSE display_name END
          WHERE issuer = ? AND subject = ?`, seenAt, seenAt, verifiedEmail ?? null, displayName ?? null, actor.issuer, actor.subject);
        if (!user.registeredAt) {
          await db.run('INSERT INTO account_audit (id, issuer, subject, action, created_at) VALUES (?, ?, ?, ?, ?)', randomUUID(), actor.issuer, actor.subject, 'account.register', seenAt);
        }
        if ((displayName && !user.displayName) || (verifiedEmail && verifiedEmail !== user.verifiedEmail)) {
          await db.run('INSERT INTO account_audit (id, issuer, subject, action, created_at) VALUES (?, ?, ?, ?, ?)', randomUUID(), actor.issuer, actor.subject, 'account.profile.sync', seenAt);
        }
        return (await getUser(actor))!;
      });
    },
    async updateDisplayName(actor, displayName, updatedAt) {
      return transaction(async () => {
        if (!(await getUser(actor))?.registeredAt) throw new AuthorizationError();
        await db.run('UPDATE identities SET display_name = ? WHERE issuer = ? AND subject = ?', displayName, actor.issuer, actor.subject);
        await db.run('INSERT INTO account_audit (id, issuer, subject, action, created_at) VALUES (?, ?, ?, ?, ?)', randomUUID(), actor.issuer, actor.subject, 'account.profile.update', updatedAt);
        return (await getUser(actor))!;
      });
    },
    async listAdministrativeWorkspaces(scope, query) {
      return transaction(async () => {
        const condition = `${administrativeWorkspaceCondition}
          AND (instr(lower(w.name), lower(?)) > 0 OR instr(lower(w.description), lower(?)) > 0)
          AND (? IS NULL OR EXISTS (SELECT 1 FROM memberships target WHERE target.workspace_id = w.id
            AND target.issuer = ? AND target.subject = ? AND target.active = 1))
          AND (? IS NULL OR w.id = ?)`;
        const parameters = [scope.platformAdministrator ? 1 : 0, scope.actor.issuer, scope.actor.subject,
          query.search, query.search, query.member?.issuer ?? null, query.member?.issuer ?? null, query.member?.subject ?? null,
          query.workspaceId ?? null, query.workspaceId ?? null];
        const total = rowNumber((await db.get(`SELECT COUNT(*) AS count FROM workspaces w WHERE ${condition}`, ...parameters))!, 'count');
        const items = (await db.all(`SELECT w.id, w.name, w.description, w.owner_issuer, w.owner_subject, w.created_at,
          (SELECT COUNT(*) FROM memberships m WHERE m.workspace_id = w.id AND m.active = 1) AS member_count
          FROM workspaces w WHERE ${condition} ORDER BY w.name, w.id LIMIT ? OFFSET ?`, ...parameters, query.limit, query.offset)).map((row): AdministrativeWorkspace => ({
            id: rowString(row, 'id'), name: rowString(row, 'name'), description: rowString(row, 'description'),
            owner: { issuer: rowString(row, 'owner_issuer'), subject: rowString(row, 'owner_subject') },
            createdAt: rowString(row, 'created_at'), memberCount: rowNumber(row, 'member_count'),
          }));
        return { items, total };
      });
    },
    async listAdministrativeUsers(scope, query) {
      return transaction(async () => {
        const permissionParameters = [scope.platformAdministrator ? 1 : 0, scope.actor.issuer, scope.actor.subject];
        const condition = `(? = 1 OR EXISTS (SELECT 1 FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
          WHERE m.issuer = i.issuer AND m.subject = i.subject AND ${administrativeWorkspaceCondition}))
          AND (instr(lower(i.display_name), lower(?)) > 0 OR instr(lower(i.subject), lower(?)) > 0
            OR instr(lower(COALESCE(i.verified_email, '')), lower(?)) > 0)`;
        const parameters = [scope.platformAdministrator ? 1 : 0, ...permissionParameters, query.search, query.search, query.search];
        const total = rowNumber((await db.get(`SELECT COUNT(*) AS count FROM identities i WHERE ${condition}`, ...parameters))!, 'count');
        const items = (await db.all(`SELECT i.*,
          (SELECT COUNT(*) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
            WHERE m.issuer = i.issuer AND m.subject = i.subject AND m.active = 1 AND ${administrativeWorkspaceCondition}) AS workspace_count
          FROM identities i WHERE ${condition} ORDER BY i.display_name, i.issuer, i.subject LIMIT ? OFFSET ?`, ...permissionParameters, ...parameters, query.limit, query.offset)).map((row): AdministrativeUser => ({
            ...userRecord(row), workspaceCount: rowNumber(row, 'workspace_count'),
          }));
        return { items, total };
      });
    },
    async listAdministrativeMembers(workspaceId, scope, query) {
      return transaction(async () => {
        if (!await db.get('SELECT 1 FROM workspaces WHERE id = ?', workspaceId) || (!scope.platformAdministrator
          && !await actorHasMembership(db, workspaceId, scope.actor, ['owner', 'admin']))) throw new AuthorizationError();
        const condition = `m.workspace_id = ? AND (instr(lower(i.display_name), lower(?)) > 0
          OR instr(lower(i.subject), lower(?)) > 0 OR instr(lower(COALESCE(i.verified_email, '')), lower(?)) > 0)`;
        const parameters = [workspaceId, query.search, query.search, query.search];
        const total = rowNumber((await db.get(`SELECT COUNT(*) AS count FROM memberships m JOIN identities i
          ON i.issuer = m.issuer AND i.subject = m.subject WHERE ${condition}`, ...parameters))!, 'count');
        const items = (await db.all(`SELECT i.*, m.role, m.active, m.created_at AS membership_recorded_at
          FROM memberships m JOIN identities i ON i.issuer = m.issuer AND i.subject = m.subject
          WHERE ${condition} ORDER BY m.active DESC, i.display_name, i.issuer, i.subject LIMIT ? OFFSET ?`, ...parameters, query.limit, query.offset)).map((row): AdministrativeMember => ({
            ...userRecord(row), role: membershipRecord({ ...row, workspace_id: workspaceId }).role,
            active: rowNumber(row, 'active') === 1, membershipRecordedAt: rowString(row, 'membership_recorded_at'),
          }));
        return { items, total };
      });
    },
    async createWorkspace(input: CreateWorkspace) {
      const createdAt = timestamp(input.createdAt);
      const content = input.content ?? {};
      await transaction(async () => {
        await insertIdentity(db, input.owner, createdAt);
        if (input.actor) await insertIdentity(db, input.actor, createdAt);
        await db.run(`
          INSERT INTO workspaces
            (id, name, description, owner_issuer, owner_subject, version, content_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
        `, input.id, input.name, input.description ?? '', input.owner.issuer, input.owner.subject, JSON.stringify(content), createdAt, createdAt);
        if (await hasTable(db, 'memberships')) {
          await insertMembership(db, input.id, input.owner, 'owner', createdAt);
        }
        await insertAudit(db, {
          workspaceId: input.id,
          actor: input.actor ?? input.owner,
          action: 'workspace.create',
          entityId: input.id,
          createdAt,
        });
      });
      const workspace = await getWorkspace(input.id);
      if (!workspace) throw new Error('Workspace creation did not persist.');
      return workspace;
    },
    getWorkspace,
    getMembership,
    async listWorkspaces(actor) {
      return (await db.all(`
        SELECT w.id, w.name, w.description, m.role FROM workspaces w
        JOIN memberships m ON m.workspace_id = w.id
        WHERE m.issuer = ? AND m.subject = ? AND m.active = 1 ORDER BY w.name, w.id
      `, actor.issuer, actor.subject)).map((row): ManagedWorkspace => {
        const role = rowString(row, 'role');
        if (role !== 'owner' && role !== 'admin' && role !== 'editor' && role !== 'member') {
          throw new Error('Stored workspace role is invalid.');
        }
        return { id: rowString(row, 'id'), name: rowString(row, 'name'),
          description: rowString(row, 'description'), role };
      });
    },
    async listWorkspaceDocuments(workspaceId, actor) {
      return transaction(async () => {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const rows = await db.all('SELECT id, created_by_issuer, created_by_subject FROM documents WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY id', workspaceId);
        const documents: WorkspaceDocument[] = [];
        for (const row of rows) {
            const document = await this.getReadableDocument(workspaceId, rowString(row, 'id'), actor, 'draft');
            const creator = rowString(row, 'created_by_issuer') === actor.issuer
              && rowString(row, 'created_by_subject') === actor.subject;
            const permission: 'read' | 'edit' = creator || await documentGrant(db, workspaceId, rowString(row, 'id'), actor, 'edit')
              ? 'edit' : 'read';
            if (document) documents.push({ ...document, permission });
        }
        return documents;
      });
    },
    async importDocuments(workspaceId, actor, documents) {
      return transaction(async () => {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor'])) {
          throw new AuthorizationError();
        }
        const saved: DocumentRecord[] = [];
        for (const content of documents) {
          saved.push(await this.saveDocument({
            workspaceId, actor, documentId: randomUUID(), mutationId: randomUUID(),
            expectedRevision: null, content,
          }));
        }
        return saved;
      });
    },
    async setDirectoryListed(workspaceId, actor, listed) {
      const createdAt = timestamp();
      await transaction(async () => {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner'])) throw new AuthorizationError();
        await db.run('UPDATE workspaces SET directory_listed = ? WHERE id = ?', listed ? 1 : 0, workspaceId);
        await insertAudit(db, {
          workspaceId, actor, action: listed ? 'directory.enable' : 'directory.disable',
          entityId: workspaceId, createdAt,
        });
      });
    },
    async listDirectory(workspaceId, actor) {
      if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) {
        throw new AuthorizationError();
      }
      return (await db.all(`
        SELECT id, name, description FROM workspaces
        WHERE directory_listed = 1 AND id <> ? ORDER BY id
      `, workspaceId)).map((row) => ({
        id: rowString(row, 'id'),
        name: rowString(row, 'name'),
        description: rowString(row, 'description'),
      }));
    },
    async offerShare(input: CreateShare) {
      const createdAt = timestamp();
      await transaction(async () => {
        if (!await actorHasMembership(db, input.sourceWorkspaceId, input.actor, ['owner'])) {
          throw new AuthorizationError();
        }
        const document = await db.get(`
          SELECT 1 FROM documents WHERE workspace_id = ? AND id = ?
            AND published_revision IS NOT NULL AND deleted_at IS NULL
        `, input.sourceWorkspaceId, input.documentId);
        const target = await db.get('SELECT 1 FROM workspaces WHERE id = ?', input.targetWorkspaceId);
        if (!document || !target || input.targetWorkspaceId === input.sourceWorkspaceId) {
          throw new AuthorizationError();
        }
        const existing = await db.get(`
          SELECT 1 FROM shares WHERE source_workspace_id = ? AND target_workspace_id = ?
            AND document_id = ? AND status IN ('requested', 'offered', 'accepted')
        `, input.sourceWorkspaceId, input.targetWorkspaceId, input.documentId);
        if (existing) throw new RevisionConflictError();
        await db.run(`
          INSERT INTO shares
            (id, source_workspace_id, target_workspace_id, document_id, allow_fork, status, created_at)
          VALUES (?, ?, ?, ?, ?, 'offered', ?)
        `, input.id, input.sourceWorkspaceId, input.targetWorkspaceId, input.documentId, input.allowFork ? 1 : 0, createdAt);
        await insertAudit(db, { workspaceId: input.sourceWorkspaceId, actor: input.actor,
          action: 'share.offer', entityId: input.id, createdAt });
      });
    },
    async requestShare(input) {
      const createdAt = timestamp();
      await transaction(async () => {
        if (!await actorHasMembership(db, input.targetWorkspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        const document = await db.get(`
          SELECT 1 FROM documents d JOIN workspaces w ON w.id = d.workspace_id
          WHERE d.workspace_id = ? AND d.id = ? AND w.directory_listed = 1
            AND d.published_revision IS NOT NULL AND d.deleted_at IS NULL
        `, input.sourceWorkspaceId, input.documentId);
        if (!document || input.sourceWorkspaceId === input.targetWorkspaceId) throw new AuthorizationError();
        const existing = await db.get(`
          SELECT 1 FROM shares WHERE source_workspace_id = ? AND target_workspace_id = ?
            AND document_id = ? AND status IN ('requested', 'offered', 'accepted')
        `, input.sourceWorkspaceId, input.targetWorkspaceId, input.documentId);
        if (existing) throw new RevisionConflictError();
        await db.run(`
          INSERT INTO shares
            (id, source_workspace_id, target_workspace_id, document_id, allow_fork, status, created_at)
          VALUES (?, ?, ?, ?, 0, 'requested', ?)
        `, input.id, input.sourceWorkspaceId, input.targetWorkspaceId, input.documentId, createdAt);
        await insertAudit(db, { workspaceId: input.targetWorkspaceId, actor: input.actor,
          action: 'share.request', entityId: input.id, createdAt });
      });
    },
    async approveShare(workspaceId, shareId, actor, allowFork) {
      const createdAt = timestamp();
      await transaction(async () => {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner'])) throw new AuthorizationError();
        const result = await db.run(`
          UPDATE shares SET status = 'offered', allow_fork = ?
          WHERE id = ? AND source_workspace_id = ? AND status = 'requested'
            AND EXISTS (SELECT 1 FROM documents d WHERE d.id = shares.document_id
              AND d.workspace_id = shares.source_workspace_id
              AND d.published_revision IS NOT NULL AND d.deleted_at IS NULL)
        `, allowFork ? 1 : 0, shareId, workspaceId);
        if (result.changes !== 1) throw new AuthorizationError();
        await insertAudit(db, { workspaceId, actor, action: 'share.approve', entityId: shareId, createdAt });
      });
    },
    async acceptShare(workspaceId, shareId, actor) {
      const createdAt = timestamp();
      await transaction(async () => {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])) throw new AuthorizationError();
        const result = await db.run(`
          UPDATE shares SET status = 'accepted' WHERE id = ? AND target_workspace_id = ?
            AND status = 'offered' AND EXISTS (
              SELECT 1 FROM documents WHERE documents.id = shares.document_id
                AND documents.workspace_id = shares.source_workspace_id
                AND documents.published_revision IS NOT NULL AND documents.deleted_at IS NULL
            )
        `, shareId, workspaceId);
        if (result.changes !== 1) throw new AuthorizationError();
        await insertAudit(db, { workspaceId, actor, action: 'share.accept', entityId: shareId, createdAt });
        await insertChange(db, { workspaceId, documentId: null, revision: null, kind: 'access', createdAt });
      });
    },
    async denyShare(workspaceId, shareId, actor) {
      const createdAt = timestamp();
      await transaction(async () => {
        const share = await db.get(`
          SELECT source_workspace_id, target_workspace_id, status FROM shares WHERE id = ?
        `, shareId);
        if (!share || !(
          workspaceId === rowString(share, 'source_workspace_id')
            && rowString(share, 'status') === 'requested'
            && await actorHasMembership(db, workspaceId, actor, ['owner'])
          || workspaceId === rowString(share, 'target_workspace_id')
            && rowString(share, 'status') === 'offered'
            && await actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])
        )) throw new AuthorizationError();
        await db.run("UPDATE shares SET status = 'denied' WHERE id = ?", shareId);
        await insertAudit(db, { workspaceId, actor, action: 'share.deny', entityId: shareId, createdAt });
      });
    },
    async revokeShare(workspaceId, shareId, actor) {
      const createdAt = timestamp();
      await transaction(async () => {
        const share = await db.get(`
          SELECT source_workspace_id, target_workspace_id FROM shares
          WHERE id = ? AND status IN ('offered', 'accepted')
        `, shareId);
        if (!share || !(
          workspaceId === rowString(share, 'source_workspace_id')
            && await actorHasMembership(db, workspaceId, actor, ['owner'])
          || workspaceId === rowString(share, 'target_workspace_id')
            && await actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])
        )) throw new AuthorizationError();
        await db.run("UPDATE shares SET status = 'revoked' WHERE id = ?", shareId);
        await insertAudit(db, { workspaceId, actor, action: 'share.revoke', entityId: shareId, createdAt });
        await insertChange(db, { workspaceId: rowString(share, 'target_workspace_id'),
          documentId: null, revision: null, kind: 'access', createdAt });
      });
    },
    async listShares(workspaceId, actor) {
      if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])) throw new AuthorizationError();
      return (await db.all(`
        SELECT id, source_workspace_id, target_workspace_id, document_id, status, allow_fork
        FROM shares WHERE source_workspace_id = ? OR target_workspace_id = ? ORDER BY created_at, id
      `, workspaceId, workspaceId)).map((row): ShareSummary => {
        const status = rowString(row, 'status');
        if (status !== 'requested' && status !== 'offered' && status !== 'accepted'
          && status !== 'denied' && status !== 'revoked') throw new Error('Stored share status is invalid.');
        return {
          id: rowString(row, 'id'), sourceWorkspaceId: rowString(row, 'source_workspace_id'),
          targetWorkspaceId: rowString(row, 'target_workspace_id'), documentId: rowString(row, 'document_id'),
          status, allowFork: rowNumber(row, 'allow_fork') === 1,
        };
      });
    },
    async listReceivedDocuments(workspaceId, actor) {
      if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'editor', 'member'])) {
        throw new AuthorizationError();
      }
      return (await db.all(`
        SELECT DISTINCT d.id, d.workspace_id, r.revision, r.content_json,
          d.created_at, r.created_at AS updated_at
        FROM shares s
        JOIN documents d ON d.id = s.document_id AND d.workspace_id = s.source_workspace_id
        JOIN document_revisions r ON r.document_id = d.id AND r.revision = d.published_revision
        WHERE s.target_workspace_id = ? AND s.status = 'accepted' AND d.deleted_at IS NULL
        ORDER BY d.id
      `, workspaceId)).map(documentRecord);
    },
    async forkReceivedDocument(workspaceId, shareId, actor, documentId) {
      const createdAt = timestamp();
      return transaction(async () => {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'editor'])) throw new AuthorizationError();
        const source = await db.get(`
          SELECT r.content_json FROM shares s
          JOIN documents d ON d.id = s.document_id AND d.workspace_id = s.source_workspace_id
          JOIN document_revisions r ON r.document_id = d.id AND r.revision = d.published_revision
          WHERE s.id = ? AND s.target_workspace_id = ? AND s.status = 'accepted'
            AND s.allow_fork = 1 AND d.deleted_at IS NULL
        `, shareId, workspaceId);
        if (!source) throw new AuthorizationError();
        const contentJson = rowString(source, 'content_json');
        const result = await db.run(`
          INSERT INTO documents
            (id, workspace_id, revision, content_json, created_by_issuer, created_by_subject, created_at, updated_at)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING
        `, documentId, workspaceId, contentJson, actor.issuer, actor.subject, createdAt, createdAt);
        if (result.changes !== 1) throw new RevisionConflictError();
        await db.run(`
          INSERT INTO document_revisions
            (document_id, revision, content_json, created_by_issuer, created_by_subject, created_at)
          VALUES (?, 1, ?, ?, ?, ?)
        `, documentId, contentJson, actor.issuer, actor.subject, createdAt);
        await insertAudit(db, { workspaceId, actor, action: 'share.fork', entityId: documentId, createdAt });
        await insertChange(db, { workspaceId, documentId, revision: 1, kind: 'document', createdAt });
        const copy = await getDocument(workspaceId, documentId);
        if (!copy) throw new Error('Fork did not persist.');
        return copy;
      });
    },
    async updatePresence(workspaceId, documentId, actor, now) {
      await transaction(async () => {
        const document = await db.get(`
          SELECT created_by_issuer, created_by_subject FROM documents
          WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL
        `, workspaceId, documentId);
        const creator = document && rowString(document, 'created_by_issuer') === actor.issuer
          && rowString(document, 'created_by_subject') === actor.subject;
        if (!document || !await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])
          || (!creator && !await documentGrant(db, workspaceId, documentId, actor, 'edit'))) {
          throw new AuthorizationError();
        }
        await db.run('DELETE FROM document_presence WHERE document_id = ? AND expires_at <= ?', documentId, now);
        await db.run(`
          INSERT INTO document_presence (workspace_id, document_id, issuer, subject, expires_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(document_id, issuer, subject) DO UPDATE SET expires_at = excluded.expires_at
        `, workspaceId, documentId, actor.issuer, actor.subject, new Date(Date.parse(now) + 60_000).toISOString());
      });
    },
    async listPresence(workspaceId, documentId, actor, now) {
      return transaction(async () => {
        if (!await this.getReadableDocument(workspaceId, documentId, actor, 'draft')) throw new AuthorizationError();
        return (await db.all(`
          SELECT p.issuer, p.subject, p.expires_at FROM document_presence p
          JOIN memberships m ON m.workspace_id = p.workspace_id
            AND m.issuer = p.issuer AND m.subject = p.subject AND m.active = 1
          JOIN documents d ON d.id = p.document_id AND d.workspace_id = p.workspace_id
          WHERE p.workspace_id = ? AND p.document_id = ? AND p.expires_at > ?
            AND (d.created_by_issuer = p.issuer AND d.created_by_subject = p.subject OR EXISTS (
              SELECT 1 FROM document_grants g WHERE g.workspace_id = p.workspace_id
                AND g.document_id = p.document_id AND g.issuer = p.issuer
                AND g.subject = p.subject AND g.permission = 'edit'
            ))
          ORDER BY p.issuer, p.subject
        `, workspaceId, documentId, now)).map((row) => ({
          issuer: rowString(row, 'issuer'),
          subject: rowString(row, 'subject'),
          expiresAt: rowString(row, 'expires_at'),
        }));
      });
    },
    async createEditingHold(workspaceId, documentId, actor, id, createdAt) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)
        || !Number.isFinite(Date.parse(createdAt))) throw new Error('Invalid editing hold.');
      await transaction(async () => {
        const document = await db.get(`SELECT created_by_issuer, created_by_subject FROM documents
          WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL`, workspaceId, documentId);
        const creator = document && document.created_by_issuer === actor.issuer && document.created_by_subject === actor.subject;
        if (!document || !await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])
          || (!creator && !await documentGrant(db, workspaceId, documentId, actor, 'edit'))) throw new AuthorizationError();
        const existing = await db.get('SELECT workspace_id, document_id, issuer, subject FROM document_editing_holds WHERE id = ?', id);
        if (existing) {
          if (existing.workspace_id !== workspaceId || existing.document_id !== documentId
            || existing.issuer !== actor.issuer || existing.subject !== actor.subject) throw new RevisionConflictError();
          await db.run('UPDATE document_editing_holds SET created_at = created_at WHERE id = ?', id);
          return;
        }
        await db.run(`INSERT INTO document_editing_holds (id, workspace_id, document_id, issuer, subject, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`, id, workspaceId, documentId, actor.issuer, actor.subject, createdAt);
        await insertAudit(db, { workspaceId, actor, action: 'document.editing-hold.create', entityId: documentId, createdAt });
      });
    },
    async listEditingHolds(workspaceId, actor, documentId, holdId) {
      if (documentId === undefined) {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])) throw new AuthorizationError();
      } else if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) {
        throw new AuthorizationError();
      }
      const rows = documentId === undefined
        ? await db.all(`SELECT h.id, h.document_id, h.created_at, h.issuer, h.subject, i.display_name FROM document_editing_holds h
          JOIN identities i ON i.issuer = h.issuer AND i.subject = h.subject
          WHERE h.workspace_id = ? AND EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = h.workspace_id
            AND m.issuer = ? AND m.subject = ? AND m.active = 1 AND m.role IN ('owner', 'admin'))
          ORDER BY h.created_at, h.id LIMIT 100`, workspaceId, actor.issuer, actor.subject)
        : await db.all(`SELECT h.id, h.document_id, h.created_at, h.issuer, h.subject, i.display_name FROM document_editing_holds h
          JOIN identities i ON i.issuer = h.issuer AND i.subject = h.subject
          WHERE h.workspace_id = ? AND h.document_id = ? AND h.issuer = ? AND h.subject = ?
            AND h.id = COALESCE(?, h.id)
            AND EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = h.workspace_id
              AND m.issuer = h.issuer AND m.subject = h.subject AND m.active = 1)
          ORDER BY h.created_at DESC, h.id DESC LIMIT 100`, workspaceId, documentId, actor.issuer, actor.subject, holdId ?? null);
      return rows.map(row => ({ id: rowString(row, 'id'), documentId: rowString(row, 'document_id'),
        actor: { issuer: rowString(row, 'issuer'), subject: rowString(row, 'subject') },
        actorName: rowString(row, 'display_name'), createdAt: rowString(row, 'created_at') }));
    },
    async releaseEditingHold(workspaceId, id, actor, operator, documentId) {
      await transaction(async () => {
        const allowed = await actorHasMembership(db, workspaceId, actor,
          operator ? ['owner', 'admin'] : ['owner', 'admin', 'editor', 'member']);
        if (!allowed) throw new AuthorizationError();
        const hold = await db.get(`SELECT document_id, issuer, subject FROM document_editing_holds
          WHERE workspace_id = ? AND id = ?`, workspaceId, id);
        if (!hold || (documentId !== undefined && hold.document_id !== documentId)
          || (!operator && (hold.issuer !== actor.issuer || hold.subject !== actor.subject))) {
          throw new AuthorizationError();
        }
        await db.run('DELETE FROM document_editing_holds WHERE workspace_id = ? AND id = ?', workspaceId, id);
        await insertAudit(db, { workspaceId, actor, action: 'document.editing-hold.release',
          entityId: rowString(hold, 'document_id'), createdAt: timestamp() });
      });
    },
    async getInstanceCatalogue(actor, catalogueVersion) {
      const membership = await db.get(`SELECT 1 AS allowed FROM memberships m
        JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.issuer = ? AND m.subject = ? AND m.active = 1 LIMIT 1`, actor.issuer, actor.subject);
      if (!membership) throw new AuthorizationError();
      const row = catalogueVersion === undefined
        ? await db.get(`SELECT versions.catalogue_version, versions.content_json, versions.created_at
          FROM instance_catalogue_state state
          JOIN instance_catalogue_versions versions ON versions.catalogue_version = state.current_version
          WHERE state.singleton_id = 1`)
        : await db.get(`SELECT catalogue_version, content_json, created_at
          FROM instance_catalogue_versions WHERE catalogue_version = ?`, catalogueVersion);
      if (!row) return null;
      return {
        catalogueVersion: rowString(row, 'catalogue_version'),
        content: parseJson(row.content_json),
        createdAt: rowString(row, 'created_at'),
      } satisfies InstanceCatalogueVersion;
    },
    async saveInstanceCatalogue(input: SaveInstanceCatalogue) {
      if (!input.catalogueVersion || input.catalogueVersion.length > 200) throw new Error('Invalid catalogue version.');
      const contentJson = stableJson(input.content);
      if (new TextEncoder().encode(contentJson).length > 1_900_000) throw new Error('Catalogue content exceeds its size limit.');
      const createdAt = timestamp(input.createdAt);
      await transaction(async () => {
        const administrator = await db.get(`SELECT 1 AS allowed FROM memberships m
          JOIN workspaces w ON w.id = m.workspace_id
          WHERE m.issuer = ? AND m.subject = ? AND m.active = 1 AND m.role IN ('owner', 'admin') LIMIT 1`,
        input.actor.issuer, input.actor.subject);
        if (!administrator) throw new AuthorizationError();
        const state = await db.get('SELECT current_version FROM instance_catalogue_state WHERE singleton_id = 1');
        if (!state || state.current_version !== input.expectedVersion) throw new RevisionConflictError();
        if (await db.get('SELECT 1 AS present FROM instance_catalogue_versions WHERE catalogue_version = ?', input.catalogueVersion)) {
          throw new RevisionConflictError();
        }
        await insertIdentity(db, input.actor, createdAt);
        const inserted = await db.run(`INSERT INTO instance_catalogue_versions
          (catalogue_version, content_json, created_by_issuer, created_by_subject, created_at)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT(catalogue_version) DO NOTHING`,
        input.catalogueVersion, contentJson, input.actor.issuer, input.actor.subject, createdAt);
        if (inserted.changes !== 1) throw new RevisionConflictError();
        const result = input.expectedVersion === null
          ? await db.run(`UPDATE instance_catalogue_state SET current_version = ?
            WHERE singleton_id = 1 AND current_version IS NULL`, input.catalogueVersion)
          : await db.run(`UPDATE instance_catalogue_state SET current_version = ?
            WHERE singleton_id = 1 AND current_version = ?`, input.catalogueVersion, input.expectedVersion);
        if (result.changes !== 1) throw new RevisionConflictError();
        await db.run(`INSERT INTO instance_catalogue_audit
          (id, catalogue_version, actor_issuer, actor_subject, action, created_at)
          VALUES (?, ?, ?, ?, 'catalogue.publish', ?)`,
        randomUUID(), input.catalogueVersion, input.actor.issuer, input.actor.subject, createdAt);
      });
      return {
        catalogueVersion: input.catalogueVersion,
        content: input.content,
        createdAt,
      };
    },
    async setMembership(input: SetWorkspaceMembership) {
      const createdAt = timestamp();
      let updated: WorkspaceMembership | null = null;
      await transaction(async () => {
        if (!input.platformAdministrator && !await actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        const current = await getMembership(input.workspaceId, input.member);
        if (current?.role === 'owner') throw new AuthorizationError();
        if (input.role === 'owner') throw new AuthorizationError();
        if (current?.active && current.role === 'admin' && input.role !== 'admin') {
          const activeAdmins = await db.get(`
            SELECT COUNT(*) AS count FROM memberships
            WHERE workspace_id = ? AND active = 1 AND role = 'admin'
          `, input.workspaceId);
          if (rowNumber(activeAdmins!, 'count') <= 1) throw new AuthorizationError();
        }

        await insertIdentity(db, input.actor, createdAt);
        await insertIdentity(db, input.member, createdAt);
        if (current) {
          await db.run(`
            UPDATE memberships SET role = COALESCE(?, role), active = ?
            WHERE workspace_id = ? AND issuer = ? AND subject = ?
          `, input.role, input.role === null ? 0 : 1, input.workspaceId, input.member.issuer, input.member.subject);
        } else if (input.role !== null) {
          await insertMembership(db, input.workspaceId, input.member, input.role, createdAt);
        } else {
          throw new AuthorizationError();
        }
        await insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: input.role === null ? 'membership.remove' : 'membership.set',
          entityId: `${input.member.issuer}|${input.member.subject}`,
          createdAt,
        });
        await insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: null,
          revision: null,
          kind: 'access',
          createdAt,
        });
        updated = await getMembership(input.workspaceId, input.member);
      });
      return updated;
    },
    async createInvitation(input: CreateInvitation) {
      const createdAt = timestamp(input.createdAt);
      const expiresAt = input.expiresAt ?? new Date(Date.parse(createdAt) + 7 * 24 * 60 * 60 * 1000).toISOString();
      if (!input.token || input.token.length < 32) throw new Error('Invitation token must be high entropy.');
      if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.parse(createdAt)) {
        throw new Error('Invitation expiry must be after creation.');
      }
      let record: InvitationRecord | undefined;
      await transaction(async () => {
        if (!await actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        await insertIdentity(db, input.actor, createdAt);
        await db.run(`
          INSERT INTO invitations
            (id, workspace_id, invited_by_issuer, invited_by_subject, target_email_hash,
              token_hash, role, expires_at, accepted_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `, input.id, input.workspaceId, input.actor.issuer, input.actor.subject, normalizedEmailHash(input.email), sha256(input.token), input.role, expiresAt, createdAt);
        await insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: 'invitation.create',
          entityId: input.id,
          createdAt,
        });
        record = invitationRecord((await db.get('SELECT * FROM invitations WHERE id = ?', input.id))!);
      });
      if (!record) throw new Error('Invitation creation did not persist.');
      return record;
    },
    async getInvitation(id: string) {
      const row = await db.get('SELECT * FROM invitations WHERE id = ?', id);
      return row ? invitationRecord(row) : null;
    },
    async consumeRateLimit(input: RateLimitRequest) {
      if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 1_000
        || !Number.isInteger(input.windowMs) || input.windowMs < 1_000 || input.windowMs > 24 * 60 * 60 * 1000
        || !/^[a-z][a-z0-9._-]{0,63}$/u.test(input.action)) {
        throw new Error('Rate-limit configuration is invalid.');
      }
      const attemptedAt = timestamp(input.attemptedAt);
      const attemptedAtMs = Date.parse(attemptedAt);
      if (!Number.isFinite(attemptedAtMs)) throw new Error('Rate-limit timestamp is invalid.');
      const windowStartMs = Math.floor(attemptedAtMs / input.windowMs) * input.windowMs;
      const windowStart = new Date(windowStartMs).toISOString();
      const resetsAt = new Date(windowStartMs + input.windowMs).toISOString();
      let requestCount = 0;
      await transaction(async () => {
        await insertIdentity(db, input.actor, attemptedAt);
        await db.run(`
          INSERT INTO rate_limit_windows
            (workspace_id, issuer, subject, action, window_start, request_count)
          VALUES (?, ?, ?, ?, ?, 1)
          ON CONFLICT(workspace_id, issuer, subject, action, window_start)
          DO UPDATE SET request_count = request_count + 1
        `, input.workspaceId, input.actor.issuer, input.actor.subject, input.action, windowStart);
        const row = await db.get(`
          SELECT request_count FROM rate_limit_windows
          WHERE workspace_id = ? AND issuer = ? AND subject = ? AND action = ? AND window_start = ?
        `, input.workspaceId, input.actor.issuer, input.actor.subject, input.action, windowStart);
        requestCount = rowNumber(row!, 'request_count');
        await insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: `request.${input.action}`,
          entityId: input.action,
          outcome: requestCount <= input.limit ? 'allowed' : 'rate_limited',
          createdAt: attemptedAt,
        });
        await db.run('DELETE FROM rate_limit_windows WHERE window_start < ?', new Date(attemptedAtMs - 24 * 60 * 60 * 1000).toISOString());
      });
      return {
        allowed: requestCount <= input.limit,
        remaining: Math.max(input.limit - requestCount, 0),
        resetsAt,
      };
    },
    async acceptInvitation(input: AcceptInvitation) {
      const acceptedAt = timestamp(input.acceptedAt);
      let accepted: WorkspaceMembership | null = null;
      await transaction(async () => {
        const row = await db.get('SELECT * FROM invitations WHERE id = ?', input.invitationId);
        if (!row || row.accepted_at !== null || Date.parse(rowString(row, 'expires_at')) <= Date.parse(acceptedAt)
          || !hashMatches(rowString(row, 'token_hash'), input.token)
          || !digestMatches(rowString(row, 'target_email_hash'), normalizedEmailHash(input.verifiedEmail))) {
          throw new InvitationRejectedError();
        }
        const workspaceId = rowString(row, 'workspace_id');
        const existingMembership = await getMembership(workspaceId, input.actor);
        if (existingMembership?.active) throw new InvitationRejectedError();
        await insertIdentity(db, input.actor, acceptedAt);
        const result = await db.run(`
          UPDATE invitations SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL
            AND expires_at > ?
        `, acceptedAt, input.invitationId, acceptedAt);
        if (result.changes !== 1) throw new InvitationRejectedError();
        if (existingMembership) {
          await db.run(`
            UPDATE memberships SET role = ?, active = 1, created_at = ?
            WHERE workspace_id = ? AND issuer = ? AND subject = ?
          `, rowString(row, 'role'), acceptedAt, workspaceId, input.actor.issuer, input.actor.subject);
        } else {
          await insertMembership(db, workspaceId, input.actor, rowString(row, 'role') as WorkspaceRole, acceptedAt);
        }
        await insertAudit(db, {
          workspaceId,
          actor: input.actor,
          action: 'invitation.accept',
          entityId: input.invitationId,
          createdAt: acceptedAt,
        });
        await insertChange(db, {
          workspaceId,
          documentId: null,
          revision: null,
          kind: 'access',
          createdAt: acceptedAt,
        });
        accepted = await getMembership(workspaceId, input.actor);
      });
      if (!accepted) throw new InvitationRejectedError();
      return accepted;
    },
    async saveWorkspaceContent(input: SaveWorkspaceContent) {
      const updatedAt = timestamp(input.updatedAt);
      await transaction(async () => {
        if (!await actorHasMembership(db, input.id, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        await insertAudit(db, {
          workspaceId: input.id,
          actor: input.actor,
          action: 'workspace.update',
          entityId: input.id,
          createdAt: updatedAt,
        });
        const result = await db.run(`
          UPDATE workspaces
          SET content_json = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND version = ?
        `, JSON.stringify(input.content), updatedAt, input.id, input.expectedVersion);
        if (result.changes !== 1) throw new RevisionConflictError();
      });
      const workspace = await getWorkspace(input.id);
      if (!workspace) throw new Error('Workspace update did not persist.');
      return workspace;
    },
    async saveDocument(input: SaveDocument) {
      const updatedAt = timestamp(input.updatedAt);
      const nextRevision = input.expectedRevision === null ? 1 : input.expectedRevision + 1;
      const contentJson = stableJson(input.content);
      const payloadHash = sha256(stableJson({
        workspaceId: input.workspaceId,
        documentId: input.documentId,
        expectedRevision: input.expectedRevision,
        content: input.content,
      }));
      let saved: DocumentRecord | null = null;
      await transaction(async () => {
        if (!await actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const existing = await db.get(`
          SELECT created_by_issuer, created_by_subject, deleted_at FROM documents
          WHERE workspace_id = ? AND id = ?
        `, input.workspaceId, input.documentId);
        if (existing && existing.deleted_at !== null) throw new RevisionConflictError();
        const isCreator = !!existing
          && rowString(existing, 'created_by_issuer') === input.actor.issuer
          && rowString(existing, 'created_by_subject') === input.actor.subject;
        if (existing ? !isCreator && !await documentGrant(db, input.workspaceId, input.documentId, input.actor, 'edit')
          : input.expectedRevision !== null
            || !await actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin', 'editor'])) {
          throw new AuthorizationError();
        }
        const receipt = await db.get(`
          SELECT payload_hash, result_json FROM mutation_receipts
          WHERE workspace_id = ? AND actor_issuer = ? AND actor_subject = ? AND mutation_id = ?
        `, input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId);
        if (receipt) {
          if (rowString(receipt, 'payload_hash') !== payloadHash) throw new MutationReplayError();
          saved = parseDocumentRecord(JSON.parse(rowString(receipt, 'result_json')));
          return;
        }
        await insertIdentity(db, input.actor, updatedAt);
        await insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: 'document.save',
          entityId: input.documentId,
          createdAt: updatedAt,
        });
        if (input.expectedRevision === null) {
          const result = await db.run(`
            INSERT INTO documents
              (id, workspace_id, revision, content_json, created_by_issuer, created_by_subject, created_at, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING
          `, input.documentId, input.workspaceId, contentJson, input.actor.issuer, input.actor.subject, updatedAt, updatedAt);
          if (result.changes !== 1) throw new RevisionConflictError();
        } else {
          const result = await db.run(`
            UPDATE documents SET revision = revision + 1, content_json = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ? AND revision = ?
          `, contentJson, updatedAt, input.documentId, input.workspaceId, input.expectedRevision);
          if (result.changes !== 1) throw new RevisionConflictError();
        }
        await db.run(`
          INSERT INTO document_revisions
            (document_id, revision, content_json, created_by_issuer, created_by_subject, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `, input.documentId, nextRevision, contentJson, input.actor.issuer, input.actor.subject, updatedAt);
        const row = await db.get('SELECT * FROM documents WHERE workspace_id = ? AND id = ?', input.workspaceId, input.documentId);
        if (!row) throw new Error('Document save did not persist.');
        saved = documentRecord(row);
        await db.run(`
          INSERT INTO mutation_receipts
            (workspace_id, actor_issuer, actor_subject, mutation_id, payload_hash, result_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `, input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId, payloadHash, stableJson({
            id: saved.id,
            workspaceId: saved.workspaceId,
            revision: saved.revision,
            content: saved.content,
            createdAt: saved.createdAt,
            updatedAt: saved.updatedAt,
          }), updatedAt);
        await insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: input.documentId,
          revision: nextRevision,
          kind: 'document',
          createdAt: updatedAt,
        });
      });
      if (!saved) throw new Error('Document save did not persist.');
      return saved;
    },
    getDocument,
    async getReadableDocument(workspaceId, documentId, actor, visibility) {
      if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) return null;
      if (visibility === 'draft') {
        const row = await db.get(`
          SELECT * FROM documents WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL
            AND (created_by_issuer = ? AND created_by_subject = ?
              OR EXISTS (
                SELECT 1 FROM document_grants
                WHERE document_grants.workspace_id = documents.workspace_id
                  AND document_grants.document_id = documents.id
                  AND document_grants.issuer = ? AND document_grants.subject = ?
              ))
        `, workspaceId, documentId, actor.issuer, actor.subject, actor.issuer, actor.subject);
        return row ? documentRecord(row) : null;
      }
      const membership = await getMembership(workspaceId, actor);
      if (membership?.role === 'admin'
        && !await documentGrant(db, workspaceId, documentId, actor, 'read')) return null;
      const row = await db.get(`
        SELECT d.id, d.workspace_id, r.revision, r.content_json,
          d.created_at, d.updated_at
        FROM documents d JOIN document_revisions r
          ON r.document_id = d.id AND r.revision = d.published_revision
        WHERE d.workspace_id = ? AND d.id = ? AND d.published_revision IS NOT NULL
          AND d.deleted_at IS NULL
      `, workspaceId, documentId);
      return row ? documentRecord(row) : null;
    },
    async getPublishedRevisionDocument(workspaceId, documentId, revision, actor) {
      if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) return null;
      const membership = await getMembership(workspaceId, actor);
      if (membership?.role === 'admin'
        && !await documentGrant(db, workspaceId, documentId, actor, 'read')) return null;
      const row = await db.get(`
        SELECT d.id, d.workspace_id, r.revision, r.content_json,
          d.created_at, r.created_at AS updated_at
        FROM documents d JOIN document_revisions r ON r.document_id = d.id
        WHERE d.workspace_id = ? AND d.id = ? AND r.revision = ? AND d.deleted_at IS NULL
      `, workspaceId, documentId, revision);
      return row ? documentRecord(row) : null;
    },
    async listDocumentComments(workspaceId, documentId, revision, actor, offset) {
      if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
        throw new Error('Invalid comment query.');
      }
      const rows = await db.all(`
        WITH accessible AS (${commentAccess})
        SELECT c.*, i.display_name AS author_name FROM accessible a
        LEFT JOIN (
          SELECT * FROM document_comments WHERE document_id = ? AND revision = ?
          ORDER BY created_at, id LIMIT 100 OFFSET ?
        ) c ON c.document_id = a.document_id
        LEFT JOIN identities i ON i.issuer = c.actor_issuer AND i.subject = c.actor_subject
        ORDER BY c.created_at, c.id
      `, ...commentAccessParameters(workspaceId, documentId, revision, actor), documentId, revision, offset);
      if (!rows.length) return null;
      return rows.filter(row => row.id !== null).map(commentRecord);
    },
    async addDocumentComment(input) {
      if (!Number.isSafeInteger(input.revision) || input.revision < 1
        || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 4000
        || !(input.itemReference === null || typeof input.itemReference === 'string'
          && input.itemReference.length > 0 && input.itemReference.length <= 512)
        || !Number.isFinite(Date.parse(input.createdAt))) throw new Error('Invalid comment.');
      return transaction(async () => {
        const accessible = await db.get(commentAccess,
          ...commentAccessParameters(input.workspaceId, input.documentId, input.revision, input.actor));
        if (!accessible) return null;
        const source = rowString(accessible, 'workspace_id');
        const comment: DocumentComment = {
          id: randomUUID(), documentId: input.documentId, revision: input.revision,
          authorName: (await getUser(input.actor))?.displayName ?? '',
          text: input.text, itemReference: input.itemReference, createdAt: input.createdAt,
        };
        await db.run(`
          INSERT INTO document_comments
            (id, workspace_id, document_id, revision, actor_issuer, actor_subject, text, item_reference, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, comment.id, source, comment.documentId, comment.revision, input.actor.issuer, input.actor.subject,
        comment.text, comment.itemReference, comment.createdAt);
        await insertAudit(db, { workspaceId: source, actor: input.actor, action: 'document.comment',
          entityId: comment.documentId, createdAt: input.createdAt });
        return comment;
      });
    },
    async grantDocumentAccess(input: GrantDocumentAccess) {
      const createdAt = timestamp();
      await transaction(async () => {
        if (!await actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])
          || !await actorHasMembership(db, input.workspaceId, input.grantee, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const document = await db.get('SELECT 1 FROM documents WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL', input.workspaceId, input.documentId);
        if (!document) throw new Error('Document does not exist.');
        if (input.granted) {
          await db.run(`
            INSERT INTO document_grants (workspace_id, document_id, issuer, subject, permission)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(document_id, issuer, subject) DO UPDATE SET permission = excluded.permission
          `, input.workspaceId, input.documentId, input.grantee.issuer, input.grantee.subject, input.permission);
        } else {
          await db.run(`
            DELETE FROM document_grants WHERE workspace_id = ? AND document_id = ?
              AND issuer = ? AND subject = ?
          `, input.workspaceId, input.documentId, input.grantee.issuer, input.grantee.subject);
        }
        await insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: input.granted ? 'document.grant' : 'document.grant.revoke',
          entityId: input.documentId,
          createdAt,
        });
        await insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: null,
          revision: null,
          kind: 'access',
          createdAt,
        });
      });
    },
    async publishDocument(input: PublishDocument) {
      const updatedAt = timestamp(input.updatedAt);
      await transaction(async () => {
        if (!await actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        const result = await db.run(`
          UPDATE documents SET published_revision = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
            AND deleted_at IS NULL
            AND (? IS NULL OR EXISTS (
              SELECT 1 FROM document_revisions
              WHERE document_revisions.document_id = documents.id
                AND document_revisions.revision = ?
            ))
        `, input.revision, updatedAt, input.workspaceId, input.documentId, input.revision, input.revision);
        if (result.changes !== 1) throw new Error('Document or revision does not exist.');
        await insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: input.revision === null ? 'document.withdraw' : 'document.publish',
          entityId: input.documentId,
          createdAt: updatedAt,
        });
        await insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: input.documentId,
          revision: input.revision,
          kind: input.revision === null ? 'access' : 'published',
          createdAt: updatedAt,
        });
      });
    },
    async deleteDocument(input: DeleteDocument) {
      const deletedAt = timestamp(input.deletedAt);
      const payloadHash = sha256(stableJson({
        workspaceId: input.workspaceId,
        documentId: input.documentId,
        expectedRevision: input.expectedRevision,
        deleted: true,
      }));
      await transaction(async () => {
        if (!await actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const document = await db.get(`
          SELECT revision, created_by_issuer, created_by_subject, deleted_at
          FROM documents WHERE workspace_id = ? AND id = ?
        `, input.workspaceId, input.documentId);
        const isCreator = !!document
          && rowString(document, 'created_by_issuer') === input.actor.issuer
          && rowString(document, 'created_by_subject') === input.actor.subject;
        if (!document || !isCreator && !await documentGrant(db, input.workspaceId, input.documentId, input.actor, 'edit')) {
          throw new AuthorizationError();
        }
        if (await hasTable(db, 'workspace_privacy')) {
          const privacy = await db.get('SELECT legal_hold FROM workspace_privacy WHERE workspace_id = ?', input.workspaceId);
          if (privacy && rowNumber(privacy, 'legal_hold') === 1) throw new PrivacyPolicyError('legal_hold');
        }
        const receipt = await db.get(`
          SELECT payload_hash FROM mutation_receipts
          WHERE workspace_id = ? AND actor_issuer = ? AND actor_subject = ? AND mutation_id = ?
        `, input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId);
        if (receipt) {
          if (rowString(receipt, 'payload_hash') !== payloadHash) throw new MutationReplayError();
          return;
        }
        if (document.deleted_at !== null || rowNumber(document, 'revision') !== input.expectedRevision) {
          throw new RevisionConflictError();
        }
        const nextRevision = input.expectedRevision + 1;
        const result = await db.run(`
          UPDATE documents SET deleted_at = ?, revision = revision + 1, updated_at = ?
          WHERE workspace_id = ? AND id = ? AND revision = ? AND deleted_at IS NULL
        `, deletedAt, deletedAt, input.workspaceId, input.documentId, input.expectedRevision);
        if (result.changes !== 1) throw new RevisionConflictError();
        await insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: 'document.delete',
          entityId: input.documentId,
          createdAt: deletedAt,
        });
        await insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: input.documentId,
          revision: nextRevision,
          kind: 'deleted',
          createdAt: deletedAt,
        });
        await db.run(`
          INSERT INTO mutation_receipts
            (workspace_id, actor_issuer, actor_subject, mutation_id, payload_hash, result_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `, input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId, payloadHash, '{"deleted":true}', deletedAt);
      });
    },
    async changeWatermark(workspaceId: string) {
      const row = await db.get('SELECT COALESCE(MAX(change_id), 0) AS watermark FROM change_log WHERE workspace_id = ?', workspaceId);
      return rowNumber(row!, 'watermark');
    },
    async getPublishedSnapshot(workspaceId: string, actor: IdentityKey): Promise<WorkspaceSnapshot> {
      return transaction(async () => {
        if (!await actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const ids = (await db.all(`
          SELECT id FROM documents
          WHERE workspace_id = ? AND published_revision IS NOT NULL AND deleted_at IS NULL
          ORDER BY id
        `, workspaceId));
        const documents: DocumentRecord[] = [];
        for (const row of ids) {
          const documentId = rowString(row, 'id');
          const document = await this.getReadableDocument(workspaceId, documentId, actor, 'published');
          if (document) documents.push(document);
        }
        return { watermark: await this.changeWatermark(workspaceId), documents };
      });
    },
    async hasVisibilityChangesAfter(workspaceId: string, after: number, through: number) {
      const row = await db.get(`
        SELECT 1 AS found FROM change_log
        WHERE workspace_id = ? AND change_id > ? AND change_id <= ? AND kind IN ('access', 'deleted')
        LIMIT 1
      `, workspaceId, after, through);
      return !!row;
    },
    async listChanges(workspaceId: string, after: number, through: number, limit: number) {
      if (!Number.isInteger(after) || after < 0 || !Number.isInteger(through) || through < after
        || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('Change-page bounds are invalid.');
      }
      return (await db.all(`
        SELECT change_id, workspace_id, document_id, revision, kind, created_at
        FROM change_log
        WHERE workspace_id = ? AND change_id > ? AND change_id <= ?
        ORDER BY change_id LIMIT ?
      `, workspaceId, after, through, limit)).map((row): WorkspaceChange => {
        const kind = rowString(row, 'kind');
        if (kind !== 'document' && kind !== 'published' && kind !== 'access' && kind !== 'deleted') {
          throw new Error('Stored change kind is invalid.');
        }
        return {
          changeId: rowNumber(row, 'change_id'),
          workspaceId: rowString(row, 'workspace_id'),
          documentId: row.document_id === null ? null : rowString(row, 'document_id'),
          revision: row.revision === null ? null : rowNumber(row, 'revision'),
          kind,
          createdAt: rowString(row, 'created_at'),
        };
      });
    },
    async listAudit(workspaceId: string) {
      return (await db.all(`
        SELECT id, workspace_id, actor_issuer, actor_subject, action, entity_id, outcome, created_at
        FROM audit_log WHERE workspace_id = ? ORDER BY created_at, id
      `, workspaceId)).map((row): AuditEntry => ({
        id: rowString(row, 'id'),
        workspaceId: rowString(row, 'workspace_id'),
        actor: {
          issuer: rowString(row, 'actor_issuer'),
          subject: rowString(row, 'actor_subject'),
        },
        action: rowString(row, 'action'),
        entityId: rowString(row, 'entity_id'),
        outcome: rowString(row, 'outcome'),
        createdAt: rowString(row, 'created_at'),
      }));
    },
    async getPublishedRevision(documentId: string) {
      const row = await db.get('SELECT published_revision FROM documents WHERE id = ? AND deleted_at IS NULL', documentId);
      if (!row) return null;
      return row.published_revision === null ? null : rowNumber(row, 'published_revision');
    },
    async close() {
      await db.close();
    },
  };
  return serializeStorage(storage);
}
