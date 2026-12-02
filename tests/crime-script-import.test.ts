import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crimeScriptImportAdapter } from '../apps/demo/src/crime-script-import.js';
import { createLocalProvider } from '../packages/local/src/index.js';

test('preserves a complete schema-version-3 crime-script model in the local workspace', () => {
  const provider = createLocalProvider(new MapStorage(), { importAdapters: [crimeScriptImportAdapter] });
  const model = {
    schemaVersion: 3,
    version: 1,
    lastUpdate: 1791301039662,
    crimeScripts: [{
      id: 'example',
      label: 'Example script',
      stages: [{
        id: 'stage',
        label: 'Stage',
        variants: [{
          id: 'variant',
          label: 'Variant',
          activities: [{
            id: 'activity',
            label: 'Activity',
            observableTraces: ['A generic record'],
            relatedScriptIds: ['another-example'],
          }],
          measures: [],
          opportunities: [],
          indicators: [],
          conditions: [],
        }],
      }],
    }],
    cast: [{ id: 'role', label: 'Role' }],
    attributes: [],
    locations: [],
    geoLocations: [],
    products: [],
    transports: [],
    partners: [],
    starterBundle: { id: 'bundle', version: '1.0', locale: 'en' },
  };
  const raw = JSON.stringify(model);

  provider.import(raw);

  assert.deepEqual(provider.read().workspaces[0].content, model);
  assert.equal(provider.migrationBackup(), raw);
  assert.deepEqual(JSON.parse(provider.export()).workspaces[0].content, model);
});

test('leaves stored workspace data untouched if a crime-script import is invalid', () => {
  const provider = createLocalProvider(new MapStorage(), { importAdapters: [crimeScriptImportAdapter] });
  const original = JSON.stringify({ schemaVersion: 1, workspaces: [] });
  provider.import(original);

  assert.throws(() => provider.import(JSON.stringify({ schemaVersion: 3, crimeScripts: [] })));
  assert.equal(provider.export(), original);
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
