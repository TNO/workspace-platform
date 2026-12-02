import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOidcClient } from '../packages/oidc-client/src/index.js';

test('uses PKCE for authorization and keeps access tokens in memory', async () => {
  const storage = new MemoryStorage();
  let destination = '';
  let requestUrl = '';
  let requestBody = '';
  let now = 1_800_000_000_000;
  const client = createOidcClient({
    issuer: 'https://tenant.eu.auth0.com/',
    clientId: 'spa-client',
    authorizationUrl: 'https://tenant.eu.auth0.com/authorize',
    tokenUrl: 'https://tenant.eu.auth0.com/oauth/token',
    redirectUri: 'https://app.example.test/callback',
    audience: 'https://api.example.test',
  }, {
    storage,
    now: () => now,
    navigate: (url) => { destination = url; },
    fetch: async (url, init) => {
      requestUrl = String(url);
      requestBody = String(init?.body);
      return Response.json({
        access_token: 'access-token',
        id_token: 'id-token',
        refresh_token: 'refresh-token',
        token_type: 'Bearer',
        expires_in: 30,
      });
    },
  });

  await client.startLogin();
  const authorization = new URL(destination);
  const state = storage.getItem('oidc:state');
  const verifier = storage.getItem('oidc:code-verifier');
  assert.equal(authorization.searchParams.get('response_type'), 'code');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorization.searchParams.get('state'), state);
  assert.ok(verifier);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier!));
  const expectedChallenge = Buffer.from(digest).toString('base64url');
  assert.equal(authorization.searchParams.get('code_challenge'), expectedChallenge);

  await client.completeAuthorization(`https://app.example.test/callback?code=auth-code&state=${state}`);
  assert.equal(requestUrl, 'https://tenant.eu.auth0.com/oauth/token');
  assert.match(requestBody, /code_verifier=/);
  assert.equal(client.getAccessToken(), 'access-token');
  assert.equal(storage.getItem('access_token'), null);
  assert.equal(storage.getItem('id_token'), null);
  assert.equal(storage.getItem('refresh_token'), null);
  now += 31_000;
  assert.equal(client.getAccessToken(), undefined);
});

test('rejects callback state mismatches without exchanging a code', async () => {
  const storage = new MemoryStorage();
  let requests = 0;
  const client = createOidcClient({
    issuer: 'https://identity.example.test/realms/workspaces',
    clientId: 'spa-client',
    authorizationUrl: 'https://identity.example.test/authorize',
    tokenUrl: 'https://identity.example.test/token',
    redirectUri: 'https://app.example.test/callback',
    audience: 'https://api.example.test',
  }, {
    storage,
    navigate: () => {},
    fetch: async () => {
      requests += 1;
      return Response.json({});
    },
  });

  await client.startLogin();
  await assert.rejects(client.completeAuthorization(
    'https://app.example.test/callback?code=auth-code&state=wrong',
  ));
  assert.equal(requests, 0);
  assert.equal(storage.getItem('oidc:state'), null);
  assert.equal(storage.getItem('oidc:code-verifier'), null);
});

test('permits loopback HTTP callbacks for local testing but rejects remote HTTP callbacks', () => {
  const config = {
    issuer: 'https://tenant.eu.auth0.com/',
    clientId: 'spa-client',
    authorizationUrl: 'https://tenant.eu.auth0.com/authorize',
    tokenUrl: 'https://tenant.eu.auth0.com/oauth/token',
    redirectUri: 'http://127.0.0.1:5176/callback',
    audience: 'https://api.example.test',
  };
  const options = { storage: new MemoryStorage(), navigate: () => {} };
  assert.doesNotThrow(() => createOidcClient(config, options));
  assert.throws(() => createOidcClient({
    ...config, redirectUri: 'http://app.example.test/callback',
  }, options));
});

class MemoryStorage {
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
