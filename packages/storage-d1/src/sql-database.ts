import {
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  RevisionConflictError,
} from '@workspace-platform/storage-contract';

export type SqlRow = Record<string, string | number | null>;

export interface SqlDatabase {
  prepare(sql: string): D1SqlStatement;
  get<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row | undefined>;
  all<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row[]>;
  run(sql: string, ...parameters: unknown[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
  jsonText(column: string, key: string): string;
  tableExists(name: string): Promise<boolean>;
  transaction<T>(operation: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

interface D1SqlStatement {
  get<Row extends SqlRow = SqlRow>(...parameters: unknown[]): Promise<Row | undefined>;
  all<Row extends SqlRow = SqlRow>(...parameters: unknown[]): Promise<Row[]>;
  run(...parameters: unknown[]): Promise<{ changes: number }>;
}

export interface D1Result<Row = SqlRow> {
  success: boolean;
  results?: Row[];
  meta: { changes?: number };
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  all<Row = SqlRow>(): Promise<D1Result<Row>>;
  run(): Promise<D1Result>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<Row = SqlRow>(statements: D1PreparedStatement[]): Promise<D1Result<Row>[]>;
}

interface ReadSnapshot {
  sql: string;
  parameters: unknown[];
  rows: SqlRow[];
  firstOnly: boolean;
}

interface QueuedStatement {
  sql: string;
  parameters: unknown[];
}

class RetryableD1TransactionError extends Error {}

export interface D1BatchStatement {
  sql: string;
  parameters?: unknown[];
}

export class D1AtomicPreconditionError extends Error {
  constructor(options?: ErrorOptions) {
    super('A D1 atomic batch precondition failed.', options);
    this.name = 'D1AtomicPreconditionError';
  }
}

const BATCH_GUARD_TABLE = '__workspace_d1_batch_guard';
const MAX_D1_BATCH_SIZE = 100;
const MAX_RETRIES = 3;

function withoutTrailingSemicolon(sql: string): string {
  return sql.trim().replace(/;\s*$/u, '');
}

function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let quote: "'" | '"' | '`' | ']' | undefined;
  for (let index = 0; index < sql.length; index++) {
    const character = sql[index];
    if (quote) {
      if (character === quote || (quote === ']' && character === ']')) {
        if (sql[index + 1] === quote && quote !== ']') {
          index++;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === '[') {
      quote = ']';
    } else if (character === ';') {
      const statement = sql.slice(start, index).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

function rowKey(row: SqlRow): string {
  return JSON.stringify(Object.entries(row).sort(([left], [right]) => left.localeCompare(right)));
}

function countRows(rows: SqlRow[]): Map<string, { row: SqlRow; count: number }> {
  const counts = new Map<string, { row: SqlRow; count: number }>();
  for (const row of rows) {
    const key = rowKey(row);
    const existing = counts.get(key);
    if (existing) existing.count++;
    else counts.set(key, { row, count: 1 });
  }
  return counts;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function guardQuery(snapshot: ReadSnapshot): QueuedStatement {
  const sql = withoutTrailingSemicolon(snapshot.sql);
  const query = snapshot.firstOnly ? `SELECT * FROM (${sql}) AS "__d1_snapshot" LIMIT 1` : sql;
  const rows = snapshot.rows.map(row => Object.fromEntries(
    Object.entries(row).sort(([left], [right]) => left.localeCompare(right)),
  ));
  const columns = Object.keys(rows[0] ?? {});
  const matches = columns.map(column => {
    const key = column.replaceAll("'", "''");
    return `actual.${quoteIdentifier(column)} IS json_extract(expected.value, '$.' || json_quote('${key}'))`;
  }).join(' AND ') || '1 = 1';
  return {
    sql: `INSERT INTO ${BATCH_GUARD_TABLE} (assertion)
      WITH actual AS (${query}), expected AS (SELECT value FROM json_each(?))
      SELECT CASE WHEN (SELECT COUNT(*) FROM actual) = (SELECT COUNT(*) FROM expected)
        AND NOT EXISTS (
          SELECT 1 FROM expected
          WHERE (SELECT COUNT(*) FROM actual WHERE ${matches})
            != (SELECT COUNT(*) FROM expected AS duplicate WHERE duplicate.value = expected.value)
        ) THEN 1 ELSE 0 END`,
    parameters: [...snapshot.parameters, JSON.stringify(rows)],
  };
}

function statement(sql: string, parameters: unknown[], database: D1Database): D1PreparedStatement {
  return database.prepare(sql).bind(...parameters);
}

function matchesRows(left: SqlRow[], right: SqlRow[]): boolean {
  return left.length === right.length && [...countRows(left)].every(([key, value]) => {
    const other = countRows(right).get(key);
    return other?.count === value.count;
  });
}

function classifyConflict(snapshots: ReadSnapshot[], writes: QueuedStatement[], snapshotsChanged: boolean): Error | undefined {
  const writeText = writes.map(({ sql }) => sql.toLowerCase()).join('\n');
  const snapshotText = snapshots.map(({ sql }) => sql.toLowerCase()).join('\n');
  if (snapshotsChanged && (snapshotText.includes('memberships') || snapshotText.includes('document_grants')
    || snapshotText.includes('shares'))) {
    return new AuthorizationError();
  }
  if (snapshotsChanged && writeText.includes('document_editing_holds')
    && (snapshotText.includes('documents') || snapshotText.includes('document_editing_holds'))) {
    return new RevisionConflictError();
  }
  if (snapshotsChanged && writeText.includes('instance_catalogue_state')) {
    return new RevisionConflictError();
  }
  if (snapshotText.includes('invitations')) return new InvitationRejectedError();
  if (snapshotText.includes('workspace_privacy')) return new RevisionConflictError();
  if ((writeText.includes('update documents') || writeText.includes('update workspaces')
    || writeText.includes('insert into documents'))
    && (snapshotText.includes('documents') || snapshotText.includes('workspaces'))) {
    return new RevisionConflictError();
  }
  if (writeText.includes('memberships') || writeText.includes('document_grants') || writeText.includes('shares')) {
    return new AuthorizationError();
  }
  if (writeText.includes('mutation_receipts')) return new MutationReplayError();
  return undefined;
}

export class D1SqlDatabase implements SqlDatabase {
  private depth = 0;
  private snapshots: ReadSnapshot[] = [];
  private queued: QueuedStatement[] = [];
  private guardReady = false;

  constructor(private readonly database: D1Database) {}

  async ensureBatchGuard(): Promise<void> {
    if (this.guardReady) return;
    await this.database.prepare(`CREATE TABLE IF NOT EXISTS ${BATCH_GUARD_TABLE} (
      assertion INTEGER NOT NULL CHECK (assertion = 1)
    )`).run();
    this.guardReady = true;
  }

  async batch(statements: D1BatchStatement[]): Promise<void> {
    await this.ensureBatchGuard();
    const batch = [
      ...statements,
      { sql: `DELETE FROM ${BATCH_GUARD_TABLE}`, parameters: [] },
    ];
    if (batch.length > MAX_D1_BATCH_SIZE) {
      throw new Error(`D1 transaction exceeds the ${MAX_D1_BATCH_SIZE}-statement batch limit.`);
    }
    try {
      await this.database.batch(batch.map(({ sql, parameters = [] }) => statement(sql, parameters, this.database)));
    } catch (error) {
      if (/CHECK constraint failed: assertion\s*=\s*1/iu.test(error instanceof Error ? error.message : String(error))) {
        throw new D1AtomicPreconditionError({ cause: error });
      }
      throw error;
    }
  }

  async get<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row | undefined> {
    const rows = await this.query<Row>(sql, parameters);
    this.capture(sql, parameters, rows, true);
    return this.overlayQueuedRead(sql, parameters, rows[0]) as Row | undefined;
  }

  prepare(sql: string): D1SqlStatement {
    return {
      get: async <Row extends SqlRow = SqlRow>(...parameters: unknown[]) =>
        this.get<Row>(sql, ...parameters),
      all: async <Row extends SqlRow = SqlRow>(...parameters: unknown[]) =>
        this.all<Row>(sql, ...parameters),
      run: (...parameters) => this.run(sql, ...parameters),
    };
  }

  async all<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row[]> {
    const rows = await this.query<Row>(sql, parameters);
    this.capture(sql, parameters, rows, false);
    return rows;
  }

  async run(sql: string, ...parameters: unknown[]): Promise<{ changes: number }> {
    if (this.depth > 0) {
      this.queued.push({ sql, parameters });
      return { changes: 1 };
    }
    const result = await statement(sql, parameters, this.database).run();
    return { changes: result.meta.changes ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    const statements = splitStatements(sql);
    if (!statements.length) return;
    if (this.depth > 0) {
      for (const query of statements) this.queued.push({ sql: query, parameters: [] });
      return;
    }
    await this.database.batch(statements.map(query => statement(query, [], this.database)));
  }

  async tableExists(name: string): Promise<boolean> {
    return !!(await this.get(
      "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
      name,
    ));
  }

  jsonText(column: string, key: string): string {
    const quotedColumn = quoteIdentifier(column);
    const path = key.replaceAll('"', '""');
    return `json_extract(${quotedColumn}, '$."${path}"')`;
  }

  async transaction<T>(operation: () => Promise<T>): Promise<T> {
    if (this.depth > 0) return operation();
    for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
      this.snapshots = [];
      this.queued = [];
      this.depth = 1;
      try {
        const result = await operation();
        this.depth = 0;
        await this.flush(this.snapshots, this.queued);
        return result;
      } catch (error) {
        if (!(error instanceof RetryableD1TransactionError) || attempt + 1 === MAX_RETRIES) throw error;
      } finally {
        this.clearTransaction();
      }
    }
    throw new Error('D1 transaction retry limit exceeded.');
  }

  async close(): Promise<void> {}

  private async query<Row extends SqlRow>(sql: string, parameters: unknown[]): Promise<Row[]> {
    const result = await statement(sql, parameters, this.database).all<Row>();
    return result.results ?? [];
  }

  private capture(sql: string, parameters: unknown[], rows: SqlRow[], firstOnly: boolean): void {
    if (this.depth === 0) return;
    const snapshot: ReadSnapshot = {
      sql,
      parameters,
      rows: firstOnly ? rows.slice(0, 1) : rows,
      firstOnly,
    };
    const key = JSON.stringify([sql, parameters, snapshot.rows.map(rowKey), firstOnly]);
    if (!this.snapshots.some(existing =>
      JSON.stringify([existing.sql, existing.parameters, existing.rows.map(rowKey), existing.firstOnly]) === key)) {
      this.snapshots.push(snapshot);
    }
  }

  private async flush(snapshots: ReadSnapshot[], writes: QueuedStatement[]): Promise<void> {
    if (!writes.length) return;
    const statements = snapshots.map(guardQuery);
    for (const write of writes) {
      statements.push(write);
      if (/^\s*UPDATE\b/iu.test(write.sql)) {
        statements.push({
          sql: `INSERT INTO ${BATCH_GUARD_TABLE} (assertion)
            SELECT CASE WHEN changes() > 0 THEN 1 ELSE 0 END`,
          parameters: [],
        });
      } else if (/^\s*INSERT\b/iu.test(write.sql)
        && /\bON\s+CONFLICT\b[\s\S]*\bDO\s+NOTHING\b/iu.test(write.sql)
        && !/INSERT\s+(?:OR\s+IGNORE\s+)?INTO\s+identities\b/iu.test(write.sql)) {
        statements.push({
          sql: `INSERT INTO ${BATCH_GUARD_TABLE} (assertion)
            SELECT CASE WHEN changes() > 0 THEN 1 ELSE 0 END`,
          parameters: [],
        });
      }
    }
    try {
      await this.batch(statements);
    } catch (error) {
      if (error instanceof D1AtomicPreconditionError) {
        const changed = await this.changedSnapshots(snapshots);
        if (changed.some(snapshot => snapshot.sql.toLowerCase().includes('mutation_receipts')
          || snapshot.sql.toLowerCase().includes('rate_limit_windows'))) {
          throw new RetryableD1TransactionError();
        }
        if (changed.length) {
          const conflict = classifyConflict(changed, writes, true);
          if (conflict) throw conflict;
        }
        const conflict = classifyConflict(snapshots, writes, false);
        if (conflict) throw conflict;
        throw error;
      }
      const changed = await this.changedSnapshots(snapshots);
      if (changed.some(snapshot => snapshot.sql.toLowerCase().includes('mutation_receipts')
        || snapshot.sql.toLowerCase().includes('rate_limit_windows'))) {
        throw new RetryableD1TransactionError();
      }
      if (changed.length) {
        const conflict = classifyConflict(changed, writes, true);
        if (conflict) throw conflict;
      }
      if (/CHECK constraint failed: assertion\s*=\s*1/iu.test(error instanceof Error ? error.message : String(error))) {
        const conflict = classifyConflict(snapshots, writes, false);
        if (conflict) throw conflict;
      }
      throw error;
    }
  }

  private async changedSnapshots(snapshots: ReadSnapshot[]): Promise<ReadSnapshot[]> {
    const changed: ReadSnapshot[] = [];
    for (const snapshot of snapshots) {
      let actual: SqlRow[];
      try {
        actual = await this.query(snapshot.firstOnly
          ? `SELECT * FROM (${withoutTrailingSemicolon(snapshot.sql)}) AS "__d1_snapshot" LIMIT 1`
          : snapshot.sql, snapshot.parameters);
      } catch {
        changed.push(snapshot);
        continue;
      }
      if (!matchesRows(snapshot.rows, snapshot.firstOnly ? actual.slice(0, 1) : actual)) changed.push(snapshot);
    }
    return changed;
  }

  private overlayQueuedRead(sql: string, parameters: unknown[], row?: SqlRow): SqlRow | undefined {
    if (this.depth === 0 || !row && this.queued.length === 0) return row;
    const query = sql.toLowerCase();
    let result: Record<string, unknown> | undefined = row && { ...row };

    if (/FROM\s+identities\s+WHERE\s+issuer\s*=\s*\?\s+AND\s+subject\s*=\s*\?/iu.test(sql)) {
      const [issuer, subject] = parameters;
      const insert = this.queued.find(({ sql: queuedSql, parameters: values }) =>
        /INSERT\s+INTO\s+identities\s*\(issuer,\s*subject,\s*created_at\)/iu.test(queuedSql)
          && values[0] === issuer && values[1] === subject);
      if (insert) {
        result ??= {
          issuer, subject, created_at: insert.parameters[2],
          display_name: '', verified_email: null, registered_at: null, last_seen_at: null,
        };
        for (const { sql: queuedSql, parameters: values } of this.queued) {
          if (!/UPDATE\s+identities\s+SET/iu.test(queuedSql)
            || values.at(-2) !== issuer || values.at(-1) !== subject) continue;
          if (/registered_at\s*=\s*COALESCE/iu.test(queuedSql)) {
            result.registered_at ??= values[0];
            result.last_seen_at = values[1];
            result.verified_email ??= values[2];
            if (!result.display_name) result.display_name = values[3] ?? '';
          } else if (/display_name\s*=/iu.test(queuedSql)) {
            result.display_name = values[0];
          }
        }
      }
    }

    if (/FROM\s+memberships\s+WHERE\s+workspace_id\s*=\s*\?/iu.test(sql)) {
      const [workspaceId, issuer, subject] = parameters;
      const insert = this.queued.find(({ sql: queuedSql, parameters: values }) =>
        /INSERT\s+INTO\s+memberships\s*\(/iu.test(queuedSql)
          && values[0] === workspaceId && values[1] === issuer && values[2] === subject);
      const update = this.queued.find(({ sql: queuedSql, parameters: values }) =>
        /UPDATE\s+memberships\s+SET/iu.test(queuedSql)
          && values[2] === workspaceId && values[3] === issuer && values[4] === subject);
      if (insert) {
        result ??= { workspace_id: workspaceId, issuer, subject, role: insert.parameters[3], active: 1 };
      }
      if (result && update) {
        result.role = update.parameters[0] ?? result.role;
        result.active = update.parameters[1];
      }
    }

    if (/\bFROM\s+invitations\s+WHERE\s+id\s*=\s*\?/iu.test(sql)) {
      const [id] = parameters;
      const insert = this.queued.find(({ sql: queuedSql, parameters: values }) =>
        /INSERT\s+INTO\s+invitations\s*\(/iu.test(queuedSql) && values[0] === id);
      if (insert) {
        const values = insert.parameters;
        result ??= {
          id: values[0], workspace_id: values[1], invited_by_issuer: values[2], invited_by_subject: values[3],
          target_email_hash: values[4], token_hash: values[5], role: values[6], expires_at: values[7],
          accepted_at: null, created_at: values[8],
        };
      }
    }

    if (/SELECT\s+request_count\s+FROM\s+rate_limit_windows/iu.test(sql)) {
      const [workspaceId, issuer, subject, action, windowStart] = parameters;
      const upsert = this.queued.find(({ sql: queuedSql, parameters: values }) =>
        /INSERT\s+INTO\s+rate_limit_windows/iu.test(queuedSql)
          && values[0] === workspaceId && values[1] === issuer && values[2] === subject
          && values[3] === action && values[4] === windowStart);
      if (upsert) result = { request_count: Number(result?.request_count ?? 0) + 1 };
    }

    if (/\bFROM\s+documents\s+WHERE\s+workspace_id\s*=\s*\?\s+AND\s+id\s*=\s*\?/iu.test(sql)) {
      const [workspaceId, documentId] = parameters;
      for (const { sql: queuedSql, parameters: values } of this.queued) {
        if (/INSERT\s+INTO\s+documents\s*\(/iu.test(queuedSql)
          && values[0] === documentId && values[1] === workspaceId) {
          result ??= {
            id: documentId, workspace_id: workspaceId, revision: 1, published_revision: null,
            content_json: values[2], created_by_issuer: values[3], created_by_subject: values[4],
            created_at: values[5], updated_at: values[6], deleted_at: null,
          };
        }
        if (/UPDATE\s+documents\s+SET\s+revision\s*=\s*revision\s*\+\s*1/iu.test(queuedSql)
          && values[2] === documentId && values[3] === workspaceId) {
          if (result) {
            result.revision = Number(result.revision) + 1;
            result.content_json = values[0];
            result.updated_at = values[1];
          }
        }
      }
    }

    if (/FROM\s+workspace_privacy\s+WHERE\s+workspace_id\s*=\s*\?/iu.test(sql)) {
      const [workspaceId] = parameters;
      const upsert = this.queued.find(({ sql: queuedSql, parameters: values }) =>
        /INSERT\s+INTO\s+workspace_privacy\s*\(/iu.test(queuedSql) && values[0] === workspaceId);
      if (upsert) {
        const values = upsert.parameters;
        result = {
          workspace_id: workspaceId, version: values[1], retention_days: values[2],
          purge_after_days: values[3], legal_hold: values[4], updated_at: values[5],
          updated_by_issuer: values[6], updated_by_subject: values[7],
        };
      }
    }

    if (query.includes('from documents') && /SELECT\s+revision,\s*created_by_issuer/iu.test(sql)) {
      const [workspaceId, documentId] = parameters;
      for (const { sql: queuedSql, parameters: values } of this.queued) {
        if (/UPDATE\s+documents\s+SET\s+deleted_at/iu.test(queuedSql)
          && values[2] === workspaceId && values[3] === documentId && result) {
          result.deleted_at = values[0];
          result.revision = Number(result.revision) + 1;
        }
      }
    }

    return result as SqlRow | undefined;
  }

  private clearTransaction(): void {
    this.depth = 0;
    this.snapshots = [];
    this.queued = [];
  }
}
