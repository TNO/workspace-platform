export const migrations = [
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
  {
    version: 10,
    sql: `
      CREATE TABLE workspace_privacy (
        workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE RESTRICT,
        version INTEGER NOT NULL CHECK (version > 0),
        retention_days INTEGER CHECK (retention_days BETWEEN 1 AND 36500),
        purge_after_days INTEGER CHECK (purge_after_days BETWEEN 1 AND 36500),
        legal_hold INTEGER NOT NULL CHECK (legal_hold IN (0, 1)),
        updated_at TEXT NOT NULL,
        updated_by_issuer TEXT NOT NULL,
        updated_by_subject TEXT NOT NULL,
        CHECK ((retention_days IS NULL) = (purge_after_days IS NULL)),
        FOREIGN KEY (updated_by_issuer, updated_by_subject) REFERENCES identities(issuer, subject)
      );
      CREATE TABLE migration_jobs (
        id TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        state_json TEXT,
        workspace_ids_json TEXT NOT NULL,
        added_identities_json TEXT NOT NULL,
        applied_checksum TEXT,
        status TEXT NOT NULL CHECK (status IN ('staged', 'committed', 'rolled-back')),
        operator TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE migration_audit (
        id TEXT PRIMARY KEY,
        migration_id TEXT NOT NULL,
        operator TEXT NOT NULL,
        action TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 11,
    sql: `
      CREATE TABLE document_comments (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        actor_issuer TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        text TEXT NOT NULL,
        item_reference TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id, document_id) REFERENCES documents(workspace_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (document_id, revision) REFERENCES document_revisions(document_id, revision) ON DELETE RESTRICT,
        FOREIGN KEY (actor_issuer, actor_subject) REFERENCES identities(issuer, subject)
      );
      CREATE INDEX document_comments_revision_idx ON document_comments(document_id, revision, created_at, id);
    `,
  },
  {
    version: 12,
    sql: `
      CREATE TABLE document_editing_holds (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id, document_id) REFERENCES documents(workspace_id, id) ON DELETE RESTRICT,
        FOREIGN KEY (issuer, subject) REFERENCES identities(issuer, subject)
      );
      CREATE INDEX document_editing_holds_document_idx ON document_editing_holds(workspace_id, document_id);
    `,
  },
  {
    version: 13,
    sql: `
      CREATE TABLE instance_catalogue_versions (
        catalogue_version TEXT PRIMARY KEY CHECK (length(catalogue_version) BETWEEN 1 AND 200),
        content_json TEXT NOT NULL,
        created_by_issuer TEXT NOT NULL,
        created_by_subject TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (created_by_issuer, created_by_subject) REFERENCES identities(issuer, subject)
      );
      CREATE TABLE instance_catalogue_state (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        current_version TEXT,
        FOREIGN KEY (current_version) REFERENCES instance_catalogue_versions(catalogue_version)
      );
      INSERT INTO instance_catalogue_state (singleton_id, current_version) VALUES (1, NULL);
      CREATE TABLE instance_catalogue_audit (
        id TEXT PRIMARY KEY,
        catalogue_version TEXT NOT NULL,
        actor_issuer TEXT NOT NULL,
        actor_subject TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action = 'catalogue.publish'),
        created_at TEXT NOT NULL,
        FOREIGN KEY (catalogue_version) REFERENCES instance_catalogue_versions(catalogue_version),
        FOREIGN KEY (actor_issuer, actor_subject) REFERENCES identities(issuer, subject)
      );
    `,
  },
] as const;

export const LATEST_SCHEMA_VERSION = migrations.at(-1)?.version ?? 0;
