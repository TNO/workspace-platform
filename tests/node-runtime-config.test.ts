import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePrivacyOperators, parseUiConfig } from '../apps/api/src/runtime-config.js';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('Node startup rejects surrounding whitespace in administrator subjects like the Worker', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'workspace-node-config-'));
  try {
    const result = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'),
      fileURLToPath(new URL('../apps/api/src/server.ts', import.meta.url))], {
      encoding: 'utf8', timeout: 15_000, cwd: directory,
      env: {
        ...process.env, DATABASE_PROVIDER: 'sqlite', DATABASE_PATH: join(directory, 'configuration.sqlite'),
        AUTH0_DOMAIN: 'identity.example.test',
        OIDC_ISSUER: 'https://identity.example.test/', OIDC_CLIENT_ID: 'fixture', OIDC_AUDIENCE: 'fixture-api',
        OIDC_JWKS_URL: 'https://identity.example.test/jwks', OIDC_USERINFO_URL: 'https://identity.example.test/userinfo',
        PLATFORM_ADMIN_SUBJECTS: '[" administrator "]', PRIVACY_OPERATORS_JSON: '[]',
        UI_LOCALE: 'en', UI_MESSAGES_JSON: '{}', WORKSPACE_CREATION_POLICY: 'authenticated',
      },
    });
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.match(result.stderr, /PLATFORM_ADMIN_SUBJECTS must be a JSON array of account IDs/);
  } finally { await rm(directory, { recursive: true }); }
});

test('privacy operators default to none and require complete explicit identities', () => {
  assert.deepEqual(parsePrivacyOperators(), []);
  const identity = { issuer: 'https://identity.example.test/', subject: 'privacy-operator' };
  assert.deepEqual(parsePrivacyOperators(JSON.stringify([identity])), [identity]);
  for (const value of ['invalid', '{}', '["privacy-operator"]', '[{"issuer":"issuer"}]',
    '[{"issuer":"issuer","subject":" "}]', '[{"issuer":"issuer","subject":"x","extra":true}]']) {
    assert.throws(() => parsePrivacyOperators(value), /PRIVACY_OPERATORS_JSON/);
  }
});

test('UI configuration validates locale and public message dictionary bounds', () => {
  assert.deepEqual(parseUiConfig(), { locale: 'en', messages: {} });
  assert.deepEqual(parseUiConfig('nl-NL', '{"greeting":"Hallo"}'),
    { locale: 'nl-NL', messages: { greeting: 'Hallo' } });
  for (const locale of ['', 'not a locale', 'x'.repeat(65)]) {
    assert.throws(() => parseUiConfig(locale), /UI_LOCALE/);
  }
  for (const messages of ['bad', 'null', '[]', '{"message":1}', JSON.stringify({ message: 'é'.repeat(32768) })]) {
    assert.throws(() => parseUiConfig('en', messages), /UI_MESSAGES_JSON/);
  }
});
