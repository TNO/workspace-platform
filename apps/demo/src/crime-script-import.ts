import type { ImportAdapter } from '@workspace-platform/local';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCrimeScriptModel(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.schemaVersion === 3 && Array.isArray(value.crimeScripts)
    && Array.isArray(value.cast) && Array.isArray(value.attributes)
    && Array.isArray(value.locations) && Array.isArray(value.geoLocations)
    && Array.isArray(value.products) && Array.isArray(value.transports)
    && Array.isArray(value.partners);
}

export const crimeScriptImportAdapter: ImportAdapter = {
  sourceVersion: 3,
  matches: isCrimeScriptModel,
  migrate(value) {
    if (!isCrimeScriptModel(value)) {
      throw new Error('Invalid crime-script model');
    }
    return {
      schemaVersion: 1,
      workspaces: [{
        id: 'crime-scripts',
        name: 'Crime scripts',
        description: 'Imported crime-script collection.',
        version: 1,
        content: value,
      }],
    };
  },
};
