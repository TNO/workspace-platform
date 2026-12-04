import {
  AuthorizationError, InvitationRejectedError, PrivacyPolicyError, RevisionConflictError,
  type WorkspaceStorage, type WorkspacePrivacyPolicy, type AdministrationScope,
  type AdministrationQuery, type IdentityKey, type RetentionPlan, type MigrationRow,
} from '@workspace-platform/storage-contract';
import { accessChanged, auditOperation, requireAdministrator, type OperationsSql, type Transaction } from './operations.js';

type PrivacyMethods = Pick<WorkspaceStorage, 'getDirectoryListed' | 'listInvitations' | 'revokeInvitation' | 'listWorkspaceAudit'
  | 'getPrivacyPolicy' | 'setPrivacyPolicy' | 'planRetention' | 'runRetention' | 'exportPersonalData'>;

function policy(workspaceId: string, row?: MigrationRow): WorkspacePrivacyPolicy {
  return {
    workspaceId, version: Number(row?.version ?? 0),
    retentionDays: row?.retention_days == null ? null : Number(row.retention_days),
    purgeAfterDays: row?.purge_after_days == null ? null : Number(row.purge_after_days),
    legalHold: Number(row?.legal_hold ?? 0) === 1,
  };
}

export function createPrivacyOperations(db: OperationsSql, transaction: Transaction, base: Pick<WorkspaceStorage, 'getUser' | 'listWorkspaces'>): PrivacyMethods {
  async function getPolicy(workspaceId: string) {
    return policy(workspaceId, await db.prepare('SELECT * FROM workspace_privacy WHERE workspace_id = ?').get(workspaceId));
  }
  async function retentionPlan(workspaceId: string, actor: IdentityKey, evaluatedAt: string, limit: number): Promise<RetentionPlan> {
    await requireAdministrator(db, workspaceId, { actor, platformAdministrator: false });
    if (!Number.isInteger(limit) || limit < 1 || limit > 25 || !Number.isFinite(Date.parse(evaluatedAt))) throw new Error('Invalid retention bounds.');
    const current = await getPolicy(workspaceId);
    const result: RetentionPlan = {
      workspaceId, policyVersion: current.version, evaluatedAt, legalHold: current.legalHold,
      configured: current.retentionDays !== null && current.purgeAfterDays !== null, candidates: [], hasMore: false,
    };
    if (!result.configured || current.legalHold) return result;
    const expiry = new Date(Date.parse(evaluatedAt) - current.retentionDays! * 86_400_000).toISOString();
    const purge = new Date(Date.parse(evaluatedAt) - current.purgeAfterDays! * 86_400_000).toISOString();
    const rows = await db.prepare(`SELECT id, revision, deleted_at FROM documents WHERE workspace_id = ?
      AND NOT EXISTS (SELECT 1 FROM document_editing_holds h WHERE h.workspace_id = documents.workspace_id AND h.document_id = documents.id)
      AND ((deleted_at IS NULL AND updated_at <= ?) OR (deleted_at IS NOT NULL AND deleted_at <= ?))
      ORDER BY id LIMIT ?`).all(workspaceId, expiry, purge, limit + 1);
    result.hasMore = rows.length > limit;
    result.candidates = rows.slice(0, limit).map(row => ({
      documentId: String(row.id), revision: Number(row.revision), action: row.deleted_at === null ? 'delete' : 'purge',
    }));
    return result;
  }
  const methods: PrivacyMethods = {
    async getDirectoryListed(workspaceId, scope) {
      return transaction(async () => {
        await requireAdministrator(db, workspaceId, scope);
        return (await db.prepare('SELECT directory_listed FROM workspaces WHERE id = ?').get(workspaceId))?.directory_listed === 1;
      });
    },
    async listInvitations(workspaceId, scope, query) {
      return transaction(async () => {
        await requireAdministrator(db, workspaceId, scope);
        const total = Number((await db.prepare('SELECT COUNT(*) AS count FROM invitations WHERE workspace_id = ?').get(workspaceId))?.count ?? 0);
        const rows = await db.prepare(`SELECT id, workspace_id, role, expires_at, accepted_at FROM invitations
          WHERE workspace_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?`).all(workspaceId, query.limit, query.offset);
        return { total, items: rows.map(row => ({
          id: String(row.id), workspaceId: String(row.workspace_id), role: row.role as 'admin' | 'editor' | 'member',
          expiresAt: String(row.expires_at), acceptedAt: row.accepted_at === null ? null : String(row.accepted_at),
        })) };
      });
    },
    async revokeInvitation(workspaceId, invitationId, actor, revokedAt) {
      await transaction(async () => {
        await requireAdministrator(db, workspaceId, { actor, platformAdministrator: false });
        const result = await db.prepare(`UPDATE invitations SET expires_at = ? WHERE workspace_id = ?
          AND id = ? AND accepted_at IS NULL AND expires_at > ?`).run(revokedAt, workspaceId, invitationId, revokedAt);
        if (Number(result.changes) !== 1) throw new InvitationRejectedError();
        await auditOperation(db, workspaceId, actor, 'invitation.revoke', invitationId, revokedAt);
      });
    },
    async listWorkspaceAudit(workspaceId: string, scope: AdministrationScope, query: AdministrationQuery) {
      return transaction(async () => {
        await requireAdministrator(db, workspaceId, scope);
        const total = Number((await db.prepare('SELECT COUNT(*) AS count FROM audit_log WHERE workspace_id = ?').get(workspaceId))?.count ?? 0);
        const rows = await db.prepare(`SELECT * FROM audit_log WHERE workspace_id = ?
          ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(workspaceId, query.limit, query.offset);
        return { total, items: rows.map(row => ({
          id: String(row.id), workspaceId: String(row.workspace_id),
          actor: { issuer: String(row.actor_issuer), subject: String(row.actor_subject) },
          action: String(row.action), entityId: String(row.entity_id), outcome: String(row.outcome), createdAt: String(row.created_at),
        })) };
      });
    },
    async getPrivacyPolicy(workspaceId, scope) {
      return transaction(async () => { await requireAdministrator(db, workspaceId, scope); return getPolicy(workspaceId); });
    },
    async setPrivacyPolicy(input) {
      return transaction(async () => {
        await requireAdministrator(db, input.workspaceId, { actor: input.actor, platformAdministrator: false });
        const days = [input.retentionDays, input.purgeAfterDays];
        if (!days.every(value => value === null || (Number.isInteger(value) && value >= 1 && value <= 36500))
          || (days[0] === null) !== (days[1] === null) || typeof input.legalHold !== 'boolean') throw new Error('Invalid privacy policy.');
        const current = await getPolicy(input.workspaceId);
        if (current.version !== input.version) throw new RevisionConflictError();
        await db.prepare(`INSERT INTO workspace_privacy
          (workspace_id, version, retention_days, purge_after_days, legal_hold, updated_at, updated_by_issuer, updated_by_subject)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id) DO UPDATE SET version = excluded.version, retention_days = excluded.retention_days,
          purge_after_days = excluded.purge_after_days, legal_hold = excluded.legal_hold,
          updated_at = excluded.updated_at, updated_by_issuer = excluded.updated_by_issuer, updated_by_subject = excluded.updated_by_subject`)
          .run(input.workspaceId, input.version + 1, input.retentionDays, input.purgeAfterDays, input.legalHold ? 1 : 0,
            input.updatedAt, input.actor.issuer, input.actor.subject);
        await auditOperation(db, input.workspaceId, input.actor, 'privacy.policy.update', input.workspaceId, input.updatedAt);
        return getPolicy(input.workspaceId);
      });
    },
    async planRetention(workspaceId, actor, evaluatedAt, limit) {
      return transaction(() => retentionPlan(workspaceId, actor, evaluatedAt, limit));
    },
    async runRetention(workspaceId, actor, policyVersion, evaluatedAt, limit) {
      return transaction(async () => {
        const plan = await retentionPlan(workspaceId, actor, evaluatedAt, limit);
        if (!plan.configured) throw new PrivacyPolicyError('privacy_policy_required');
        if (plan.legalHold) throw new PrivacyPolicyError('legal_hold');
        if (plan.policyVersion !== policyVersion) throw new RevisionConflictError();
        for (const candidate of plan.candidates) {
          if (candidate.action === 'delete') {
            await db.prepare('UPDATE documents SET deleted_at = ?, published_revision = NULL WHERE workspace_id = ? AND id = ?')
              .run(evaluatedAt, workspaceId, candidate.documentId);
            await db.prepare(`UPDATE shares SET status = 'revoked' WHERE source_workspace_id = ? AND document_id = ?`)
              .run(workspaceId, candidate.documentId);
          } else {
            await db.prepare('DELETE FROM shares WHERE source_workspace_id = ? AND document_id = ?').run(workspaceId, candidate.documentId);
            await db.prepare('DELETE FROM document_presence WHERE workspace_id = ? AND document_id = ?').run(workspaceId, candidate.documentId);
            await db.prepare('DELETE FROM document_comments WHERE workspace_id = ? AND document_id = ?').run(workspaceId, candidate.documentId);
            await db.prepare('DELETE FROM document_grants WHERE workspace_id = ? AND document_id = ?').run(workspaceId, candidate.documentId);
            await db.prepare('DELETE FROM change_log WHERE workspace_id = ? AND document_id = ?').run(workspaceId, candidate.documentId);
            await db.prepare('UPDATE documents SET published_revision = NULL WHERE workspace_id = ? AND id = ?').run(workspaceId, candidate.documentId);
            await db.prepare('DELETE FROM document_revisions WHERE document_id = ?').run(candidate.documentId);
            await db.prepare('DELETE FROM documents WHERE workspace_id = ? AND id = ?').run(workspaceId, candidate.documentId);
            await db.prepare(`DELETE FROM mutation_receipts WHERE workspace_id = ? AND ${db.jsonText('result_json', 'id')} = ?`)
              .run(workspaceId, candidate.documentId);
          }
          await auditOperation(db, workspaceId, actor, `retention.${candidate.action}`, candidate.documentId, evaluatedAt);
        }
        if (plan.candidates.length) await accessChanged(db, workspaceId, evaluatedAt);
        return plan;
      });
    },
    async exportPersonalData(actor, exportedAt) {
      return transaction(async () => {
        const account = await base.getUser(actor);
        if (!account?.registeredAt) throw new AuthorizationError();
        const workspaces = await base.listWorkspaces(actor);
        const result = { formatVersion: 1 as const, exportedAt, account, workspaces };
        if (workspaces.length > 100 || Buffer.byteLength(JSON.stringify(result)) > 1_000_000) throw new Error('Personal export exceeds its bounds.');
        await db.prepare('INSERT INTO account_audit (id, issuer, subject, action, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(crypto.randomUUID(), actor.issuer, actor.subject, 'privacy.export', exportedAt);
        return result;
      });
    },
  };
  return methods;
}
