export type SqlRow = Record<string, string | number | null>;

export interface SqlStatement {
  get<Row extends SqlRow = SqlRow>(...parameters: unknown[]): Promise<Row | undefined>;
  all<Row extends SqlRow = SqlRow>(...parameters: unknown[]): Promise<Row[]>;
  run(...parameters: unknown[]): Promise<{ changes: number }>;
}

export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  get<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row | undefined>;
  all<Row extends SqlRow = SqlRow>(sql: string, ...parameters: unknown[]): Promise<Row[]>;
  run(sql: string, ...parameters: unknown[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
  jsonText(column: string, key: string): string;
  tableExists(name: string): Promise<boolean>;
  transaction<T>(operation: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
