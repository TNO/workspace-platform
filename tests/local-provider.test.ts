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

test('ordinary writes persist edits without replacing the import backup', () => {
  const provider = createLocalProvider(new MapStorage());
  const initial = { schemaVersion: 1 as const, workspaces: [] };
  const imported = {
    schemaVersion: 1 as const,
    workspaces: [{ id: 'w', name: 'Research', version: 1, content: { notes: 'Initial' } }],
  };
  const edited = {
    ...imported,
    workspaces: [{ ...imported.workspaces[0], content: { notes: 'Edited' } }],
  };
  provider.import(JSON.stringify(initial));
  provider.import(JSON.stringify(imported));

  provider.write(edited);

  assert.deepEqual(provider.read(), edited);
  assert.equal(provider.backup(), JSON.stringify(initial));
});

test('ordinary writes reject invalid JSON numbers without changing stored data', () => {
  const provider = createLocalProvider(new MapStorage());
  const original = {
    schemaVersion: 1 as const,
    workspaces: [{ id: 'w', name: 'Research', version: 1, content: { value: 1 } }],
  };
  provider.write(original);

  assert.throws(() => provider.write({
    ...original,
    workspaces: [{ ...original.workspaces[0], content: { value: Number.POSITIVE_INFINITY } }],
  }));
  assert.deepEqual(provider.read(), original);
});

test('ordinary writes reject non-JSON content instead of silently dropping it', () => {
  const provider = createLocalProvider(new MapStorage());
  const original = {
    schemaVersion: 1 as const,
    workspaces: [{ id: 'w', name: 'Research', version: 1, content: { value: 1 } }],
  };
  provider.write(original);
  const invalid = JSON.parse(JSON.stringify(original));
  invalid.workspaces[0].content.missing = undefined;

  assert.throws(() => provider.write(invalid));
  assert.deepEqual(provider.read(), original);
});

test('ordinary writes reject non-JSON objects instead of converting them', () => {
  const provider = createLocalProvider(new MapStorage());
  const original = {
    schemaVersion: 1 as const,
    workspaces: [{ id: 'w', name: 'Research', version: 1, content: { value: 1 } }],
  };
  provider.write(original);
  const invalid = JSON.parse(JSON.stringify(original));
  invalid.workspaces[0].content.value = new Date('2026-01-01T00:00:00.000Z');

  assert.throws(() => provider.write(invalid));
  assert.deepEqual(provider.read(), original);
});

test('ordinary writes reject invalid workspace envelopes without changing stored data', () => {
  const provider = createLocalProvider(new MapStorage());
  const original = { schemaVersion: 1 as const, workspaces: [] };
  provider.write(original);

  assert.throws(() => provider.write(JSON.parse('{"schemaVersion":1,"workspaces":"invalid"}')));
  assert.deepEqual(provider.read(), original);
});

test('ordinary writes do not replace unread legacy or corrupt stored data', () => {
  for (const previous of ['{"schemaVersion":0,"name":"Old"}', '{invalid']) {
    const storage = new MapStorage();
    storage.setItem('workspace-platform:data', previous);
    const provider = createLocalProvider(storage);

    assert.throws(() => provider.write({ schemaVersion: 1, workspaces: [] }));
    assert.equal(storage.getItem('workspace-platform:data'), previous);
  }
});

test('ordinary writes work after read migrates stored data and preserves its backup', () => {
  const storage = new MapStorage();
  const legacy = '{"schemaVersion":0,"name":"Old"}';
  storage.setItem('workspace-platform:data', legacy);
  const provider = createLocalProvider(storage, {
    migrations: {
      0: () => ({ schemaVersion: 1, workspaces: [{ id: 'w', name: 'Old', version: 1, content: {} }] }),
    },
  });

  const data = provider.read();
  data.workspaces[0].name = 'Updated';
  provider.write(data);

  assert.equal(provider.read().workspaces[0].name, 'Updated');
  assert.equal(provider.migrationBackup(), legacy);
});

test('ordinary writes propagate storage failures without changing existing data', () => {
  const storage = new MapStorage();
  const provider = createLocalProvider(storage);
  const original = { schemaVersion: 1 as const, workspaces: [] };
  provider.write(original);
  storage.setItem = () => { throw new Error('Storage full'); };

  assert.throws(() => provider.write(original), /Storage full/);
  assert.deepEqual(provider.read(), original);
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
  provider.write({
    schemaVersion: 1,
    workspaces: [{ id: 'legacy', name: 'Edited', version: 2, content: {} }],
  });
  assert.equal(provider.migrationBackup(), legacy);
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
