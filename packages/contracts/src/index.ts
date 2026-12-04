export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface Document {
  id: string;
  title: string;
  content: JsonValue;
}

export interface Workspace {
  id: string;
  name: string;
  description?: string;
  version: number;
  content: JsonValue;
}

export interface WorkspaceData {
  schemaVersion: 1;
  workspaces: Workspace[];
}

export interface LocalProvider {
  read(): WorkspaceData;
  /** Save a current-schema snapshot; existing legacy data must first be migrated by read or import. */
  write(data: WorkspaceData): void;
  import(data: string): void;
  export(): string;
  backup(): string | null;
  migrationBackup(): string | null;
  reset(): void;
}
