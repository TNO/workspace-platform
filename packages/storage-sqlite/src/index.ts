import { DatabaseSync } from 'node:sqlite';
import { createSqlEngine, type SqlEngineStorage } from '@workspace-platform/storage-sql';
import { SqliteDatabase } from './driver.js';

export {
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  RevisionConflictError,
} from '@workspace-platform/storage-sql';

export function createSqliteStorage(database: DatabaseSync): SqlEngineStorage {
  return createSqlEngine(new SqliteDatabase(database));
}
