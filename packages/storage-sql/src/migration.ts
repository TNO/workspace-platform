import { randomUUID } from 'node:crypto';
import {
  MigrationValidationError, PrivacyPolicyError, RevisionConflictError,
  type MigrationState, type MigrationTable, type MigrationRow, type WorkspaceStorage, type MigrationReceipt,
} from '@workspace-platform/storage-contract';
import { canonicalJson, migrationColumns, stateChecksum, upgradeMigrationState, validateMigrationState } from '@workspace-platform/migration/manifest';
import { accessChanged, type OperationsSql, type Transaction, type SqlValue } from './operations.js';

type MigrationMethods = Pick<WorkspaceStorage, 'exportMigration' | 'validateMigration' | 'stageMigration' | 'commitMigration' | 'rollbackMigration'>;
const placeholders = (values: unknown[]) => values.map(() => '?').join(', ');

export function createMigrationOperations(db: OperationsSql, transaction: Transaction, schemaVersion: () => Promise<number>): MigrationMethods {
  function operator(value: string) {
    if (!value.trim() || value.length > 200) throw new MigrationValidationError('An attributable operator is required.');
  }
  async function migrationAudit(id: string, actor: string, action: string, at: string) {
    await db.prepare('INSERT INTO migration_audit (id, migration_id, operator, action, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), id, actor, action, at);
  }
  async function exportState(workspaceIds: string[]): Promise<MigrationState> {
    if (workspaceIds.length < 1 || workspaceIds.length > 10 || new Set(workspaceIds).size !== workspaceIds.length) {
      throw new MigrationValidationError('Select one to ten unique workspaces.');
    }
    const tables = {} as Record<MigrationTable, MigrationRow[]>;
    const selected = placeholders(workspaceIds);
    let remaining = 500_000;
    let rowBudget = 10_000;
    const load = async (table: MigrationTable, where: string, values: SqlValue[]) => {
      const length = migrationColumns[table].map(column => `length(COALESCE(CAST(${column} AS TEXT), ''))`).join(' + ');
      const size = await db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(${length}), 0) AS size FROM ${table} WHERE ${where}`).get(...values);
      remaining -= Number(size?.size ?? 0);
      rowBudget -= Number(size?.count ?? 0);
      if (remaining < 0 || rowBudget < 0) throw new MigrationValidationError('Migration export exceeds its bounds.');
      return db.prepare(`SELECT ${migrationColumns[table].join(', ')} FROM ${table} WHERE ${where}`).all(...values);
    };
    tables.workspaces = await load('workspaces', `id IN (${selected})`, workspaceIds);
    if (tables.workspaces.length !== workspaceIds.length) throw new MigrationValidationError('A selected workspace does not exist.');
    for (const table of ['memberships', 'documents', 'document_comments', 'document_editing_holds', 'document_grants', 'audit_log', 'workspace_privacy'] as const) {
      tables[table] = await load(table, `workspace_id IN (${selected})`, workspaceIds);
    }
    tables.document_revisions = await load('document_revisions',
      `document_id IN (SELECT id FROM documents WHERE workspace_id IN (${selected}))`, workspaceIds);
    tables.shares = await load('shares',
      `source_workspace_id IN (${selected}) OR target_workspace_id IN (${selected})`, [...workspaceIds, ...workspaceIds]);
    if (tables.shares.some(row => !workspaceIds.includes(String(row.source_workspace_id)) || !workspaceIds.includes(String(row.target_workspace_id)))) {
      throw new MigrationValidationError('Include every workspace participating in an exported share.');
    }
    const identities = new Map<string, [string, string]>();
    for (const rows of Object.values(tables)) for (const row of rows) {
      for (const prefix of ['', 'owner_', 'created_by_', 'actor_', 'updated_by_']) {
        const issuer = row[`${prefix}issuer`];
        const subject = row[`${prefix}subject`];
        if (typeof issuer === 'string' && typeof subject === 'string') identities.set(JSON.stringify([issuer, subject]), [issuer, subject]);
      }
    }
    tables.identities = [];
    for (const [issuer, subject] of identities.values()) {
      const rows = await load('identities', 'issuer = ? AND subject = ?', [issuer, subject]);
      if (rows.length !== 1) throw new MigrationValidationError('A referenced identity does not exist.');
      tables.identities.push(...rows);
    }
    for (const rows of Object.values(tables)) rows.sort((a, b) => {
      const left = canonicalJson(a);
      const right = canonicalJson(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
    const version = await schemaVersion();
    if (version !== 13) throw new MigrationValidationError('Migration export requires schema version 13.');
    const state = { schemaVersion: version, tables };
    validateMigrationState(state);
    return state;
  }
  async function job(id: string) {
    const row = await db.prepare('SELECT * FROM migration_jobs WHERE id = ?').get(id);
    if (!row) throw new MigrationValidationError('Migration job does not exist.');
    return row;
  }
  function receipt(row: MigrationRow): MigrationReceipt {
    if (row.status !== 'staged' && row.status !== 'committed' && row.status !== 'rolled-back') throw new Error('Invalid migration status.');
    return { id: String(row.id), checksum: String(row.checksum), status: row.status };
  }
  async function ensureEmpty(ids: string[]) {
    if (await db.prepare(`SELECT id FROM workspaces WHERE id IN (${placeholders(ids)}) LIMIT 1`).get(...ids)) throw new RevisionConflictError();
  }
  async function validateTarget(state: MigrationState) {
    validateMigrationState(state);
    if (await schemaVersion() !== state.schemaVersion) throw new MigrationValidationError('Source and target schema versions differ.');
    await ensureEmpty(state.tables.workspaces.map(row => String(row.id)));
    for (const table of ['documents', 'document_comments', 'document_editing_holds', 'shares', 'audit_log'] as const) {
      for (let offset = 0; offset < state.tables[table].length; offset += 100) {
        const ids = state.tables[table].slice(offset, offset + 100).map(row => row.id);
        if (await db.prepare(`SELECT id FROM ${table} WHERE id IN (${placeholders(ids)}) LIMIT 1`).get(...ids)) throw new RevisionConflictError();
      }
    }
  }
  async function insert(table: MigrationTable, row: MigrationRow) {
    const columns = Object.keys(row);
    const values = columns.map(column => row[column]);
    await db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders(values)})${
      table === 'identities' ? ' ON CONFLICT(issuer, subject) DO NOTHING' : ''}`).run(...values);
  }
  return {
    async exportMigration(ids, actor) {
      operator(actor);
      return transaction(async () => {
        const state = await exportState(ids);
        const catalogue = await db.prepare('SELECT current_version FROM instance_catalogue_state WHERE singleton_id = 1').get();
        if (!catalogue || catalogue.current_version !== null) {
          throw new MigrationValidationError('Workspace migration is unavailable while an instance catalogue is active; catalogue reconciliation is not implemented.');
        }
        await migrationAudit(randomUUID(), actor, 'migration.export', new Date().toISOString());
        return state;
      });
    },
    async validateMigration(state, actor) {
      operator(actor);
      await transaction(() => validateTarget(upgradeMigrationState(state)));
    },
    async stageMigration(input) {
      operator(input.operator);
      validateMigrationState(input.state);
      if (!input.id || input.id.length > 100 || input.checksum !== stateChecksum(input.state)) throw new MigrationValidationError('Invalid migration ID or checksum.');
      const state = upgradeMigrationState(input.state);
      return transaction(async () => {
        const previous = await db.prepare('SELECT * FROM migration_jobs WHERE id = ?').get(input.id);
        if (previous) {
          if (previous.checksum !== input.checksum) throw new RevisionConflictError();
          return receipt(previous);
        }
        const ids = state.tables.workspaces.map(row => String(row.id));
        await validateTarget(state);
        await db.prepare(`INSERT INTO migration_jobs
          (id, checksum, state_json, workspace_ids_json, added_identities_json, applied_checksum, status, operator, created_at, updated_at)
          VALUES (?, ?, ?, ?, '[]', NULL, 'staged', ?, ?, ?)`)
          .run(input.id, input.checksum, JSON.stringify(state), JSON.stringify(ids), input.operator, input.recordedAt, input.recordedAt);
        await migrationAudit(input.id, input.operator, 'migration.stage', input.recordedAt);
        return receipt(await job(input.id));
      });
    },
    async commitMigration(id, actor, at) {
      operator(actor);
      return transaction(async () => {
        const current = await job(id);
        if (current.status === 'committed') return receipt(current);
        if (current.status !== 'staged' || typeof current.state_json !== 'string') throw new RevisionConflictError();
        const state: unknown = JSON.parse(current.state_json);
        validateMigrationState(state);
        const ids = state.tables.workspaces.map(row => String(row.id));
        await validateTarget(state);
        const added: Array<[string, string]> = [];
        for (const row of state.tables.identities) {
          if (!await db.prepare('SELECT issuer FROM identities WHERE issuer = ? AND subject = ?').get(row.issuer, row.subject)) {
            added.push([String(row.issuer), String(row.subject)]);
          }
          await insert('identities', row);
        }
        for (const row of state.tables.workspaces) await insert('workspaces', row);
        for (const row of state.tables.memberships) await insert('memberships', row);
        for (const row of state.tables.documents) await insert('documents', { ...row, published_revision: null });
        for (const row of state.tables.document_revisions) await insert('document_revisions', row);
        for (const row of state.tables.documents) {
          await db.prepare('UPDATE documents SET published_revision = ? WHERE id = ?').run(row.published_revision, row.id);
        }
        for (const table of ['document_comments', 'document_editing_holds', 'document_grants', 'shares', 'audit_log', 'workspace_privacy'] as const) {
          for (const row of state.tables[table]) await insert(table, row);
        }
        for (const workspaceId of ids) await accessChanged(db, workspaceId, at);
        const applied = stateChecksum(await exportState(ids));
        await db.prepare(`UPDATE migration_jobs SET state_json = NULL, added_identities_json = ?, applied_checksum = ?,
          status = 'committed', updated_at = ? WHERE id = ?`).run(JSON.stringify(added), applied, at, id);
        await migrationAudit(id, actor, 'migration.commit', at);
        return receipt(await job(id));
      });
    },
    async rollbackMigration(id, actor, at) {
      operator(actor);
      return transaction(async () => {
        const current = await job(id);
        if (current.status === 'rolled-back') return receipt(current);
        if (current.status === 'committed') {
          const ids: string[] = JSON.parse(String(current.workspace_ids_json));
          const selected = placeholders(ids);
          if (await db.prepare(`SELECT workspace_id FROM workspace_privacy WHERE workspace_id IN (${selected}) AND legal_hold = 1 LIMIT 1`).get(...ids)) {
            throw new PrivacyPolicyError('legal_hold');
          }
          if (stateChecksum(await exportState(ids)) !== current.applied_checksum
            || await db.prepare(`SELECT id FROM invitations WHERE workspace_id IN (${selected}) LIMIT 1`).get(...ids)) throw new RevisionConflictError();
          await db.prepare(`DELETE FROM shares WHERE source_workspace_id IN (${selected}) OR target_workspace_id IN (${selected})`).run(...ids, ...ids);
          for (const table of ['document_comments', 'document_editing_holds', 'document_presence', 'document_grants', 'change_log', 'mutation_receipts', 'rate_limit_windows', 'workspace_privacy']) {
            await db.prepare(`DELETE FROM ${table} WHERE workspace_id IN (${selected})`).run(...ids);
          }
          await db.prepare(`UPDATE documents SET published_revision = NULL WHERE workspace_id IN (${selected})`).run(...ids);
          await db.prepare(`DELETE FROM document_revisions WHERE document_id IN (SELECT id FROM documents WHERE workspace_id IN (${selected}))`).run(...ids);
          for (const table of ['documents', 'memberships', 'audit_log']) await db.prepare(`DELETE FROM ${table} WHERE workspace_id IN (${selected})`).run(...ids);
          await db.prepare(`DELETE FROM workspaces WHERE id IN (${selected})`).run(...ids);
          const added: Array<[string, string]> = JSON.parse(String(current.added_identities_json));
          for (const [issuer, subject] of added) await db.prepare('DELETE FROM identities WHERE issuer = ? AND subject = ?').run(issuer, subject);
        }
        await db.prepare("UPDATE migration_jobs SET state_json = NULL, status = 'rolled-back', updated_at = ? WHERE id = ?").run(at, id);
        await migrationAudit(id, actor, 'migration.rollback', at);
        return receipt(await job(id));
      });
    },
  };
}
