import type { PoolConfig } from 'pg';
import { createSqlEngine, type SqlEngineStorage } from '@workspace-platform/storage-sql';
import { PostgresDatabase } from './database.js';

export {
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  RevisionConflictError,
} from '@workspace-platform/storage-sql';

export function createPostgresStorage(config: PoolConfig): SqlEngineStorage {
  return createSqlEngine(new PostgresDatabase(config));
}
