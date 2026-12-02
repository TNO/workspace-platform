import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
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
  GrantDocumentAccess,
  DeleteDocument,
  InvitationRecord,
  IdentityKey,
  ManagedWorkspace,
  PublishDocument,
  RateLimitRequest,
  SaveDocument,
  SaveWorkspaceContent,
  ShareSummary,
  SetWorkspaceMembership,
  WorkspaceRecord,
  WorkspaceMembership,
  WorkspaceRole,
  WorkspaceChange,
  WorkspaceSnapshot,
  WorkspaceStorage,
} from '@workspace-platform/storage-contract';
import {
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  RevisionConflictError,
} from '@workspace-platform/storage-contract';

export { AuthorizationError, InvitationRejectedError, MutationReplayError, RevisionConflictError };

const LATEST_SCHEMA_VERSION = 9;

const migrations = [
  {
    version: 1,
    sql: `
      CREATE TABLE identities (
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (issuer, subject)
      );
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        owner_issuer TEXT NOT NULL,
        owner_subject TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        content_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (owner_issuer, owner_subject) REFERENCES identities(issuer, subject)
      );
      CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        published_revision INTEGER,
        content_json TEXT NOT NULL,
        created_by_issuer TEXT NOT NULL,
        created_by_subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT,
        FOREIGN KEY (created_by_issuer, created_by_subject) REFERENCES identities(issuer, subject),
        FOREIGN KEY (id, published_revision)
          REFERENCES document_revisions(document_id, revision)
          DEFERRABLE INITIALLY DEFERRED
      );
      CREATE TABLE document_revisions (
        document_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        content_json TEXT NOT NULL,
        created_by_issuer TEXT NOT NULL,
        created_by_subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (document_id, revision),
        FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE RESTRICT,
        FOREIGN KEY (created_by_issuer, created_by_subject) REFERENCES identities(issuer, subject)
      );
      CREATE TABLE audit_log (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        actor_issuer TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        action TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT,
        FOREIGN KEY (actor_issuer, actor_subject) REFERENCES identities(issuer, subject)
      );
      CREATE INDEX workspaces_owner_idx ON workspaces(owner_issuer, owner_subject);
      CREATE INDEX documents_workspace_idx ON documents(workspace_id, id);
      CREATE INDEX document_revisions_created_idx ON document_revisions(document_id, created_at);
      CREATE INDEX audit_workspace_created_idx ON audit_log(workspace_id, created_at, id);
    `,
  },
  {
    version: 2,
    sql: `
      CREATE TABLE mutation_receipts (
        workspace_id TEXT NOT NULL,
        actor_issuer TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        result_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, actor_issuer, actor_subject, mutation_id),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT,
        FOREIGN KEY (actor_issuer, actor_subject) REFERENCES identities(issuer, subject)
      );
      CREATE INDEX mutation_receipts_created_idx ON mutation_receipts(created_at);
    `,
  },
  {
    version: 3,
    sql: `
      CREATE TABLE memberships (
        workspace_id TEXT NOT NULL,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'member')),
        active INTEGER NOT NULL CHECK (active IN (0, 1)),
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, issuer, subject),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT,
        FOREIGN KEY (issuer, subject) REFERENCES identities(issuer, subject)
      );
      INSERT INTO memberships (workspace_id, issuer, subject, role, active, created_at)
        SELECT id, owner_issuer, owner_subject, 'owner', 1, created_at FROM workspaces;
      CREATE INDEX memberships_identity_idx ON memberships(issuer, subject, active);
      CREATE TABLE invitations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        invited_by_issuer TEXT NOT NULL,
        invited_by_subject TEXT NOT NULL,
        target_email_hash TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'member')),
        expires_at TEXT NOT NULL,
        accepted_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT,
        FOREIGN KEY (invited_by_issuer, invited_by_subject) REFERENCES identities(issuer, subject)
      );
      CREATE INDEX invitations_workspace_idx ON invitations(workspace_id, created_at);
      CREATE UNIQUE INDEX documents_workspace_id_unique ON documents(workspace_id, id);
      CREATE TABLE document_grants (
        workspace_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        permission TEXT NOT NULL CHECK (permission IN ('read', 'edit')),
        PRIMARY KEY (document_id, issuer, subject),
        FOREIGN KEY (workspace_id, document_id) REFERENCES documents(workspace_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (issuer, subject) REFERENCES identities(issuer, subject)
      );
      CREATE TABLE rate_limit_windows (
        workspace_id TEXT NOT NULL,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        action TEXT NOT NULL,
        window_start TEXT NOT NULL,
        request_count INTEGER NOT NULL CHECK (request_count > 0),
        PRIMARY KEY (workspace_id, issuer, subject, action, window_start),
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT,
        FOREIGN KEY (issuer, subject) REFERENCES identities(issuer, subject)
      );
    `,
  },
  {
    version: 4,
    sql: `
      ALTER TABLE documents ADD COLUMN deleted_at TEXT;
      CREATE TABLE change_log (
        change_id INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL,
        document_id TEXT,
        revision INTEGER,
        kind TEXT NOT NULL CHECK (kind IN ('document', 'published', 'access', 'deleted')),
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT,
        FOREIGN KEY (workspace_id, document_id)
          REFERENCES documents(workspace_id, id) ON DELETE RESTRICT
      );
      CREATE INDEX change_log_page_idx ON change_log(workspace_id, change_id);
    `,
  },
  {
    version: 5,
    sql: `
      ALTER TABLE workspaces ADD COLUMN directory_listed INTEGER NOT NULL DEFAULT 0
        CHECK (directory_listed IN (0, 1));
      CREATE TABLE shares (
        id TEXT PRIMARY KEY,
        source_workspace_id TEXT NOT NULL,
        target_workspace_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        allow_fork INTEGER NOT NULL CHECK (allow_fork IN (0, 1)),
        status TEXT NOT NULL CHECK (status IN ('requested', 'offered', 'accepted', 'denied', 'revoked')),
        created_at TEXT NOT NULL,
        CHECK (source_workspace_id <> target_workspace_id),
        FOREIGN KEY (source_workspace_id, document_id)
          REFERENCES documents(workspace_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (target_workspace_id) REFERENCES workspaces(id) ON DELETE RESTRICT
      );
      CREATE UNIQUE INDEX shares_active_document_idx
        ON shares(source_workspace_id, target_workspace_id, document_id)
        WHERE status IN ('requested', 'offered', 'accepted');
    `,
  },
  {
    version: 6,
    sql: `
      CREATE TABLE document_presence (
        workspace_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (document_id, issuer, subject),
        FOREIGN KEY (workspace_id, document_id) REFERENCES documents(workspace_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (issuer, subject) REFERENCES identities(issuer, subject) ON DELETE RESTRICT
      );
    `,
  },
  {
    version: 7,
    sql: `
      ALTER TABLE identities ADD COLUMN display_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE identities ADD COLUMN verified_email TEXT;
      ALTER TABLE identities ADD COLUMN registered_at TEXT;
      ALTER TABLE identities ADD COLUMN last_seen_at TEXT;
      CREATE TABLE account_audit (
        id TEXT PRIMARY KEY,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        action TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (issuer, subject) REFERENCES identities(issuer, subject)
      );
    `,
  },
  {
    version: 8,
    sql: `
      CREATE TABLE administration_configuration_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL CHECK (source = 'deployment-configuration'),
        administrators_json TEXT NOT NULL,
        workspace_creation TEXT NOT NULL CHECK (workspace_creation IN ('authenticated', 'platform-admin')),
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 9,
    sql: `
      ALTER TABLE administration_configuration_audit ADD COLUMN operator TEXT NOT NULL DEFAULT 'not-recorded';
      ALTER TABLE administration_configuration_audit ADD COLUMN action TEXT NOT NULL DEFAULT 'not-recorded';
      ALTER TABLE administration_configuration_audit ADD COLUMN outcome TEXT NOT NULL DEFAULT 'not-recorded';
    `,
  },
] as const;

function userRecord(row: Record<string, SQLOutputValue>): UserRecord {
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== 'object') return false;
  return Object.values(value).every(isJsonValue);
}

function parseJson(value: SQLOutputValue): JsonValue {
  if (typeof value !== 'string') throw new Error('Stored JSON value is invalid.');
  const parsed: unknown = JSON.parse(value);
  if (!isJsonValue(parsed)) throw new Error('Stored JSON value is invalid.');
  return parsed;
}

function rowString(row: Record<string, SQLOutputValue>, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') throw new Error(`Stored ${column} is invalid.`);
  return value;
}

function rowNumber(row: Record<string, SQLOutputValue>, column: string): number {
  const value = row[column];
  if (typeof value !== 'number') throw new Error(`Stored ${column} is invalid.`);
  return value;
}

function workspaceRecord(row: Record<string, SQLOutputValue>): WorkspaceRecord {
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

function documentRecord(row: Record<string, SQLOutputValue>): DocumentRecord {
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

function membershipRecord(row: Record<string, SQLOutputValue>): WorkspaceMembership {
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

function invitationRecord(row: Record<string, SQLOutputValue>): InvitationRecord {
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

function actorHasMembership(
  db: DatabaseSync,
  workspaceId: string,
  actor: IdentityKey,
  roles: WorkspaceRole[],
): boolean {
  const row = db.prepare(`
    SELECT role FROM memberships
    WHERE workspace_id = ? AND issuer = ? AND subject = ? AND active = 1
  `).get(workspaceId, actor.issuer, actor.subject);
  return !!row && roles.includes(rowString(row, 'role') as WorkspaceRole);
}

function documentGrant(
  db: DatabaseSync,
  workspaceId: string,
  documentId: string,
  identity: IdentityKey,
  permission: 'read' | 'edit',
): boolean {
  const row = db.prepare(`
    SELECT 1 AS found FROM document_grants
    WHERE workspace_id = ? AND document_id = ? AND issuer = ? AND subject = ?
      AND (permission = ? OR (? = 'read' AND permission = 'edit'))
  `).get(workspaceId, documentId, identity.issuer, identity.subject, permission, permission);
  return !!row;
}

function insertIdentity(db: DatabaseSync, identity: IdentityKey, createdAt: string): void {
  db.prepare('INSERT INTO identities (issuer, subject, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .run(identity.issuer, identity.subject, createdAt);
}

function insertMembership(
  db: DatabaseSync,
  workspaceId: string,
  identity: IdentityKey,
  role: WorkspaceRole,
  createdAt: string,
): void {
  db.prepare(`
    INSERT INTO memberships (workspace_id, issuer, subject, role, active, created_at)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(workspaceId, identity.issuer, identity.subject, role, createdAt);
}

function digestMatches(stored: string, digest: string): boolean {
  const expected = Buffer.from(stored, 'hex');
  const actual = Buffer.from(digest, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function hashMatches(stored: string, value: string): boolean {
  return digestMatches(stored, sha256(value));
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return !!db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get('table', name);
}

function insertAudit(
  db: DatabaseSync,
  input: {
    workspaceId: string;
    actor: IdentityKey;
    action: string;
    entityId: string;
    createdAt: string;
    outcome?: string;
  },
): void {
  db.prepare(`
    INSERT INTO audit_log
      (id, workspace_id, actor_issuer, actor_subject, action, entity_id, outcome, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(randomUUID(), input.workspaceId, input.actor.issuer, input.actor.subject,
    input.action, input.entityId, input.outcome ?? 'success', input.createdAt);
}

function insertChange(
  db: DatabaseSync,
  change: Omit<WorkspaceChange, 'changeId'>,
): void {
  db.prepare(`
    INSERT INTO change_log (workspace_id, document_id, revision, kind, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(change.workspaceId, change.documentId, change.revision, change.kind, change.createdAt);
}

export function createSqliteStorage(db: DatabaseSync): WorkspaceStorage {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');

  let transactionDepth = 0;
  const transaction = <T>(run: () => T): T => {
    const savepoint = `nested_${transactionDepth}`;
    const nested = transactionDepth > 0;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    transactionDepth++;
    try {
      const result = run();
      db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally {
      transactionDepth--;
    }
  };

  const getWorkspace = (id: string): WorkspaceRecord | null => {
    const row = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
    return row ? workspaceRecord(row) : null;
  };

  const getDocument = (workspaceId: string, documentId: string): DocumentRecord | null => {
    const row = db.prepare('SELECT * FROM documents WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL')
      .get(workspaceId, documentId);
    return row ? documentRecord(row) : null;
  };
  const getMembership = (workspaceId: string, identity: IdentityKey): WorkspaceMembership | null => {
    const row = db.prepare(`
      SELECT workspace_id, issuer, subject, role, active FROM memberships
      WHERE workspace_id = ? AND issuer = ? AND subject = ?
    `).get(workspaceId, identity.issuer, identity.subject);
    return row ? membershipRecord(row) : null;
  };
  const getUser = (actor: IdentityKey): UserRecord | null => {
    const row = db.prepare('SELECT * FROM identities WHERE issuer = ? AND subject = ?').get(actor.issuer, actor.subject);
    return row ? userRecord(row) : null;
  };

  return {
    migrate(targetVersion = LATEST_SCHEMA_VERSION) {
      if (!Number.isInteger(targetVersion) || targetVersion < 0 || targetVersion > LATEST_SCHEMA_VERSION) {
        throw new Error(`Unsupported SQLite schema version: ${targetVersion}`);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL
        )
      `);
      transaction(() => {
        const applied = db.prepare('SELECT version FROM schema_migrations').all()
          .map((row) => rowNumber(row, 'version'));
        const currentVersion = applied.length ? Math.max(...applied) : 0;
        if (targetVersion < currentVersion) {
          throw new Error('SQLite schema cannot be downgraded.');
        }
        for (const migration of migrations) {
          if (migration.version > currentVersion && migration.version <= targetVersion) {
            db.exec(migration.sql);
            db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
              .run(migration.version, timestamp());
          }
        }
      });
    },
    schemaVersion() {
      const table = db.prepare(`
        SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'
      `).get();
      if (!table) return 0;
      const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get();
      return row?.version == null ? 0 : rowNumber(row, 'version');
    },
    getUser,
    recordAdministrationConfiguration(administrators, workspaceCreation, recordedAt, operator) {
      transaction(() => {
        const configuration = JSON.stringify(administrators);
        const previous = db.prepare('SELECT administrators_json, workspace_creation, operator FROM administration_configuration_audit ORDER BY id DESC LIMIT 1').get();
        if (!previous && !administrators.length && workspaceCreation === 'authenticated') return;
        if (previous?.administrators_json === configuration && previous.workspace_creation === workspaceCreation
          && previous.operator !== 'not-recorded') return;
        if (!operator?.trim()) {
          throw new Error('Administration configuration requires an audited operator command. Run pnpm dev:api --apply-administration-configuration from an authorized operating-system account.');
        }
        db.prepare(`INSERT INTO administration_configuration_audit
          (source, administrators_json, workspace_creation, created_at, operator, action, outcome)
          VALUES ('deployment-configuration', ?, ?, ?, ?, ?, 'success')`)
          .run(configuration, workspaceCreation, recordedAt, operator,
            previous ? 'administration.configure' : 'administration.bootstrap');
      });
    },
    registerUser(actor, seenAt, verifiedEmail, displayName) {
      return transaction(() => {
        insertIdentity(db, actor, seenAt);
        const user = getUser(actor)!;
        db.prepare(`UPDATE identities SET registered_at = COALESCE(registered_at, ?),
          last_seen_at = ?, verified_email = COALESCE(?, verified_email),
          display_name = CASE WHEN display_name = '' THEN COALESCE(?, display_name) ELSE display_name END
          WHERE issuer = ? AND subject = ?`)
          .run(seenAt, seenAt, verifiedEmail ?? null, displayName ?? null, actor.issuer, actor.subject);
        if (!user.registeredAt) {
          db.prepare('INSERT INTO account_audit (id, issuer, subject, action, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(randomUUID(), actor.issuer, actor.subject, 'account.register', seenAt);
        }
        if ((displayName && !user.displayName) || (verifiedEmail && verifiedEmail !== user.verifiedEmail)) {
          db.prepare('INSERT INTO account_audit (id, issuer, subject, action, created_at) VALUES (?, ?, ?, ?, ?)')
            .run(randomUUID(), actor.issuer, actor.subject, 'account.profile.sync', seenAt);
        }
        return getUser(actor)!;
      });
    },
    updateDisplayName(actor, displayName, updatedAt) {
      return transaction(() => {
        if (!getUser(actor)?.registeredAt) throw new AuthorizationError();
        db.prepare('UPDATE identities SET display_name = ? WHERE issuer = ? AND subject = ?')
          .run(displayName, actor.issuer, actor.subject);
        db.prepare('INSERT INTO account_audit (id, issuer, subject, action, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(randomUUID(), actor.issuer, actor.subject, 'account.profile.update', updatedAt);
        return getUser(actor)!;
      });
    },
    listAdministrativeWorkspaces(scope, query) {
      return transaction(() => {
        const condition = `${administrativeWorkspaceCondition}
          AND (instr(lower(w.name), lower(?)) > 0 OR instr(lower(w.description), lower(?)) > 0)
          AND (? IS NULL OR EXISTS (SELECT 1 FROM memberships target WHERE target.workspace_id = w.id
            AND target.issuer = ? AND target.subject = ? AND target.active = 1))
          AND (? IS NULL OR w.id = ?)`;
        const parameters = [scope.platformAdministrator ? 1 : 0, scope.actor.issuer, scope.actor.subject,
          query.search, query.search, query.member?.issuer ?? null, query.member?.issuer ?? null, query.member?.subject ?? null,
          query.workspaceId ?? null, query.workspaceId ?? null];
        const total = rowNumber(db.prepare(`SELECT COUNT(*) AS count FROM workspaces w WHERE ${condition}`).get(...parameters)!, 'count');
        const items = db.prepare(`SELECT w.id, w.name, w.description, w.owner_issuer, w.owner_subject, w.created_at,
          (SELECT COUNT(*) FROM memberships m WHERE m.workspace_id = w.id AND m.active = 1) AS member_count
          FROM workspaces w WHERE ${condition} ORDER BY w.name, w.id LIMIT ? OFFSET ?`)
          .all(...parameters, query.limit, query.offset).map((row): AdministrativeWorkspace => ({
            id: rowString(row, 'id'), name: rowString(row, 'name'), description: rowString(row, 'description'),
            owner: { issuer: rowString(row, 'owner_issuer'), subject: rowString(row, 'owner_subject') },
            createdAt: rowString(row, 'created_at'), memberCount: rowNumber(row, 'member_count'),
          }));
        return { items, total };
      });
    },
    listAdministrativeUsers(scope, query) {
      return transaction(() => {
        const permissionParameters = [scope.platformAdministrator ? 1 : 0, scope.actor.issuer, scope.actor.subject];
        const condition = `(? = 1 OR EXISTS (SELECT 1 FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
          WHERE m.issuer = i.issuer AND m.subject = i.subject AND ${administrativeWorkspaceCondition}))
          AND (instr(lower(i.display_name), lower(?)) > 0 OR instr(lower(i.subject), lower(?)) > 0
            OR instr(lower(COALESCE(i.verified_email, '')), lower(?)) > 0)`;
        const parameters = [scope.platformAdministrator ? 1 : 0, ...permissionParameters, query.search, query.search, query.search];
        const total = rowNumber(db.prepare(`SELECT COUNT(*) AS count FROM identities i WHERE ${condition}`).get(...parameters)!, 'count');
        const items = db.prepare(`SELECT i.*,
          (SELECT COUNT(*) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
            WHERE m.issuer = i.issuer AND m.subject = i.subject AND m.active = 1 AND ${administrativeWorkspaceCondition}) AS workspace_count
          FROM identities i WHERE ${condition} ORDER BY i.display_name, i.issuer, i.subject LIMIT ? OFFSET ?`)
          .all(...permissionParameters, ...parameters, query.limit, query.offset).map((row): AdministrativeUser => ({
            ...userRecord(row), workspaceCount: rowNumber(row, 'workspace_count'),
          }));
        return { items, total };
      });
    },
    listAdministrativeMembers(workspaceId, scope, query) {
      return transaction(() => {
        if (!db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId) || (!scope.platformAdministrator
          && !actorHasMembership(db, workspaceId, scope.actor, ['owner', 'admin']))) throw new AuthorizationError();
        const condition = `m.workspace_id = ? AND (instr(lower(i.display_name), lower(?)) > 0
          OR instr(lower(i.subject), lower(?)) > 0 OR instr(lower(COALESCE(i.verified_email, '')), lower(?)) > 0)`;
        const parameters = [workspaceId, query.search, query.search, query.search];
        const total = rowNumber(db.prepare(`SELECT COUNT(*) AS count FROM memberships m JOIN identities i
          ON i.issuer = m.issuer AND i.subject = m.subject WHERE ${condition}`).get(...parameters)!, 'count');
        const items = db.prepare(`SELECT i.*, m.role, m.active, m.created_at AS membership_recorded_at
          FROM memberships m JOIN identities i ON i.issuer = m.issuer AND i.subject = m.subject
          WHERE ${condition} ORDER BY m.active DESC, i.display_name, i.issuer, i.subject LIMIT ? OFFSET ?`)
          .all(...parameters, query.limit, query.offset).map((row): AdministrativeMember => ({
            ...userRecord(row), role: membershipRecord({ ...row, workspace_id: workspaceId }).role,
            active: rowNumber(row, 'active') === 1, membershipRecordedAt: rowString(row, 'membership_recorded_at'),
          }));
        return { items, total };
      });
    },
    createWorkspace(input: CreateWorkspace) {
      const createdAt = timestamp(input.createdAt);
      const content = input.content ?? {};
      transaction(() => {
        insertIdentity(db, input.owner, createdAt);
        if (input.actor) insertIdentity(db, input.actor, createdAt);
        db.prepare(`
          INSERT INTO workspaces
            (id, name, description, owner_issuer, owner_subject, version, content_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
        `).run(input.id, input.name, input.description ?? '', input.owner.issuer, input.owner.subject,
          JSON.stringify(content), createdAt, createdAt);
        if (hasTable(db, 'memberships')) {
          insertMembership(db, input.id, input.owner, 'owner', createdAt);
        }
        insertAudit(db, {
          workspaceId: input.id,
          actor: input.actor ?? input.owner,
          action: 'workspace.create',
          entityId: input.id,
          createdAt,
        });
      });
      const workspace = getWorkspace(input.id);
      if (!workspace) throw new Error('Workspace creation did not persist.');
      return workspace;
    },
    getWorkspace,
    getMembership,
    listWorkspaces(actor) {
      return db.prepare(`
        SELECT w.id, w.name, w.description, m.role FROM workspaces w
        JOIN memberships m ON m.workspace_id = w.id
        WHERE m.issuer = ? AND m.subject = ? AND m.active = 1 ORDER BY w.name, w.id
      `).all(actor.issuer, actor.subject).map((row): ManagedWorkspace => {
        const role = rowString(row, 'role');
        if (role !== 'owner' && role !== 'admin' && role !== 'editor' && role !== 'member') {
          throw new Error('Stored workspace role is invalid.');
        }
        return { id: rowString(row, 'id'), name: rowString(row, 'name'),
          description: rowString(row, 'description'), role };
      });
    },
    listWorkspaceDocuments(workspaceId, actor) {
      return transaction(() => {
        if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        return db.prepare('SELECT id, created_by_issuer, created_by_subject FROM documents WHERE workspace_id = ? AND deleted_at IS NULL ORDER BY id')
          .all(workspaceId).flatMap((row) => {
            const document = this.getReadableDocument(workspaceId, rowString(row, 'id'), actor, 'draft');
            const creator = rowString(row, 'created_by_issuer') === actor.issuer
              && rowString(row, 'created_by_subject') === actor.subject;
            const permission: 'read' | 'edit' = creator || documentGrant(db, workspaceId, rowString(row, 'id'), actor, 'edit')
              ? 'edit' : 'read';
            return document ? [{ ...document, permission }] : [];
          });
      });
    },
    importDocuments(workspaceId, actor, documents) {
      return transaction(() => {
        if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor'])) {
          throw new AuthorizationError();
        }
        return documents.map((content) => this.saveDocument({
          workspaceId, actor, documentId: randomUUID(), mutationId: randomUUID(),
          expectedRevision: null, content,
        }));
      });
    },
    setDirectoryListed(workspaceId, actor, listed) {
      const createdAt = timestamp();
      transaction(() => {
        if (!actorHasMembership(db, workspaceId, actor, ['owner'])) throw new AuthorizationError();
        db.prepare('UPDATE workspaces SET directory_listed = ? WHERE id = ?').run(listed ? 1 : 0, workspaceId);
        insertAudit(db, {
          workspaceId, actor, action: listed ? 'directory.enable' : 'directory.disable',
          entityId: workspaceId, createdAt,
        });
      });
    },
    listDirectory(workspaceId, actor) {
      if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) {
        throw new AuthorizationError();
      }
      return db.prepare(`
        SELECT id, name, description FROM workspaces
        WHERE directory_listed = 1 AND id <> ? ORDER BY id
      `).all(workspaceId).map((row) => ({
        id: rowString(row, 'id'),
        name: rowString(row, 'name'),
        description: rowString(row, 'description'),
      }));
    },
    offerShare(input: CreateShare) {
      const createdAt = timestamp();
      transaction(() => {
        if (!actorHasMembership(db, input.sourceWorkspaceId, input.actor, ['owner'])) {
          throw new AuthorizationError();
        }
        const document = db.prepare(`
          SELECT 1 FROM documents WHERE workspace_id = ? AND id = ?
            AND published_revision IS NOT NULL AND deleted_at IS NULL
        `).get(input.sourceWorkspaceId, input.documentId);
        const target = db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(input.targetWorkspaceId);
        if (!document || !target || input.targetWorkspaceId === input.sourceWorkspaceId) {
          throw new AuthorizationError();
        }
        const existing = db.prepare(`
          SELECT 1 FROM shares WHERE source_workspace_id = ? AND target_workspace_id = ?
            AND document_id = ? AND status IN ('requested', 'offered', 'accepted')
        `).get(input.sourceWorkspaceId, input.targetWorkspaceId, input.documentId);
        if (existing) throw new RevisionConflictError();
        db.prepare(`
          INSERT INTO shares
            (id, source_workspace_id, target_workspace_id, document_id, allow_fork, status, created_at)
          VALUES (?, ?, ?, ?, ?, 'offered', ?)
        `).run(input.id, input.sourceWorkspaceId, input.targetWorkspaceId,
          input.documentId, input.allowFork ? 1 : 0, createdAt);
        insertAudit(db, { workspaceId: input.sourceWorkspaceId, actor: input.actor,
          action: 'share.offer', entityId: input.id, createdAt });
      });
    },
    requestShare(input) {
      const createdAt = timestamp();
      transaction(() => {
        if (!actorHasMembership(db, input.targetWorkspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        const document = db.prepare(`
          SELECT 1 FROM documents d JOIN workspaces w ON w.id = d.workspace_id
          WHERE d.workspace_id = ? AND d.id = ? AND w.directory_listed = 1
            AND d.published_revision IS NOT NULL AND d.deleted_at IS NULL
        `).get(input.sourceWorkspaceId, input.documentId);
        if (!document || input.sourceWorkspaceId === input.targetWorkspaceId) throw new AuthorizationError();
        const existing = db.prepare(`
          SELECT 1 FROM shares WHERE source_workspace_id = ? AND target_workspace_id = ?
            AND document_id = ? AND status IN ('requested', 'offered', 'accepted')
        `).get(input.sourceWorkspaceId, input.targetWorkspaceId, input.documentId);
        if (existing) throw new RevisionConflictError();
        db.prepare(`
          INSERT INTO shares
            (id, source_workspace_id, target_workspace_id, document_id, allow_fork, status, created_at)
          VALUES (?, ?, ?, ?, 0, 'requested', ?)
        `).run(input.id, input.sourceWorkspaceId, input.targetWorkspaceId, input.documentId, createdAt);
        insertAudit(db, { workspaceId: input.targetWorkspaceId, actor: input.actor,
          action: 'share.request', entityId: input.id, createdAt });
      });
    },
    approveShare(workspaceId, shareId, actor, allowFork) {
      const createdAt = timestamp();
      transaction(() => {
        if (!actorHasMembership(db, workspaceId, actor, ['owner'])) throw new AuthorizationError();
        const result = db.prepare(`
          UPDATE shares SET status = 'offered', allow_fork = ?
          WHERE id = ? AND source_workspace_id = ? AND status = 'requested'
            AND EXISTS (SELECT 1 FROM documents d WHERE d.id = shares.document_id
              AND d.workspace_id = shares.source_workspace_id
              AND d.published_revision IS NOT NULL AND d.deleted_at IS NULL)
        `).run(allowFork ? 1 : 0, shareId, workspaceId);
        if (result.changes !== 1) throw new AuthorizationError();
        insertAudit(db, { workspaceId, actor, action: 'share.approve', entityId: shareId, createdAt });
      });
    },
    acceptShare(workspaceId, shareId, actor) {
      const createdAt = timestamp();
      transaction(() => {
        if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])) throw new AuthorizationError();
        const result = db.prepare(`
          UPDATE shares SET status = 'accepted' WHERE id = ? AND target_workspace_id = ?
            AND status = 'offered' AND EXISTS (
              SELECT 1 FROM documents WHERE documents.id = shares.document_id
                AND documents.workspace_id = shares.source_workspace_id
                AND documents.published_revision IS NOT NULL AND documents.deleted_at IS NULL
            )
        `).run(shareId, workspaceId);
        if (result.changes !== 1) throw new AuthorizationError();
        insertAudit(db, { workspaceId, actor, action: 'share.accept', entityId: shareId, createdAt });
        insertChange(db, { workspaceId, documentId: null, revision: null, kind: 'access', createdAt });
      });
    },
    denyShare(workspaceId, shareId, actor) {
      const createdAt = timestamp();
      transaction(() => {
        const share = db.prepare(`
          SELECT source_workspace_id, target_workspace_id, status FROM shares WHERE id = ?
        `).get(shareId);
        if (!share || !(
          workspaceId === rowString(share, 'source_workspace_id')
            && rowString(share, 'status') === 'requested'
            && actorHasMembership(db, workspaceId, actor, ['owner'])
          || workspaceId === rowString(share, 'target_workspace_id')
            && rowString(share, 'status') === 'offered'
            && actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])
        )) throw new AuthorizationError();
        db.prepare("UPDATE shares SET status = 'denied' WHERE id = ?").run(shareId);
        insertAudit(db, { workspaceId, actor, action: 'share.deny', entityId: shareId, createdAt });
      });
    },
    revokeShare(workspaceId, shareId, actor) {
      const createdAt = timestamp();
      transaction(() => {
        const share = db.prepare(`
          SELECT source_workspace_id, target_workspace_id FROM shares
          WHERE id = ? AND status IN ('offered', 'accepted')
        `).get(shareId);
        if (!share || !(
          workspaceId === rowString(share, 'source_workspace_id')
            && actorHasMembership(db, workspaceId, actor, ['owner'])
          || workspaceId === rowString(share, 'target_workspace_id')
            && actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])
        )) throw new AuthorizationError();
        db.prepare("UPDATE shares SET status = 'revoked' WHERE id = ?").run(shareId);
        insertAudit(db, { workspaceId, actor, action: 'share.revoke', entityId: shareId, createdAt });
        insertChange(db, { workspaceId: rowString(share, 'target_workspace_id'),
          documentId: null, revision: null, kind: 'access', createdAt });
      });
    },
    listShares(workspaceId, actor) {
      if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin'])) throw new AuthorizationError();
      return db.prepare(`
        SELECT id, source_workspace_id, target_workspace_id, document_id, status, allow_fork
        FROM shares WHERE source_workspace_id = ? OR target_workspace_id = ? ORDER BY created_at, id
      `).all(workspaceId, workspaceId).map((row): ShareSummary => {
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
    listReceivedDocuments(workspaceId, actor) {
      if (!actorHasMembership(db, workspaceId, actor, ['owner', 'editor', 'member'])) {
        throw new AuthorizationError();
      }
      return db.prepare(`
        SELECT DISTINCT d.id, d.workspace_id, r.revision, r.content_json,
          d.created_at, r.created_at AS updated_at
        FROM shares s
        JOIN documents d ON d.id = s.document_id AND d.workspace_id = s.source_workspace_id
        JOIN document_revisions r ON r.document_id = d.id AND r.revision = d.published_revision
        WHERE s.target_workspace_id = ? AND s.status = 'accepted' AND d.deleted_at IS NULL
        ORDER BY d.id
      `).all(workspaceId).map(documentRecord);
    },
    forkReceivedDocument(workspaceId, shareId, actor, documentId) {
      const createdAt = timestamp();
      return transaction(() => {
        if (!actorHasMembership(db, workspaceId, actor, ['owner', 'editor'])) throw new AuthorizationError();
        const source = db.prepare(`
          SELECT r.content_json FROM shares s
          JOIN documents d ON d.id = s.document_id AND d.workspace_id = s.source_workspace_id
          JOIN document_revisions r ON r.document_id = d.id AND r.revision = d.published_revision
          WHERE s.id = ? AND s.target_workspace_id = ? AND s.status = 'accepted'
            AND s.allow_fork = 1 AND d.deleted_at IS NULL
        `).get(shareId, workspaceId);
        if (!source) throw new AuthorizationError();
        const contentJson = rowString(source, 'content_json');
        const result = db.prepare(`
          INSERT INTO documents
            (id, workspace_id, revision, content_json, created_by_issuer, created_by_subject, created_at, updated_at)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO NOTHING
        `).run(documentId, workspaceId, contentJson, actor.issuer, actor.subject, createdAt, createdAt);
        if (result.changes !== 1) throw new RevisionConflictError();
        db.prepare(`
          INSERT INTO document_revisions
            (document_id, revision, content_json, created_by_issuer, created_by_subject, created_at)
          VALUES (?, 1, ?, ?, ?, ?)
        `).run(documentId, contentJson, actor.issuer, actor.subject, createdAt);
        insertAudit(db, { workspaceId, actor, action: 'share.fork', entityId: documentId, createdAt });
        insertChange(db, { workspaceId, documentId, revision: 1, kind: 'document', createdAt });
        const copy = getDocument(workspaceId, documentId);
        if (!copy) throw new Error('Fork did not persist.');
        return copy;
      });
    },
    updatePresence(workspaceId, documentId, actor, now) {
      transaction(() => {
        const document = db.prepare(`
          SELECT created_by_issuer, created_by_subject FROM documents
          WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL
        `).get(workspaceId, documentId);
        const creator = document && rowString(document, 'created_by_issuer') === actor.issuer
          && rowString(document, 'created_by_subject') === actor.subject;
        if (!document || !actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])
          || (!creator && !documentGrant(db, workspaceId, documentId, actor, 'edit'))) {
          throw new AuthorizationError();
        }
        db.prepare('DELETE FROM document_presence WHERE document_id = ? AND expires_at <= ?').run(documentId, now);
        db.prepare(`
          INSERT INTO document_presence (workspace_id, document_id, issuer, subject, expires_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(document_id, issuer, subject) DO UPDATE SET expires_at = excluded.expires_at
        `).run(workspaceId, documentId, actor.issuer, actor.subject,
          new Date(Date.parse(now) + 60_000).toISOString());
      });
    },
    listPresence(workspaceId, documentId, actor, now) {
      return transaction(() => {
        if (!this.getReadableDocument(workspaceId, documentId, actor, 'draft')) throw new AuthorizationError();
        return db.prepare(`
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
        `).all(workspaceId, documentId, now).map((row) => ({
          issuer: rowString(row, 'issuer'),
          subject: rowString(row, 'subject'),
          expiresAt: rowString(row, 'expires_at'),
        }));
      });
    },
    setMembership(input: SetWorkspaceMembership) {
      const createdAt = timestamp();
      let updated: WorkspaceMembership | null = null;
      transaction(() => {
        if (!input.platformAdministrator && !actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        const current = getMembership(input.workspaceId, input.member);
        if (current?.role === 'owner') throw new AuthorizationError();
        if (input.role === 'owner') throw new AuthorizationError();
        if (current?.active && current.role === 'admin' && input.role !== 'admin') {
          const activeAdmins = db.prepare(`
            SELECT COUNT(*) AS count FROM memberships
            WHERE workspace_id = ? AND active = 1 AND role = 'admin'
          `).get(input.workspaceId);
          if (rowNumber(activeAdmins!, 'count') <= 1) throw new AuthorizationError();
        }

        insertIdentity(db, input.actor, createdAt);
        insertIdentity(db, input.member, createdAt);
        if (current) {
          db.prepare(`
            UPDATE memberships SET role = COALESCE(?, role), active = ?
            WHERE workspace_id = ? AND issuer = ? AND subject = ?
          `).run(input.role, input.role === null ? 0 : 1,
            input.workspaceId, input.member.issuer, input.member.subject);
        } else if (input.role !== null) {
          insertMembership(db, input.workspaceId, input.member, input.role, createdAt);
        } else {
          throw new AuthorizationError();
        }
        insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: input.role === null ? 'membership.remove' : 'membership.set',
          entityId: `${input.member.issuer}|${input.member.subject}`,
          createdAt,
        });
        insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: null,
          revision: null,
          kind: 'access',
          createdAt,
        });
        updated = getMembership(input.workspaceId, input.member);
      });
      return updated;
    },
    createInvitation(input: CreateInvitation) {
      const createdAt = timestamp(input.createdAt);
      const expiresAt = input.expiresAt ?? new Date(Date.parse(createdAt) + 7 * 24 * 60 * 60 * 1000).toISOString();
      if (!input.token || input.token.length < 32) throw new Error('Invitation token must be high entropy.');
      if (!Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) <= Date.parse(createdAt)) {
        throw new Error('Invitation expiry must be after creation.');
      }
      let record: InvitationRecord | undefined;
      transaction(() => {
        if (!actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        insertIdentity(db, input.actor, createdAt);
        db.prepare(`
          INSERT INTO invitations
            (id, workspace_id, invited_by_issuer, invited_by_subject, target_email_hash,
              token_hash, role, expires_at, accepted_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `).run(input.id, input.workspaceId, input.actor.issuer, input.actor.subject,
          normalizedEmailHash(input.email), sha256(input.token), input.role, expiresAt, createdAt);
        insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: 'invitation.create',
          entityId: input.id,
          createdAt,
        });
        record = invitationRecord(db.prepare('SELECT * FROM invitations WHERE id = ?').get(input.id)!);
      });
      if (!record) throw new Error('Invitation creation did not persist.');
      return record;
    },
    getInvitation(id: string) {
      const row = db.prepare('SELECT * FROM invitations WHERE id = ?').get(id);
      return row ? invitationRecord(row) : null;
    },
    consumeRateLimit(input: RateLimitRequest) {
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
      transaction(() => {
        insertIdentity(db, input.actor, attemptedAt);
        db.prepare(`
          INSERT INTO rate_limit_windows
            (workspace_id, issuer, subject, action, window_start, request_count)
          VALUES (?, ?, ?, ?, ?, 1)
          ON CONFLICT(workspace_id, issuer, subject, action, window_start)
          DO UPDATE SET request_count = request_count + 1
        `).run(input.workspaceId, input.actor.issuer, input.actor.subject, input.action, windowStart);
        const row = db.prepare(`
          SELECT request_count FROM rate_limit_windows
          WHERE workspace_id = ? AND issuer = ? AND subject = ? AND action = ? AND window_start = ?
        `).get(input.workspaceId, input.actor.issuer, input.actor.subject, input.action, windowStart);
        requestCount = rowNumber(row!, 'request_count');
        insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: `request.${input.action}`,
          entityId: input.action,
          outcome: requestCount <= input.limit ? 'allowed' : 'rate_limited',
          createdAt: attemptedAt,
        });
        db.prepare('DELETE FROM rate_limit_windows WHERE window_start < ?')
          .run(new Date(attemptedAtMs - 24 * 60 * 60 * 1000).toISOString());
      });
      return {
        allowed: requestCount <= input.limit,
        remaining: Math.max(input.limit - requestCount, 0),
        resetsAt,
      };
    },
    acceptInvitation(input: AcceptInvitation) {
      const acceptedAt = timestamp(input.acceptedAt);
      let accepted: WorkspaceMembership | null = null;
      transaction(() => {
        const row = db.prepare('SELECT * FROM invitations WHERE id = ?').get(input.invitationId);
        if (!row || row.accepted_at !== null || Date.parse(rowString(row, 'expires_at')) <= Date.parse(acceptedAt)
          || !hashMatches(rowString(row, 'token_hash'), input.token)
          || !digestMatches(rowString(row, 'target_email_hash'), normalizedEmailHash(input.verifiedEmail))) {
          throw new InvitationRejectedError();
        }
        const workspaceId = rowString(row, 'workspace_id');
        const existingMembership = getMembership(workspaceId, input.actor);
        if (existingMembership?.active) throw new InvitationRejectedError();
        insertIdentity(db, input.actor, acceptedAt);
        const result = db.prepare(`
          UPDATE invitations SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL
            AND expires_at > ?
        `).run(acceptedAt, input.invitationId, acceptedAt);
        if (result.changes !== 1) throw new InvitationRejectedError();
        if (existingMembership) {
          db.prepare(`
            UPDATE memberships SET role = ?, active = 1, created_at = ?
            WHERE workspace_id = ? AND issuer = ? AND subject = ?
          `).run(rowString(row, 'role'), acceptedAt, workspaceId, input.actor.issuer, input.actor.subject);
        } else {
          insertMembership(db, workspaceId, input.actor, rowString(row, 'role') as WorkspaceRole, acceptedAt);
        }
        insertAudit(db, {
          workspaceId,
          actor: input.actor,
          action: 'invitation.accept',
          entityId: input.invitationId,
          createdAt: acceptedAt,
        });
        insertChange(db, {
          workspaceId,
          documentId: null,
          revision: null,
          kind: 'access',
          createdAt: acceptedAt,
        });
        accepted = getMembership(workspaceId, input.actor);
      });
      if (!accepted) throw new InvitationRejectedError();
      return accepted;
    },
    saveWorkspaceContent(input: SaveWorkspaceContent) {
      const updatedAt = timestamp(input.updatedAt);
      transaction(() => {
        if (!actorHasMembership(db, input.id, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        insertAudit(db, {
          workspaceId: input.id,
          actor: input.actor,
          action: 'workspace.update',
          entityId: input.id,
          createdAt: updatedAt,
        });
        const result = db.prepare(`
          UPDATE workspaces
          SET content_json = ?, version = version + 1, updated_at = ?
          WHERE id = ? AND version = ?
        `).run(JSON.stringify(input.content), updatedAt, input.id, input.expectedVersion);
        if (result.changes !== 1) throw new RevisionConflictError();
      });
      const workspace = getWorkspace(input.id);
      if (!workspace) throw new Error('Workspace update did not persist.');
      return workspace;
    },
    saveDocument(input: SaveDocument) {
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
      transaction(() => {
        if (!actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const existing = db.prepare(`
          SELECT created_by_issuer, created_by_subject, deleted_at FROM documents
          WHERE workspace_id = ? AND id = ?
        `).get(input.workspaceId, input.documentId);
        if (existing && existing.deleted_at !== null) throw new RevisionConflictError();
        const isCreator = !!existing
          && rowString(existing, 'created_by_issuer') === input.actor.issuer
          && rowString(existing, 'created_by_subject') === input.actor.subject;
        if (existing ? !isCreator && !documentGrant(db, input.workspaceId, input.documentId, input.actor, 'edit')
          : input.expectedRevision !== null
            || !actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin', 'editor'])) {
          throw new AuthorizationError();
        }
        const receipt = db.prepare(`
          SELECT payload_hash, result_json FROM mutation_receipts
          WHERE workspace_id = ? AND actor_issuer = ? AND actor_subject = ? AND mutation_id = ?
        `).get(input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId);
        if (receipt) {
          if (rowString(receipt, 'payload_hash') !== payloadHash) throw new MutationReplayError();
          saved = parseDocumentRecord(JSON.parse(rowString(receipt, 'result_json')));
          return;
        }
        insertIdentity(db, input.actor, updatedAt);
        insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: 'document.save',
          entityId: input.documentId,
          createdAt: updatedAt,
        });
        if (input.expectedRevision === null) {
          const result = db.prepare(`
            INSERT INTO documents
              (id, workspace_id, revision, content_json, created_by_issuer, created_by_subject, created_at, updated_at)
            VALUES (?, ?, 1, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO NOTHING
          `).run(input.documentId, input.workspaceId, contentJson,
            input.actor.issuer, input.actor.subject, updatedAt, updatedAt);
          if (result.changes !== 1) throw new RevisionConflictError();
        } else {
          const result = db.prepare(`
            UPDATE documents SET revision = revision + 1, content_json = ?, updated_at = ?
            WHERE id = ? AND workspace_id = ? AND revision = ?
          `).run(contentJson, updatedAt, input.documentId,
            input.workspaceId, input.expectedRevision);
          if (result.changes !== 1) throw new RevisionConflictError();
        }
        db.prepare(`
          INSERT INTO document_revisions
            (document_id, revision, content_json, created_by_issuer, created_by_subject, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(input.documentId, nextRevision, contentJson,
          input.actor.issuer, input.actor.subject, updatedAt);
        const row = db.prepare('SELECT * FROM documents WHERE workspace_id = ? AND id = ?')
          .get(input.workspaceId, input.documentId);
        if (!row) throw new Error('Document save did not persist.');
        saved = documentRecord(row);
        db.prepare(`
          INSERT INTO mutation_receipts
            (workspace_id, actor_issuer, actor_subject, mutation_id, payload_hash, result_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId,
          payloadHash, stableJson({
            id: saved.id,
            workspaceId: saved.workspaceId,
            revision: saved.revision,
            content: saved.content,
            createdAt: saved.createdAt,
            updatedAt: saved.updatedAt,
          }), updatedAt);
        insertChange(db, {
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
    getReadableDocument(workspaceId, documentId, actor, visibility) {
      if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) return null;
      if (visibility === 'draft') {
        const row = db.prepare(`
          SELECT * FROM documents WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL
            AND (created_by_issuer = ? AND created_by_subject = ?
              OR EXISTS (
                SELECT 1 FROM document_grants
                WHERE document_grants.workspace_id = documents.workspace_id
                  AND document_grants.document_id = documents.id
                  AND document_grants.issuer = ? AND document_grants.subject = ?
              ))
        `).get(workspaceId, documentId, actor.issuer, actor.subject, actor.issuer, actor.subject);
        return row ? documentRecord(row) : null;
      }
      const membership = getMembership(workspaceId, actor);
      if (membership?.role === 'admin'
        && !documentGrant(db, workspaceId, documentId, actor, 'read')) return null;
      const row = db.prepare(`
        SELECT d.id, d.workspace_id, r.revision, r.content_json,
          d.created_at, d.updated_at
        FROM documents d JOIN document_revisions r
          ON r.document_id = d.id AND r.revision = d.published_revision
        WHERE d.workspace_id = ? AND d.id = ? AND d.published_revision IS NOT NULL
          AND d.deleted_at IS NULL
      `).get(workspaceId, documentId);
      return row ? documentRecord(row) : null;
    },
    getPublishedRevisionDocument(workspaceId, documentId, revision, actor) {
      if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) return null;
      const membership = getMembership(workspaceId, actor);
      if (membership?.role === 'admin'
        && !documentGrant(db, workspaceId, documentId, actor, 'read')) return null;
      const row = db.prepare(`
        SELECT d.id, d.workspace_id, r.revision, r.content_json,
          d.created_at, r.created_at AS updated_at
        FROM documents d JOIN document_revisions r ON r.document_id = d.id
        WHERE d.workspace_id = ? AND d.id = ? AND r.revision = ? AND d.deleted_at IS NULL
      `).get(workspaceId, documentId, revision);
      return row ? documentRecord(row) : null;
    },
    grantDocumentAccess(input: GrantDocumentAccess) {
      const createdAt = timestamp();
      transaction(() => {
        if (!actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])
          || !actorHasMembership(db, input.workspaceId, input.grantee, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const document = db.prepare('SELECT 1 FROM documents WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL')
          .get(input.workspaceId, input.documentId);
        if (!document) throw new Error('Document does not exist.');
        if (input.granted) {
          db.prepare(`
            INSERT INTO document_grants (workspace_id, document_id, issuer, subject, permission)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(document_id, issuer, subject) DO UPDATE SET permission = excluded.permission
          `).run(input.workspaceId, input.documentId, input.grantee.issuer, input.grantee.subject, input.permission);
        } else {
          db.prepare(`
            DELETE FROM document_grants WHERE workspace_id = ? AND document_id = ?
              AND issuer = ? AND subject = ?
          `).run(input.workspaceId, input.documentId, input.grantee.issuer, input.grantee.subject);
        }
        insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: input.granted ? 'document.grant' : 'document.grant.revoke',
          entityId: input.documentId,
          createdAt,
        });
        insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: null,
          revision: null,
          kind: 'access',
          createdAt,
        });
      });
    },
    publishDocument(input: PublishDocument) {
      const updatedAt = timestamp(input.updatedAt);
      transaction(() => {
        if (!actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin'])) {
          throw new AuthorizationError();
        }
        const result = db.prepare(`
          UPDATE documents SET published_revision = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
            AND deleted_at IS NULL
            AND (? IS NULL OR EXISTS (
              SELECT 1 FROM document_revisions
              WHERE document_revisions.document_id = documents.id
                AND document_revisions.revision = ?
            ))
        `).run(input.revision, updatedAt, input.workspaceId, input.documentId, input.revision, input.revision);
        if (result.changes !== 1) throw new Error('Document or revision does not exist.');
        insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: input.revision === null ? 'document.withdraw' : 'document.publish',
          entityId: input.documentId,
          createdAt: updatedAt,
        });
        insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: input.documentId,
          revision: input.revision,
          kind: input.revision === null ? 'access' : 'published',
          createdAt: updatedAt,
        });
      });
    },
    deleteDocument(input: DeleteDocument) {
      const deletedAt = timestamp(input.deletedAt);
      const payloadHash = sha256(stableJson({
        workspaceId: input.workspaceId,
        documentId: input.documentId,
        expectedRevision: input.expectedRevision,
        deleted: true,
      }));
      transaction(() => {
        if (!actorHasMembership(db, input.workspaceId, input.actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const document = db.prepare(`
          SELECT revision, created_by_issuer, created_by_subject, deleted_at
          FROM documents WHERE workspace_id = ? AND id = ?
        `).get(input.workspaceId, input.documentId);
        const isCreator = !!document
          && rowString(document, 'created_by_issuer') === input.actor.issuer
          && rowString(document, 'created_by_subject') === input.actor.subject;
        if (!document || !isCreator && !documentGrant(db, input.workspaceId, input.documentId, input.actor, 'edit')) {
          throw new AuthorizationError();
        }
        const receipt = db.prepare(`
          SELECT payload_hash FROM mutation_receipts
          WHERE workspace_id = ? AND actor_issuer = ? AND actor_subject = ? AND mutation_id = ?
        `).get(input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId);
        if (receipt) {
          if (rowString(receipt, 'payload_hash') !== payloadHash) throw new MutationReplayError();
          return;
        }
        if (document.deleted_at !== null || rowNumber(document, 'revision') !== input.expectedRevision) {
          throw new RevisionConflictError();
        }
        const nextRevision = input.expectedRevision + 1;
        const result = db.prepare(`
          UPDATE documents SET deleted_at = ?, revision = revision + 1, updated_at = ?
          WHERE workspace_id = ? AND id = ? AND revision = ? AND deleted_at IS NULL
        `).run(deletedAt, deletedAt, input.workspaceId, input.documentId, input.expectedRevision);
        if (result.changes !== 1) throw new RevisionConflictError();
        insertAudit(db, {
          workspaceId: input.workspaceId,
          actor: input.actor,
          action: 'document.delete',
          entityId: input.documentId,
          createdAt: deletedAt,
        });
        insertChange(db, {
          workspaceId: input.workspaceId,
          documentId: input.documentId,
          revision: nextRevision,
          kind: 'deleted',
          createdAt: deletedAt,
        });
        db.prepare(`
          INSERT INTO mutation_receipts
            (workspace_id, actor_issuer, actor_subject, mutation_id, payload_hash, result_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(input.workspaceId, input.actor.issuer, input.actor.subject, input.mutationId,
          payloadHash, '{"deleted":true}', deletedAt);
      });
    },
    changeWatermark(workspaceId: string) {
      const row = db.prepare('SELECT COALESCE(MAX(change_id), 0) AS watermark FROM change_log WHERE workspace_id = ?')
        .get(workspaceId);
      return rowNumber(row!, 'watermark');
    },
    getPublishedSnapshot(workspaceId: string, actor: IdentityKey): WorkspaceSnapshot {
      return transaction(() => {
        if (!actorHasMembership(db, workspaceId, actor, ['owner', 'admin', 'editor', 'member'])) {
          throw new AuthorizationError();
        }
        const ids = db.prepare(`
          SELECT id FROM documents
          WHERE workspace_id = ? AND published_revision IS NOT NULL AND deleted_at IS NULL
          ORDER BY id
        `).all(workspaceId);
        const documents = ids.flatMap((row) => {
          const documentId = rowString(row, 'id');
          const document = this.getReadableDocument(workspaceId, documentId, actor, 'published');
          return document ? [document] : [];
        });
        return { watermark: this.changeWatermark(workspaceId), documents };
      });
    },
    hasVisibilityChangesAfter(workspaceId: string, after: number, through: number) {
      const row = db.prepare(`
        SELECT 1 AS found FROM change_log
        WHERE workspace_id = ? AND change_id > ? AND change_id <= ? AND kind IN ('access', 'deleted')
        LIMIT 1
      `).get(workspaceId, after, through);
      return !!row;
    },
    listChanges(workspaceId: string, after: number, through: number, limit: number) {
      if (!Number.isInteger(after) || after < 0 || !Number.isInteger(through) || through < after
        || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('Change-page bounds are invalid.');
      }
      return db.prepare(`
        SELECT change_id, workspace_id, document_id, revision, kind, created_at
        FROM change_log
        WHERE workspace_id = ? AND change_id > ? AND change_id <= ?
        ORDER BY change_id LIMIT ?
      `).all(workspaceId, after, through, limit).map((row): WorkspaceChange => {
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
    listAudit(workspaceId: string) {
      return db.prepare(`
        SELECT id, workspace_id, actor_issuer, actor_subject, action, entity_id, outcome, created_at
        FROM audit_log WHERE workspace_id = ? ORDER BY created_at, id
      `).all(workspaceId).map((row): AuditEntry => ({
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
    getPublishedRevision(documentId: string) {
      const row = db.prepare('SELECT published_revision FROM documents WHERE id = ? AND deleted_at IS NULL')
        .get(documentId);
      if (!row) return null;
      return row.published_revision === null ? null : rowNumber(row, 'published_revision');
    },
    close() {
      db.close();
    },
  };
}
