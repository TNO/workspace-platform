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
  import(data: string): void;
  export(): string;
  backup(): string | null;
  migrationBackup(): string | null;
  reset(): void;
}
