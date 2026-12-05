import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, test } from 'node:test';
import { Miniflare } from 'miniflare';
import worker, { type WorkerEnv } from '../apps/cloudflare/src/index.js';
import { createD1Storage } from '../packages/storage-d1/src/index.js';

const assets = new Map([
  ['/index.html', '<!doctype html><title>Workspace</title>'],
  ['/assets/app.js', 'export const ready = true;'],
]);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'catalogue-key', alg: 'RS256', use: 'sig' };

let runtime: Miniflare;
let database: WorkerEnv['DB'];
beforeEach(async () => {
  runtime = new Miniflare({ modules: true, script: 'export default { fetch() { return new Response("ok"); } };',
    compatibilityDate: '2025-01-01', d1Databases: { DB: 'worker-fixture' } });
  database = await runtime.getD1Database('DB');
  await createD1Storage(database).migrate();
});
afterEach(async () => { await runtime.dispose(); });

function environment(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    DB: database,
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const body = assets.get(path);
        return body === undefined ? new Response('Not Found', { status: 404 }) : new Response(body, {
          headers: { 'content-type': path.endsWith('.html') ? 'text/html' : 'text/javascript' },
        });
      },
    },
    OIDC_ISSUER: 'https://id.example.test/',
    OIDC_CLIENT_ID: 'client-id',
    OIDC_AUDIENCE: 'workspace-api',
    CURSOR_SECRET: 'example-cursor-secret-at-least-32-bytes',
    ...overrides,
  };
}

function request(path: string, init?: RequestInit): Request {
  return new Request(`https://workspace.example.test${path}`, init);
}

test('Worker serves same-origin assets and navigation but never returns SPA HTML for API misses', async () => {
  const env = environment();
  const asset = await worker.fetch(request('/assets/app.js'), env);
  assert.equal(asset.status, 200);
  assert.match(await asset.text(), /ready/);
  const adminRedirect = await worker.fetch(request('/admin'), env);
  assert.equal(adminRedirect.status, 302);
  assert.equal(adminRedirect.headers.get('location'), 'https://workspace.example.test/admin/');
  for (const path of ['/admin/', '/admin/members', '/consumer/project']) {
    const response = await worker.fetch(request(path), env);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/html/);
  }
  assert.equal((await worker.fetch(request('/assets/missing.js'), env)).status, 404);
  const missingApi = await worker.fetch(request('/api/v1/missing', {
    headers: { 'sec-fetch-mode': 'navigate', accept: 'text/html' },
  }), env);
  assert.equal(missingApi.status, 404);
  assert.match(missingApi.headers.get('content-type') ?? '', /application\/json/);
  assert.deepEqual(await missingApi.json(), { error: { code: 'not_found' } });
  const encodedApi = await worker.fetch(request('/api%2Fv1%2Fmissing'), env);
  assert.equal(encodedApi.status, 404);
  assert.match(encodedApi.headers.get('content-type') ?? '', /application\/json/);
  const protectedApi = await worker.fetch(request('/api/v1/workspaces', {
    headers: { authorization: 'Bearer invalid' },
  }), env);
  assert.equal(protectedApi.status, 401);
});

test('Worker authorizes immutable catalogue reads and writes through OIDC', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ keys: [jwk] });
  try {
    const owner = { issuer: 'https://id.example.test/', subject: 'catalogue-owner' };
    const member = { issuer: owner.issuer, subject: 'catalogue-member' };
    const storage = createD1Storage(database);
    await storage.createWorkspace({ id: 'catalogue-worker', name: 'Catalogue', owner });
    await storage.setMembership({ workspaceId: 'catalogue-worker', actor: owner, member, role: 'member' });
    const makeToken = (subject: string) => {
      const now = Math.floor(Date.now() / 1000);
      const unsigned = [
        Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'catalogue-key' })).toString('base64url'),
        Buffer.from(JSON.stringify({
          iss: owner.issuer, aud: 'workspace-api', sub: subject, scope: 'workspace:read',
          iat: now, exp: now + 60,
        })).toString('base64url'),
      ].join('.');
      return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(privateKey).toString('base64url')}`;
    };
    const env = environment({ OIDC_JWKS_URL: 'https://id.example.test/jwks' });
    const call = (subject: string, method: 'GET' | 'PUT', body?: object, query = '') => worker.fetch(
      request(`/api/v1/instance/catalogue${query}`, {
        method,
        headers: {
          authorization: `Bearer ${makeToken(subject)}`,
          'content-type': 'application/json',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    );

    const missing = await call(owner.subject, 'GET');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('cache-control'), 'no-store');
    const published = await call(owner.subject, 'PUT', {
      expectedVersion: null, catalogueVersion: 'catalogue-worker-1', content: { taxonomy: { cast: [] } },
    });
    assert.equal(published.status, 201);
    assert.equal(published.headers.get('cache-control'), 'no-store');
    const publishedValue = await published.json() as { catalogueVersion: string; createdAt: string };
    assert.equal(publishedValue.catalogueVersion, 'catalogue-worker-1');
    assert.ok(Number.isFinite(Date.parse(publishedValue.createdAt)));
    const read = await call(member.subject, 'GET', undefined, '?version=catalogue-worker-1');
    assert.equal(read.status, 200);
    assert.equal((await read.json() as { catalogueVersion: string }).catalogueVersion, 'catalogue-worker-1');
    const forbidden = await call(member.subject, 'PUT', {
      expectedVersion: 'catalogue-worker-1', catalogueVersion: 'catalogue-worker-2', content: {},
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.headers.get('cache-control'), 'no-store');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Worker exposes only public OIDC/UI config and fails closed on invalid security settings', async () => {
  await createD1Storage(database).recordAdministrationConfiguration(
    [{ issuer: 'https://id.example.test/', subject: 'administrator' }], 'authenticated',
    new Date().toISOString(), 'os-uid:test');
  const env = environment({
    PRIVACY_OPERATORS_JSON: JSON.stringify([{ issuer: 'https://id.example.test/', subject: 'operator' }]),
    PLATFORM_ADMIN_SUBJECTS: '["administrator"]',
    UI_LOCALE: 'nl-NL',
    UI_MESSAGES_JSON: '{"greeting":"Hallo"}',
  });
  const response = await worker.fetch(request('/api/v1/config'), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    configured: true,
    issuer: 'https://id.example.test/',
    clientId: 'client-id',
    audience: 'workspace-api',
    profileSyncEnabled: true,
    locale: 'nl-NL',
    messages: { greeting: 'Hallo' },
  });
  for (const overrides of [
    { PLATFORM_ADMIN_SUBJECTS: '[" administrator "]' },
    { PLATFORM_ADMIN_SUBJECTS: 'invalid' },
    { PRIVACY_OPERATORS_JSON: '["administrator"]' },
    { UI_MESSAGES_JSON: '{"bad":42}' },
    { UI_MESSAGES_JSON: JSON.stringify({ text: 'a'.repeat(65_536) }) },
    { OIDC_ISSUER: 'http://id.example.test/' },
    { CURSOR_SECRET: 'short' },
    { WORKSPACE_CREATION_POLICY: 'implicit' },
  ]) {
    const failed = await worker.fetch(request('/api/v1/config'), environment(overrides));
    assert.equal(failed.status, 503);
    assert.deepEqual(await failed.json(), { error: { code: 'configuration_error' } });
  }
  const unavailable = await worker.fetch(request('/api/v1/config'), environment({ DB: {} as WorkerEnv['DB'] }));
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: { code: 'storage_unavailable' } });
});
