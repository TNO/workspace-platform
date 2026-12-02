import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocalProvider } from '../packages/local/src/index.js';

test('exports and imports workspace documents without a network service', () => {
  const storage = new MapStorage();
  const provider = createLocalProvider(storage);
  const data = {
    schemaVersion: 1,
    workspaces: [{
      id: 'workspace-1',
      name: 'Research',
      description: 'A local research workspace',
      version: 7,
      content: { notes: [{ text: 'Offline', tags: ['one', 'two'] }] },
    }],
  };

  provider.import(JSON.stringify(data));
  assert.deepEqual(JSON.parse(provider.export()), data);
  assert.deepEqual(createLocalProvider(storage).read(), data);
});

test('rejects invalid imports without replacing existing data', () => {
  const provider = createLocalProvider(new MapStorage());
  const original = JSON.stringify({ schemaVersion: 1, workspaces: [] });
  provider.import(original);

  assert.throws(() => provider.import(JSON.stringify({ schemaVersion: 1, workspaces: 'invalid' })));
  assert.equal(provider.export(), original);
  assert.throws(() => provider.import(JSON.stringify({ schemaVersion: 99, workspaces: [] })));
  assert.equal(provider.export(), original);
});

test('backs up existing data before importing a replacement', () => {
  const provider = createLocalProvider(new MapStorage());
  const original = JSON.stringify({ schemaVersion: 1, workspaces: [] });
  const replacement = JSON.stringify({
    schemaVersion: 1,
    workspaces: [{ id: 'w', name: 'New', version: 1, content: {} }],
  });
  provider.import(original);

  provider.import(replacement);
  assert.equal(provider.backup(), original);
  assert.equal(provider.export(), replacement);
});

test('migrates version-zero workspace data and retains a copy of the source', () => {
  const provider = createLocalProvider(new MapStorage(), {
    migrations: {
      0: (value) => {
        if (typeof value !== 'object' || value === null || !('name' in value) || typeof value.name !== 'string') {
          throw new Error('Invalid legacy data');
        }
        return {
          schemaVersion: 1,
          workspaces: [{ id: 'legacy', name: value.name, version: 1, content: {} }],
        };
      },
    },
  });
  const legacy = JSON.stringify({ schemaVersion: 0, name: 'Old workspace' });

  provider.import(legacy);
  assert.equal(provider.migrationBackup(), legacy);
  assert.deepEqual(provider.read(), {
    schemaVersion: 1,
    workspaces: [{ id: 'legacy', name: 'Old workspace', version: 1, content: {} }],
  });
});

test('reset preserves a backup and returns an empty workspace', () => {
  const provider = createLocalProvider(new MapStorage());
  const original = JSON.stringify({
    schemaVersion: 1,
    workspaces: [{ id: 'workspace', name: 'Research', version: 1, content: {} }],
  });
  provider.import(original);

  provider.reset();
  assert.equal(provider.backup(), original);
  assert.deepEqual(provider.read(), { schemaVersion: 1, workspaces: [] });
});

class MapStorage {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}
