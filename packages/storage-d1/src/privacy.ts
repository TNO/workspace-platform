import {
  PrivacyPolicyError,
  RevisionConflictError,
  type AdministrationQuery,
  type AdministrationScope,
  type IdentityKey,
  type RetentionPlan,
  type WorkspaceStorage,
  type WorkspacePrivacyPolicy,
} from '@workspace-platform/storage-contract';
import {
  accessChanged,
  auditOperation,
  requireAdministrator,
} from '../../storage-sql/src/operations.js';
import { createPrivacyOperations } from '../../storage-sql/src/privacy.js';
import type { D1SqlDatabase } from './sql-database.js';

type PrivacyStorage = Pick<WorkspaceStorage,
  | 'getDirectoryListed' | 'listInvitations' | 'revokeInvitation' | 'listWorkspaceAudit' | 'getPrivacyPolicy'
  | 'setPrivacyPolicy' | 'planRetention' | 'runRetention' | 'exportPersonalData'>;

type BaseStorage = Pick<WorkspaceStorage, 'getUser' | 'listWorkspaces'>;

// Eight purges plus snapshot guards, audit records, and the access event fit one D1 batch.
const MAX_RETENTION_BATCH = 8;

function assertPage(query: AdministrationQuery, maximum: number): void {
  if (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > maximum
    || !Number.isInteger(query.offset) || query.offset < 0 || query.offset > 1_000_000) {
    throw new Error('Invalid administration page bounds.');
  }
}

function policy(workspaceId: string, row?: Record<string, unknown>): WorkspacePrivacyPolicy {
  return {
    workspaceId,
    version: Number(row?.version ?? 0),
    retentionDays: row?.retention_days == null ? null : Number(row.retention_days),
    purgeAfterDays: row?.purge_after_days == null ? null : Number(row.purge_after_days),
    legalHold: Number(row?.legal_hold ?? 0) === 1,
  };
}

function parseTime(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error('Invalid retention timestamp.');
  return parsed;
}

async function retentionPlan(
  database: D1SqlDatabase,
  workspaceId: string,
  actor: IdentityKey,
  evaluatedAt: string,
  limit: number,
): Promise<RetentionPlan> {
  await requireAdministrator(database, workspaceId, { actor, platformAdministrator: false });
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) throw new Error('Invalid retention bounds.');
  const batchLimit = Math.min(limit, MAX_RETENTION_BATCH);
  const now = parseTime(evaluatedAt);
  const current = policy(workspaceId, await database.get(
    'SELECT * FROM workspace_privacy WHERE workspace_id = ?', workspaceId,
  ));
  const result: RetentionPlan = {
    workspaceId,
    policyVersion: current.version,
    evaluatedAt,
    legalHold: current.legalHold,
    configured: current.retentionDays !== null && current.purgeAfterDays !== null,
    candidates: [],
    hasMore: false,
  };
  if (!result.configured || current.legalHold) return result;
  const retentionDate = new Date(now - current.retentionDays! * 86_400_000).toISOString();
  const purgeDate = new Date(now - current.purgeAfterDays! * 86_400_000).toISOString();
  const rows = await database.all(`
    SELECT id, revision, deleted_at FROM documents WHERE workspace_id = ?
      AND NOT EXISTS (SELECT 1 FROM document_editing_holds h WHERE h.workspace_id = documents.workspace_id AND h.document_id = documents.id)
      AND ((deleted_at IS NULL AND updated_at <= ?) OR (deleted_at IS NOT NULL AND deleted_at <= ?))
    ORDER BY id LIMIT ?
  `, workspaceId, retentionDate, purgeDate, batchLimit + 1);
  result.hasMore = rows.length > batchLimit;
  result.candidates = rows.slice(0, batchLimit).map(row => ({
    documentId: String(row.id),
    revision: Number(row.revision),
    action: row.deleted_at === null ? 'delete' : 'purge',
  }));
  return result;
}

