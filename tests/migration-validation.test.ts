import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createManifest, parseManifest } from '../packages/migration/src/manifest.js';
import type { MigrationState } from '../packages/storage-contract/src/index.js';

test('malformed manifests never include private JSON excerpts in their errors', () => {
  assert.throws(() => parseManifest('{"private":"never-log-this-sensitive-fixture"'), error =>
    error instanceof Error && !error.message.includes('never-log-this-sensitive-fixture'));
});

test('operator manifests reject unknown identities before transactional staging', () => {
  const state: MigrationState = {
    schemaVersion: 12,
    tables: {
      identities: [],
      workspaces: [{
        id: 'source', name: 'Source', description: '', owner_issuer: 'https://identity.example.test/',
        owner_subject: 'missing', version: 1, content_json: '{}', created_at: '2030-01-01T00:00:00.000Z',
        updated_at: '2030-01-01T00:00:00.000Z', directory_listed: 0,
      }],
      memberships: [], documents: [], document_revisions: [], document_comments: [], document_editing_holds: [], document_grants: [], shares: [], audit_log: [], workspace_privacy: [],
    },
  };
  assert.throws(() => createManifest(state), /identity/i);
});

test('operator dry-run rejects duplicate permissions, invalid scalar types and excessive JSON depth', () => {
  const state: MigrationState = {
    schemaVersion: 12,
    tables: {
      identities: [{
        issuer: 'https://identity.example.test/', subject: 'owner', created_at: '2030-01-01T00:00:00.000Z',
        display_name: '', verified_email: null, registered_at: null, last_seen_at: null,
      }],
      workspaces: [{
        id: 'source', name: 'Source', description: '', owner_issuer: 'https://identity.example.test/',
        owner_subject: 'owner', version: 1, content_json: '{}', created_at: '2030-01-01T00:00:00.000Z',
        updated_at: '2030-01-01T00:00:00.000Z', directory_listed: 0,
      }],
      memberships: [{
        workspace_id: 'source', issuer: 'https://identity.example.test/', subject: 'owner',
        role: 'owner', active: 1, created_at: '2030-01-01T00:00:00.000Z',
      }],
      documents: [], document_revisions: [], document_comments: [], document_editing_holds: [], document_grants: [], shares: [], audit_log: [], workspace_privacy: [],
    },
  };
  const duplicate = structuredClone(state);
  duplicate.tables.memberships.push({ ...duplicate.tables.memberships[0] });
  assert.throws(() => createManifest(duplicate), /duplicate/i);
  const invalid = structuredClone(state);
  invalid.tables.workspaces[0].name = null;
  assert.throws(() => createManifest(invalid), /invalid/i);
  state.tables.workspaces[0].content_json = '['.repeat(70) + '0' + ']'.repeat(70);
  assert.throws(() => createManifest(state), /depth/i);
});
