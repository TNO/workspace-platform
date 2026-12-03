import { createSqlEngine } from '@workspace-platform/storage-sql';
import type { WorkspaceStorage } from '@workspace-platform/storage-contract';
import {
  AuthorizationError,
  InvitationRejectedError,
  MigrationValidationError,
  MutationReplayError,
  PrivacyPolicyError,
  RevisionConflictError,
} from '@workspace-platform/storage-contract';
import { createD1MigrationStorage } from './migration.js';
import { assertNoLegalHold, createD1PrivacyStorage } from './privacy.js';
import { D1AtomicPreconditionError, D1SqlDatabase, type D1Database, type SqlDatabase } from './sql-database.js';

export {
  AuthorizationError,
  D1SqlDatabase,
  InvitationRejectedError,
  MigrationValidationError,
  MutationReplayError,
  PrivacyPolicyError,
  RevisionConflictError,
  D1AtomicPreconditionError,
};
export type { D1BatchStatement, D1Database, D1PreparedStatement, D1Result } from './sql-database.js';

export function createD1Storage(database: D1Database): WorkspaceStorage {
  const sqlDatabase = new D1SqlDatabase(database);
  const storage = createSqlEngine(sqlDatabase);
  const privacy = createD1PrivacyStorage(sqlDatabase, storage);
  const migration = createD1MigrationStorage(sqlDatabase);
  return {
    ...storage,
    ...privacy,
    ...migration,
    async migrate(targetVersion?: number) {
      await sqlDatabase.ensureBatchGuard();
      await storage.migrate(targetVersion);
    },
    async deleteDocument(input) {
      try {
        await sqlDatabase.transaction(async () => {
          await assertNoLegalHold(sqlDatabase, input.workspaceId);
          await storage.deleteDocument(input);
        });
      } catch (error) {
        if (error instanceof RevisionConflictError) {
          const current = await sqlDatabase.get(
            'SELECT legal_hold FROM workspace_privacy WHERE workspace_id = ?', input.workspaceId,
          );
          if (Number(current?.legal_hold ?? 0) === 1) throw new PrivacyPolicyError('legal_hold');
        }
        throw error;
      }
    },
  };
}

export function asSqlDatabase(database: D1Database): SqlDatabase {
  return new D1SqlDatabase(database);
}