export function createD1PrivacyStorage(database: D1SqlDatabase, base: BaseStorage): PrivacyStorage {
  const operations = createPrivacyOperations({
    jsonText: (column, key) => database.jsonText(column, key),
    prepare(sql: string) {
      return {
        get: (...parameters: (string | number | null)[]) => database.get(sql, ...parameters),
        all: (...parameters: (string | number | null)[]) => database.all(sql, ...parameters),
        run: (...parameters: (string | number | null)[]) => database.run(sql, ...parameters),
      };
    },
  }, action => database.transaction(action), base);

  return {
    ...operations,
    async listInvitations(workspaceId, scope, query) {
      assertPage(query, 100);
      return operations.listInvitations(workspaceId, scope, query);
    },
    async listWorkspaceAudit(workspaceId, scope, query) {
      assertPage(query, 25);
      return operations.listWorkspaceAudit(workspaceId, scope, query);
    },
    async planRetention(workspaceId, actor, evaluatedAt, limit) {
      return database.transaction(() => retentionPlan(database, workspaceId, actor, evaluatedAt, limit));
    },
    async runRetention(workspaceId, actor, policyVersion, evaluatedAt, limit) {
      try {
        return await database.transaction(async () => {
          const plan = await retentionPlan(database, workspaceId, actor, evaluatedAt, limit);
          if (!plan.configured) throw new PrivacyPolicyError('privacy_policy_required');
          if (plan.legalHold) throw new PrivacyPolicyError('legal_hold');
          if (plan.policyVersion !== policyVersion) throw new RevisionConflictError();

          for (const candidate of plan.candidates) {
            if (candidate.action === 'delete') {
              await database.run(`
                UPDATE documents SET deleted_at = ?, published_revision = NULL, updated_at = ?
                WHERE workspace_id = ? AND id = ? AND revision = ? AND deleted_at IS NULL
              `, evaluatedAt, evaluatedAt, workspaceId, candidate.documentId, candidate.revision);
              if (await database.get(`SELECT id FROM shares WHERE source_workspace_id = ? AND document_id = ?
                AND status != 'revoked' LIMIT 1`, workspaceId, candidate.documentId)) {
                await database.run("UPDATE shares SET status = 'revoked' WHERE source_workspace_id = ? AND document_id = ?",
                  workspaceId, candidate.documentId);
              }
            } else {
              await database.run('DELETE FROM shares WHERE source_workspace_id = ? AND document_id = ?',
                workspaceId, candidate.documentId);
              await database.run('DELETE FROM document_presence WHERE workspace_id = ? AND document_id = ?',
                workspaceId, candidate.documentId);
              await database.run('DELETE FROM document_comments WHERE workspace_id = ? AND document_id = ?',
                workspaceId, candidate.documentId);
              await database.run('DELETE FROM document_grants WHERE workspace_id = ? AND document_id = ?',
                workspaceId, candidate.documentId);
              await database.run('DELETE FROM change_log WHERE workspace_id = ? AND document_id = ?',
                workspaceId, candidate.documentId);
              await database.run('DELETE FROM document_revisions WHERE document_id = ?', candidate.documentId);
              await database.run('DELETE FROM documents WHERE workspace_id = ? AND id = ?',
                workspaceId, candidate.documentId);
              await database.run(`DELETE FROM mutation_receipts WHERE workspace_id = ?
                AND json_extract(result_json, '$.id') = ?`, workspaceId, candidate.documentId);
            }
            await auditOperation(database, workspaceId, actor, `retention.${candidate.action}`,
              candidate.documentId, evaluatedAt);
          }
          if (plan.candidates.length) await accessChanged(database, workspaceId, evaluatedAt);
          return plan;
        });
      } catch (error) {
        if (error instanceof RevisionConflictError) {
          const current = await database.get(
            'SELECT legal_hold FROM workspace_privacy WHERE workspace_id = ?', workspaceId,
          );
          if (Number(current?.legal_hold ?? 0) === 1) throw new PrivacyPolicyError('legal_hold');
        }
        throw error;
      }
    },
  };
}

export async function assertNoLegalHold(database: D1SqlDatabase, workspaceId: string): Promise<void> {
  if (!await database.tableExists('workspace_privacy')) return;
  const current = await database.get('SELECT legal_hold FROM workspace_privacy WHERE workspace_id = ?', workspaceId);
  if (Number(current?.legal_hold ?? 0) === 1) throw new PrivacyPolicyError('legal_hold');
}

export async function requireWorkspaceAdministrator(
  database: D1SqlDatabase,
  workspaceId: string,
  scope: AdministrationScope,
): Promise<void> {
  await requireAdministrator(database, workspaceId, scope);
}
