import { randomUUID } from 'node:crypto';
import {
  AuthorizationError,
  InvitationRejectedError,
  MigrationValidationError,
  PrivacyPolicyError,
  RevisionConflictError,
  type MigrationReceipt,
  type MigrationRow,
  type MigrationState,
  type MigrationTable,
  type WorkspaceStorage,
} from '@workspace-platform/storage-contract';
import {
  canonicalJson, migrationColumns, migrationTables, stateChecksum, upgradeMigrationState, validateMigrationState,
} from '@workspace-platform/migration/manifest';
import { D1AtomicPreconditionError, type D1BatchStatement, type D1SqlDatabase } from './sql-database.js';

type MigrationStorage = Pick<WorkspaceStorage,
  'exportMigration' | 'validateMigration' | 'stageMigration' | 'commitMigration' | 'rollbackMigration'>;

const guardTable = '__workspace_d1_batch_guard';

interface MigrationJob {
  [key: string]: string | number | null;
  id: string;
  checksum: string;
  state_json: string | null;
  workspace_ids_json: string;
  added_identities_json: string;
  applied_checksum: string | null;
  status: MigrationReceipt['status'];
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function operatorName(operator: string): string {
  if (typeof operator !== 'string' || !operator.trim() || operator.length > 200) {
    throw new MigrationValidationError('An audited operator identity is required.');
  }
  return operator.trim();
}

function sorted(rows: MigrationRow[]): MigrationRow[] {
  return rows.sort((left, right) => canonicalJson(left).localeCompare(canonicalJson(right)));
}

function migrationRow(table: MigrationTable, row: Record<string, unknown>): MigrationRow {
  const result: MigrationRow = {};
  for (const column of migrationColumns[table]) {
    const value = row[column];
    if (value !== null && typeof value !== 'string' && typeof value !== 'number') {
      throw new MigrationValidationError(`Invalid ${table}.${column} value in the database.`);
    }
    result[column] = value as string | number | null;
  }
  return result;
}

function validateCompleteState(state: MigrationState): void {
  validateMigrationState(state);
  for (const table of migrationTables) {
    for (const row of state.tables[table] ?? []) {
      if (migrationColumns[table].some(column => !(column in row))) {
        throw new MigrationValidationError(`Every ${table} row must include all allowed columns.`);
      }
    }
  }
}

function receipt(job: Pick<MigrationJob, 'id' | 'checksum' | 'status'>): MigrationReceipt {
  return { id: job.id, checksum: job.checksum, status: job.status };
}

function assertStatement(predicate: string, parameters: unknown[] = []): D1BatchStatement {
  return {
    sql: `INSERT INTO ${guardTable} (assertion) SELECT CASE WHEN (${predicate}) THEN 1 ELSE 0 END`,
    parameters,
  };
}

function jsonInsert(table: MigrationTable, jobId: string): D1BatchStatement {
  const columns = migrationColumns[table];
  const values = columns.map(column => `json_extract(incoming.value, '$.${column}')`).join(', ');
  const conflict = table === 'identities' ? 'INSERT OR IGNORE' : 'INSERT';
  return {
    sql: `${conflict} INTO ${table} (${columns.join(', ')})
      SELECT ${values} FROM migration_jobs job,
        json_each(json_extract(job.state_json, '$.tables.${table}')) incoming
      WHERE job.id = ?`,
    parameters: [jobId],
  };
}

function assertTargetIdsEmpty(jobId: string, table: 'documents' | 'document_comments' | 'document_editing_holds' | 'shares' | 'audit_log'): D1BatchStatement {
  return assertStatement(`NOT EXISTS (
    SELECT 1 FROM ${table} existing
    WHERE existing.id IN (
      SELECT json_extract(incoming.value, '$.id') FROM migration_jobs job,
        json_each(json_extract(job.state_json, '$.tables.${table}')) incoming
      WHERE job.id = ?
    )
  )`, [jobId]);
}

function assertTargetWorkspacesEmpty(jobId: string): D1BatchStatement {
  return assertStatement(`NOT EXISTS (
    SELECT 1 FROM workspaces existing
    WHERE existing.id IN (
      SELECT value FROM json_each((SELECT workspace_ids_json FROM migration_jobs WHERE id = ?))
    )
  )`, [jobId]);
}

function assertSchemaVersion(version: number): D1BatchStatement {
  return assertStatement('(SELECT MAX(version) FROM schema_migrations) = ?', [version]);
}

function migrationAudit(id: string, migrationId: string, operator: string, action: string, createdAt: string): D1BatchStatement {
  return {
    sql: 'INSERT INTO migration_audit (id, migration_id, operator, action, created_at) VALUES (?, ?, ?, ?, ?)',
    parameters: [id, migrationId, operator, action, createdAt],
  };
}

export function createD1MigrationStorage(database: D1SqlDatabase): MigrationStorage {
  async function currentSchemaVersion(): Promise<number> {
    return Number((await database.get('SELECT MAX(version) AS version FROM schema_migrations'))?.version ?? 0);
  }

  async function validateTarget(state: MigrationState): Promise<void> {
    validateMigrationState(state);
    if (await currentSchemaVersion() !== state.schemaVersion) {
      throw new MigrationValidationError('Source and target schema versions differ.');
    }
    const workspaceIds = state.tables.workspaces.map(row => String(row.id));
    if (await database.get(
      `SELECT id FROM workspaces WHERE id IN (${placeholders(workspaceIds.length)}) LIMIT 1`,
      ...workspaceIds,
    )) {
      throw new RevisionConflictError();
    }
    for (const table of ['documents', 'document_comments', 'document_editing_holds', 'shares', 'audit_log'] as const) {
      const ids = state.tables[table].map(row => String(row.id));
      for (let offset = 0; offset < ids.length; offset += 100) {
        const page = ids.slice(offset, offset + 100);
        if (await database.get(
          `SELECT id FROM ${table} WHERE id IN (${placeholders(page.length)}) LIMIT 1`,
          ...page,
        )) {
          throw new RevisionConflictError();
        }
      }
    }
  }

  async function getJob(id: string): Promise<MigrationJob | undefined> {
    return database.get<MigrationJob>(
      `SELECT id, checksum, state_json, workspace_ids_json, added_identities_json,
        applied_checksum, status FROM migration_jobs WHERE id = ?`, id,
    );
  }

  async function exportState(workspaceIds: string[]): Promise<MigrationState> {
    if (!Array.isArray(workspaceIds) || workspaceIds.length < 1 || workspaceIds.length > 10
      || workspaceIds.some(id => typeof id !== 'string' || !id || id.length > 256)
      || new Set(workspaceIds).size !== workspaceIds.length) {
      throw new MigrationValidationError('Select one to ten unique workspace IDs.');
    }
    const version = await currentSchemaVersion();
    if (version !== 13) throw new MigrationValidationError('Migration export requires schema version 13.');
    const inIds = placeholders(workspaceIds.length);
    const parameters = workspaceIds;
    const rows = {} as Record<MigrationTable, MigrationRow[]>;
    const selectTable = async (table: MigrationTable, where: string, values: unknown[] = []) => {
      const columns = migrationColumns[table].map(column => `"${column}"`).join(', ');
      const result = await database.all(`SELECT ${columns} FROM "${table}" WHERE ${where}`, ...values);
      return result.map(row => migrationRow(table, row));
    };

    rows.workspaces = sorted(await selectTable('workspaces', `id IN (${inIds})`, parameters));
    if (rows.workspaces.length !== workspaceIds.length) {
      throw new MigrationValidationError('Every selected workspace must exist.');
    }
    rows.memberships = sorted(await selectTable('memberships', `workspace_id IN (${inIds})`, parameters));
    rows.documents = sorted(await selectTable('documents', `workspace_id IN (${inIds})`, parameters));
    rows.document_revisions = sorted(await selectTable('document_revisions',
      `document_id IN (SELECT id FROM documents WHERE workspace_id IN (${inIds}))`, parameters));
    rows.document_comments = sorted(await selectTable('document_comments', `workspace_id IN (${inIds})`, parameters));
    rows.document_editing_holds = sorted(await selectTable('document_editing_holds', `workspace_id IN (${inIds})`, parameters));
    rows.document_grants = sorted(await selectTable('document_grants', `workspace_id IN (${inIds})`, parameters));
    const shares = await selectTable('shares',
      `source_workspace_id IN (${inIds}) OR target_workspace_id IN (${inIds})`,
      [...workspaceIds, ...workspaceIds]);
    const selected = new Set(workspaceIds);
    if (shares.some(row => !selected.has(String(row.source_workspace_id))
      || !selected.has(String(row.target_workspace_id)))) {
      throw new MigrationValidationError('Select both workspace endpoints of every share.');
    }
    rows.shares = sorted(shares);
    rows.audit_log = sorted(await selectTable('audit_log', `workspace_id IN (${inIds})`, parameters));
    rows.workspace_privacy = sorted(await selectTable('workspace_privacy', `workspace_id IN (${inIds})`, parameters));
    const identityReferences = [
      [`SELECT owner_issuer AS issuer, owner_subject AS subject FROM workspaces WHERE id IN (${inIds})`, parameters],
      [`SELECT issuer, subject FROM memberships WHERE workspace_id IN (${inIds})`, parameters],
      [`SELECT created_by_issuer AS issuer, created_by_subject AS subject FROM documents WHERE workspace_id IN (${inIds})`, parameters],
      [`SELECT revisions.created_by_issuer AS issuer, revisions.created_by_subject AS subject
        FROM document_revisions revisions JOIN documents ON documents.id = revisions.document_id
        WHERE documents.workspace_id IN (${inIds})`, parameters],
      [`SELECT issuer, subject FROM document_grants WHERE workspace_id IN (${inIds})`, parameters],
      [`SELECT issuer, subject FROM document_editing_holds WHERE workspace_id IN (${inIds})`, parameters],
      [`SELECT actor_issuer AS issuer, actor_subject AS subject FROM audit_log WHERE workspace_id IN (${inIds})`, parameters],
      [`SELECT actor_issuer AS issuer, actor_subject AS subject FROM document_comments WHERE workspace_id IN (${inIds})`, parameters],
      [`SELECT updated_by_issuer AS issuer, updated_by_subject AS subject FROM workspace_privacy
        WHERE workspace_id IN (${inIds})`, parameters],
    ] as const;
    const references = new Map<string, { issuer: string; subject: string }>();
    for (const [sql, values] of identityReferences) {
      for (const row of await database.all(sql, ...values)) {
        if (typeof row.issuer !== 'string' || typeof row.subject !== 'string') {
          throw new MigrationValidationError('Invalid identity reference in migration state.');
        }
        references.set(JSON.stringify([row.issuer, row.subject]), {
          issuer: row.issuer, subject: row.subject,
        });
      }
    }
    const identityKeys = [...references.values()].map(({ issuer, subject }) => [issuer, subject]);
    const identities = await database.all(`SELECT identities.* FROM json_each(?) AS referenced
      JOIN identities ON identities.issuer = json_extract(referenced.value, '$[0]')
        AND identities.subject = json_extract(referenced.value, '$[1]')`, JSON.stringify(identityKeys));
    if (identities.length !== identityKeys.length) {
      throw new MigrationValidationError('A referenced identity does not exist.');
    }
    rows.identities = sorted(identities.map(identity => migrationRow('identities', identity)));
    const state: MigrationState = { schemaVersion: version, tables: rows };
    validateCompleteState(state);
    return state;
  }

  return {
    async exportMigration(workspaceIds, operator) {
      const state = await exportState(workspaceIds);
      // The current catalogue pointer can become non-null but cannot be cleared.
      // Check after all reads so publication during export cannot be missed.
      const catalogue = await database.get('SELECT current_version FROM instance_catalogue_state WHERE singleton_id = 1');
      if (!catalogue || catalogue.current_version !== null) {
        throw new MigrationValidationError('Workspace migration is unavailable while an instance catalogue is active; catalogue reconciliation is not implemented.');
      }
      const id = randomUUID();
      await database.run(
        'INSERT INTO migration_audit (id, migration_id, operator, action, created_at) VALUES (?, ?, ?, ?, ?)',
        id, id, operatorName(operator), 'migration.export', new Date().toISOString(),
      );
      return state;
    },
    async validateMigration(state, operator) {
      operatorName(operator);
      await validateTarget(upgradeMigrationState(state));
    },
    async stageMigration(input) {
      const operator = operatorName(input.operator);
      if (!input.id || input.id.length > 100 || !/^[0-9a-f]{64}$/iu.test(input.checksum)
        || !Number.isFinite(Date.parse(input.recordedAt))) {
        throw new MigrationValidationError('Invalid migration staging request.');
      }
      validateMigrationState(input.state);
      const checksum = stateChecksum(input.state);
      if (checksum !== input.checksum) throw new MigrationValidationError('Migration checksum does not match.');
      const state = upgradeMigrationState(input.state);
      const stateJson = JSON.stringify(input.state);
      const workspaceIds = state.tables.workspaces.map(row => String(row.id));
      const existing = await getJob(input.id);
      if (existing) {
        if (existing.checksum !== checksum) throw new RevisionConflictError();
        return receipt(existing);
      }
      await validateTarget(state);
      try {
        await database.batch([
          assertStatement('NOT EXISTS (SELECT 1 FROM migration_jobs WHERE id = ?)', [input.id]),
          {
            sql: `INSERT INTO migration_jobs
              (id, checksum, state_json, workspace_ids_json, added_identities_json, applied_checksum,
                status, operator, created_at, updated_at)
              VALUES (?, ?, ?, ?, '[]', NULL, 'staged', ?, ?, ?)`,
            parameters: [
              input.id, checksum, stateJson, JSON.stringify(workspaceIds), operator,
              input.recordedAt, input.recordedAt,
            ],
          },
          assertSchemaVersion(state.schemaVersion),
          assertTargetWorkspacesEmpty(input.id),
          ...(['documents', 'document_comments', 'document_editing_holds', 'shares', 'audit_log'] as const)
            .map(table => assertTargetIdsEmpty(input.id, table)),
          migrationAudit(randomUUID(), input.id, operator, 'migration.stage', input.recordedAt),
        ]);
      } catch (error) {
        if (error instanceof D1AtomicPreconditionError) {
          const current = await getJob(input.id);
          if (current && current.checksum === checksum) return receipt(current);
          if (current) throw new RevisionConflictError();
          await validateTarget(state);
          throw new RevisionConflictError();
        }
        throw error;
      }
      return { id: input.id, checksum, status: 'staged' };
    },
    async commitMigration(id, operatorInput, recordedAt) {
      const operator = operatorName(operatorInput);
      if (!Number.isFinite(Date.parse(recordedAt))) throw new MigrationValidationError('Invalid migration timestamp.');
      const job = await getJob(id);
      if (!job) throw new MigrationValidationError('Migration job does not exist.');
      if (job.status === 'committed') return receipt(job);
      if (job.status !== 'staged' || typeof job.state_json !== 'string') {
        throw new RevisionConflictError();
      }
      let state: MigrationState;
      try {
        state = JSON.parse(job.state_json) as MigrationState;
      } catch {
        throw new MigrationValidationError('Stored migration state is invalid.');
      }
      validateMigrationState(state);
      if (stateChecksum(state) !== job.checksum) {
        throw new MigrationValidationError('Stored migration checksum does not match.');
      }
      state = upgradeMigrationState(state);
      validateCompleteState(state);
      const workspaceIds = state.tables.workspaces.map(row => String(row.id));
      if (JSON.stringify(workspaceIds) !== job.workspace_ids_json) {
        throw new MigrationValidationError('Stored migration workspace scope is invalid.');
      }
      await validateTarget(state);
      const appliedState = structuredClone(state);
      const addedIdentities: Array<[string, string]> = [];
      for (let index = 0; index < state.tables.identities.length; index++) {
        const identity = state.tables.identities[index];
        const existing = await database.get(
          'SELECT * FROM identities WHERE issuer = ? AND subject = ?', identity.issuer, identity.subject,
        );
        if (existing) {
          appliedState.tables.identities[index] = migrationRow('identities', existing);
        } else {
          addedIdentities.push([String(identity.issuer), String(identity.subject)]);
        }
      }
      appliedState.tables.identities = sorted(appliedState.tables.identities);
      validateCompleteState(appliedState);
      const addedIdentitiesJson = JSON.stringify(addedIdentities);
      const appliedChecksum = stateChecksum(appliedState);
      const batch: D1BatchStatement[] = [
        assertStatement(`EXISTS (SELECT 1 FROM migration_jobs WHERE id = ? AND checksum = ? AND status = 'staged')`,
          [id, job.checksum]),
        assertSchemaVersion(state.schemaVersion),
        assertTargetWorkspacesEmpty(id),
        ...(['documents', 'document_comments', 'document_editing_holds', 'shares', 'audit_log'] as const)
          .map(table => assertTargetIdsEmpty(id, table)),
        assertStatement(`NOT EXISTS (
          SELECT 1 FROM json_each(?) incoming JOIN identities existing
            ON existing.issuer = json_extract(incoming.value, '$[0]')
            AND existing.subject = json_extract(incoming.value, '$[1]')
        )`, [addedIdentitiesJson]),
        ...migrationTables.map(table => jsonInsert(table, id)),
        ...workspaceIds.map(workspaceId => ({
          sql: `INSERT INTO change_log (workspace_id, document_id, revision, kind, created_at)
            VALUES (?, NULL, NULL, 'access', ?)`,
          parameters: [workspaceId, recordedAt],
        })),
        {
          sql: `UPDATE migration_jobs SET state_json = NULL, added_identities_json = ?,
            applied_checksum = ?, status = 'committed', operator = ?, updated_at = ?
            WHERE id = ? AND checksum = ? AND status = 'staged'`,
          parameters: [addedIdentitiesJson, appliedChecksum, operator, recordedAt, id, job.checksum],
        },
        assertStatement('changes() > 0'),
        migrationAudit(randomUUID(), id, operator, 'migration.commit', recordedAt),
      ];
      try {
        await database.batch(batch);
      } catch (error) {
        if (error instanceof D1AtomicPreconditionError) {
          const current = await getJob(id);
          if (current?.status === 'committed' && current.checksum === job.checksum) return receipt(current);
          await validateTarget(state);
          throw new RevisionConflictError();
        }
        throw error;
      }
      return { id, checksum: job.checksum, status: 'committed' };
    },
    async rollbackMigration(id, operatorInput, recordedAt) {
      const operator = operatorName(operatorInput);
      if (!Number.isFinite(Date.parse(recordedAt))) throw new MigrationValidationError('Invalid migration timestamp.');
      try {
        return await database.transaction(async () => {
          const job = await getJob(id);
          if (!job) throw new MigrationValidationError('Migration job does not exist.');
          if (job.status === 'rolled-back') return receipt(job);
          if (job.status === 'staged') {
            await database.run(`UPDATE migration_jobs SET state_json = NULL, status = 'rolled-back',
              operator = ?, updated_at = ? WHERE id = ? AND status = 'staged'`, operator, recordedAt, id);
            await database.run(
              'INSERT INTO migration_audit (id, migration_id, operator, action, created_at) VALUES (?, ?, ?, ?, ?)',
              randomUUID(), id, operator, 'migration.rollback', recordedAt,
            );
            return { id, checksum: job.checksum, status: 'rolled-back' };
          }
          if (job.status !== 'committed' || job.applied_checksum === null || job.state_json !== null) {
            throw new MigrationValidationError('Migration job cannot be rolled back.');
          }
          let workspaceIds: string[];
          let addedIdentities: Array<[string, string]>;
          try {
            workspaceIds = JSON.parse(job.workspace_ids_json) as string[];
            addedIdentities = JSON.parse(job.added_identities_json) as Array<[string, string]>;
          } catch {
            throw new MigrationValidationError('Stored migration scope is invalid.');
          }
          if (!Array.isArray(workspaceIds) || workspaceIds.length < 1 || workspaceIds.length > 10
            || workspaceIds.some(value => typeof value !== 'string') || new Set(workspaceIds).size !== workspaceIds.length
            || !Array.isArray(addedIdentities)) {
            throw new MigrationValidationError('Stored migration scope is invalid.');
          }
          const current = await exportState(workspaceIds);
          if (current.tables.workspace_privacy.some(row => Number(row.legal_hold) === 1)) {
            throw new PrivacyPolicyError('legal_hold');
          }
          if (stateChecksum(current) !== job.applied_checksum) {
            throw new RevisionConflictError();
          }
          const idsJson = JSON.stringify(workspaceIds);
          if (await database.get(
            'SELECT 1 AS found FROM invitations WHERE workspace_id IN (SELECT value FROM json_each(?)) LIMIT 1',
            idsJson,
          )) {
            throw new RevisionConflictError();
          }
          await database.run(
            'DELETE FROM shares WHERE source_workspace_id IN (SELECT value FROM json_each(?)) OR target_workspace_id IN (SELECT value FROM json_each(?))',
            idsJson, idsJson,
          );
          for (const table of [
            'document_comments', 'document_editing_holds', 'document_presence', 'document_grants', 'change_log', 'mutation_receipts',
            'rate_limit_windows', 'workspace_privacy',
          ]) {
            await database.run(`DELETE FROM ${table} WHERE workspace_id IN (SELECT value FROM json_each(?))`, idsJson);
          }
          await database.run(`DELETE FROM document_revisions WHERE document_id IN (
            SELECT id FROM documents WHERE workspace_id IN (SELECT value FROM json_each(?)))`, idsJson);
          for (const table of ['documents', 'memberships', 'audit_log']) {
            await database.run(`DELETE FROM ${table} WHERE workspace_id IN (SELECT value FROM json_each(?))`, idsJson);
          }
          await database.run('DELETE FROM workspaces WHERE id IN (SELECT value FROM json_each(?))', idsJson);
          await database.run(`DELETE FROM identities WHERE EXISTS (
              SELECT 1 FROM json_each(?) AS added
              WHERE json_extract(added.value, '$[0]') = identities.issuer
                AND json_extract(added.value, '$[1]') = identities.subject
            )
              AND NOT EXISTS (SELECT 1 FROM workspaces WHERE owner_issuer = identities.issuer AND owner_subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM memberships WHERE issuer = identities.issuer AND subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM documents WHERE created_by_issuer = identities.issuer AND created_by_subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM document_revisions WHERE created_by_issuer = identities.issuer AND created_by_subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM document_comments WHERE actor_issuer = identities.issuer AND actor_subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM document_editing_holds WHERE issuer = identities.issuer AND subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM document_grants WHERE issuer = identities.issuer AND subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM audit_log WHERE actor_issuer = identities.issuer AND actor_subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM invitations WHERE invited_by_issuer = identities.issuer AND invited_by_subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM mutation_receipts WHERE actor_issuer = identities.issuer AND actor_subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM account_audit WHERE issuer = identities.issuer AND subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM rate_limit_windows WHERE issuer = identities.issuer AND subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM document_presence WHERE issuer = identities.issuer AND subject = identities.subject)
              AND NOT EXISTS (SELECT 1 FROM workspace_privacy WHERE updated_by_issuer = identities.issuer AND updated_by_subject = identities.subject)`,
          job.added_identities_json);
          await database.run(`UPDATE migration_jobs SET state_json = NULL, status = 'rolled-back',
            operator = ?, updated_at = ? WHERE id = ? AND status = 'committed'`, operator, recordedAt, id);
          await database.run(
            'INSERT INTO migration_audit (id, migration_id, operator, action, created_at) VALUES (?, ?, ?, ?, ?)',
            randomUUID(), id, operator, 'migration.rollback', recordedAt,
          );
          return { id, checksum: job.checksum, status: 'rolled-back' };
        });
      } catch (error) {
        if (error instanceof D1AtomicPreconditionError || error instanceof RevisionConflictError
          || error instanceof AuthorizationError || error instanceof InvitationRejectedError) {
          const job = await getJob(id);
          if (!job) throw new MigrationValidationError('Migration job does not exist.');
          if (job.status === 'rolled-back') return receipt(job);
          const workspaceIds = JSON.parse(job.workspace_ids_json) as string[];
          const held = await database.get(
            'SELECT 1 AS held FROM workspace_privacy WHERE workspace_id IN (SELECT value FROM json_each(?)) AND legal_hold = 1 LIMIT 1',
            JSON.stringify(workspaceIds),
          );
          if (held) throw new PrivacyPolicyError('legal_hold');
          throw new RevisionConflictError();
        }
        throw error;
      }
    },
  };
}
