import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlDatabase, SqlRow, SqlStatement } from '@workspace-platform/storage-sql/database';

interface TransactionContext {
  depth: number;
  active: boolean;
}

function changesNumber(value: number | bigint): number {
  const changes = Number(value);
  if (!Number.isSafeInteger(changes)) throw new Error('SQLite returned an invalid affected-row count.');
  return changes;
}

function sqliteSql(sql: string): string {
  return sql.replace(/\bstrpos\s*\(/giu, 'instr(');
}

export class SqliteDatabase implements SqlDatabase {
  private readonly transactionContext = new AsyncLocalStorage<TransactionContext>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly database: DatabaseSync) {
    database.exec('PRAGMA foreign_keys = ON');
    database.exec('PRAGMA busy_timeout = 5000');
  }

  prepare(sql: string): SqlStatement {
    return {
      get: (...parameters) => this.get(sql, ...parameters),
      all: (...parameters) => this.all(sql, ...parameters),
      run: (...parameters) => this.run(sql, ...parameters),
    };
  }

  get<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row | undefined> {
    return this.execute(() => this.database.prepare(sqliteSql(sql)).get(...parameters as SQLInputValue[]) as unknown as Row | undefined);
  }

  all<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row[]> {
    return this.execute(() => this.database.prepare(sqliteSql(sql)).all(...parameters as SQLInputValue[]) as unknown as Row[]);
  }

  run(sql: string, ...parameters: unknown[]): Promise<{ changes: number }> {
    return this.execute(() => {
      const result = this.database.prepare(sqliteSql(sql)).run(...parameters as SQLInputValue[]);
      return { changes: changesNumber(result.changes) };
    });
  }

  exec(sql: string): Promise<void> {
    return this.execute(() => this.database.exec(sqliteSql(sql)));
  }

  jsonText(column: string, key: string): string {
    if (!/^[a-z][a-z0-9_]*$/iu.test(column) || !/^[a-z][a-z0-9_]*$/iu.test(key)) {
      throw new Error('JSON field identifiers are invalid.');
    }
    return `json_extract("${column}", '$."${key}"')`;
  }

  tableExists(name: string): Promise<boolean> {
    return this.execute(() => {
      const row = this.database.prepare(
        "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
      ).get(name);
      return !!row;
    });
  }

  async transaction<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.transactionContext.getStore();
    if (current?.active) return this.nestedTransaction(current, operation);
    return this.enqueue(async () => {
      this.database.exec('BEGIN IMMEDIATE');
      const context: TransactionContext = { depth: 0, active: true };
      try {
        const result = await this.transactionContext.run(context, operation);
        this.database.exec('COMMIT');
        return result;
      } catch (error) {
        try {
          this.database.exec('ROLLBACK');
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'SQLite transaction and rollback both failed.', { cause: rollbackError });
        }
        throw error;
      } finally {
        context.active = false;
      }
    });
  }

  close(): Promise<void> {
    return this.execute(() => this.database.close());
  }

  private execute<T>(operation: () => T): Promise<T> {
    if (this.transactionContext.getStore()?.active) {
      try {
        return Promise.resolve(operation());
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return this.enqueue(operation);
  }

  private enqueue<T>(operation: () => T): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async nestedTransaction<T>(
    context: TransactionContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    const savepoint = `nested_${++context.depth}`;
    this.database.exec(`SAVEPOINT ${savepoint}`);
    try {
      const result = await operation();
      this.database.exec(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        this.database.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'SQLite savepoint and rollback both failed.', { cause: rollbackError });
      }
      throw error;
    } finally {
      context.depth--;
    }
  }
}
