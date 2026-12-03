import { randomUUID } from 'node:crypto';
import { AuthorizationError, type AdministrationScope, type IdentityKey } from '@workspace-platform/storage-contract';
import type { SqlDatabase } from './database.js';

export type OperationsSql = Pick<SqlDatabase, 'prepare' | 'jsonText'>;
export type Transaction = SqlDatabase['transaction'];
export type SqlValue = string | number | null;

export async function requireAdministrator(db: OperationsSql, workspaceId: string, scope: AdministrationScope): Promise<void> {
  if (!await db.prepare('SELECT id FROM workspaces WHERE id = ?').get(workspaceId)) throw new AuthorizationError();
  if (scope.platformAdministrator) return;
  const member = await db.prepare(`SELECT role FROM memberships WHERE workspace_id = ?
    AND issuer = ? AND subject = ? AND active = 1`).get(workspaceId, scope.actor.issuer, scope.actor.subject);
  if (member?.role !== 'owner' && member?.role !== 'admin') throw new AuthorizationError();
}

export async function auditOperation(db: OperationsSql, workspaceId: string, actor: IdentityKey, action: string, entityId: string, at: string): Promise<void> {
  await db.prepare(`INSERT INTO audit_log
    (id, workspace_id, actor_issuer, actor_subject, action, entity_id, outcome, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'success', ?)`).run(randomUUID(), workspaceId, actor.issuer, actor.subject, action, entityId, at);
}

export async function accessChanged(db: OperationsSql, workspaceId: string, at: string): Promise<void> {
  await db.prepare(`INSERT INTO change_log (workspace_id, document_id, revision, kind, created_at)
    VALUES (?, NULL, NULL, 'access', ?)`).run(workspaceId, at);
}
