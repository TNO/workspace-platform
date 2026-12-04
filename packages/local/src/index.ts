import type { LocalProvider, Workspace, WorkspaceData } from '@workspace-platform/contracts';

const DATA_KEY = 'workspace-platform:data';
const BACKUP_KEY = 'workspace-platform:backup';
const MIGRATION_BACKUP_KEY = 'workspace-platform:migration-backup';

export type Migrations = Readonly<Record<number, (data: unknown) => unknown>>;

export interface ImportAdapter {
  sourceVersion: number;
  matches(data: unknown): boolean;
  migrate(data: unknown): unknown;
}

export interface LocalProviderOptions {
  migrations?: Migrations;
  importAdapters?: readonly ImportAdapter[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isWorkspace(value: unknown): value is Workspace {
  return isRecord(value) && typeof value.id === 'string' && value.id.length > 0
    && typeof value.name === 'string'
    && (value.description === undefined || typeof value.description === 'string')
    && typeof value.version === 'number' && Number.isInteger(value.version) && value.version > 0
    && Object.hasOwn(value, 'content');
}

function parseData(data: string, migrations: Migrations): { value: WorkspaceData; migrated: boolean } {
  let value: unknown = JSON.parse(data);
  let migrated = false;
  while (isRecord(value) && typeof value.schemaVersion === 'number' && Number.isInteger(value.schemaVersion)
    && value.schemaVersion >= 0 && value.schemaVersion < 1) {
    const version = value.schemaVersion;
    const migrate = migrations[version];
    if (!migrate) {
      throw new Error(`No migration for workspace data version ${version}`);
    }
    value = migrate(value);
    if (!isRecord(value) || value.schemaVersion !== version + 1) {
      throw new Error(`Invalid migration result for workspace data version ${version}`);
    }
    migrated = true;
  }
  // Migration results must also be representable as JSON.
  value = JSON.parse(JSON.stringify(value));
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.workspaces)
    || !value.workspaces.every(isWorkspace)
    || new Set(value.workspaces.map((workspace: Workspace) => workspace.id)).size !== value.workspaces.length) {
    throw new Error('Invalid workspace data');
  }
  return { value: { ...value, schemaVersion: 1, workspaces: value.workspaces }, migrated };
}

export function createLocalProvider(
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
  options: LocalProviderOptions = {},
): LocalProvider {
  const { migrations = {}, importAdapters = [] } = options;

  const read = (): WorkspaceData => {
    const data = storage.getItem(DATA_KEY);
    if (data === null) return { schemaVersion: 1, workspaces: [] };
    const { value, migrated } = parseData(data, migrations);
    if (migrated) {
      storage.setItem(MIGRATION_BACKUP_KEY, data);
      storage.setItem(DATA_KEY, JSON.stringify(value));
    }
    return value;
  };

  return {
    read,
    write(data) {
      const serialized = JSON.stringify(data, function (this: object, key, value: unknown) {
        const source: unknown = Reflect.get(this, key);
        const optionalDescription = key === 'description' && value === undefined
          && data.workspaces.some(workspace => workspace === this);
        if ((!optionalDescription && value === undefined)
          || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint'
          || (typeof value === 'number' && !Number.isFinite(value))
          || (source !== null && typeof source === 'object'
            && (typeof Reflect.get(source, 'toJSON') === 'function'
              || (!Array.isArray(source) && Object.getPrototypeOf(source) !== Object.prototype
                && Object.getPrototypeOf(source) !== null)))) throw new Error('Invalid workspace data');
        return value;
      });
      const { value } = parseData(serialized, {});
      const previous = storage.getItem(DATA_KEY);
      if (previous !== null) parseData(previous, {});
      storage.setItem(DATA_KEY, JSON.stringify(value));
    },
    import(data) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        throw new Error('Invalid workspace data');
      }
      const sourceVersion = isRecord(parsed) ? parsed.schemaVersion : undefined;
      const adapter = typeof sourceVersion === 'number'
        ? importAdapters.find((candidate) =>
          candidate.sourceVersion === sourceVersion && candidate.matches(parsed))
        : undefined;
      const input = adapter ? JSON.stringify(adapter.migrate(parsed)) : data;
      const { value, migrated } = parseData(input, migrations);
      const previous = storage.getItem(DATA_KEY);
      if (previous !== null) {
        storage.setItem(BACKUP_KEY, previous);
      }
      if (migrated || adapter) {
        storage.setItem(MIGRATION_BACKUP_KEY, data);
      }
      storage.setItem(DATA_KEY, JSON.stringify(value));
    },
    export: () => JSON.stringify(read()),
    backup: () => storage.getItem(BACKUP_KEY),
    migrationBackup: () => storage.getItem(MIGRATION_BACKUP_KEY),
    reset() {
      const previous = storage.getItem(DATA_KEY);
      if (previous !== null) {
        storage.setItem(BACKUP_KEY, previous);
      }
      storage.removeItem(DATA_KEY);
    },
  };
}
