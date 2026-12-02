import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { createAccessTokenVerifier, createOidcProfileResolver } from '../packages/identity/src/index.js';

const now = 1_800_000_000;
const auth0Issuer = 'https://tenant.eu.auth0.com/';
const keycloakIssuer = 'https://identity.example.test/realms/workspaces';
const audience = 'https://api.example.test';
const jwksUrl = 'https://identity.example.test/trusted-keys';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fixture-key', alg: 'RS256', use: 'sig' };

function fixtureFetch() {
  const requested: string[] = [];
  return {
    requested,
    fetch: async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return Response.json({ keys: [jwk] });
    },
  };
}

async function token(issuer: string, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const protectedHeader = { alg: 'RS256', kid: 'fixture-key', ...header };
  const payload = {
    scope: 'workspace:read',
    iss: issuer,
    aud: audience,
    sub: 'subject-123',
    iat: now,
    exp: now + 60,
    ...claims,
  };
  const signingInput = [
    Buffer.from(JSON.stringify(protectedHeader)).toString('base64url'),
    Buffer.from(JSON.stringify(payload)).toString('base64url'),
  ].join('.');
  const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

test('accepts configured Auth0 EU and Keycloak access-token fixtures', async () => {
  for (const issuer of [auth0Issuer, keycloakIssuer]) {
    const fetcher = fixtureFetch();
    const verifier = createAccessTokenVerifier(
      { issuer, audience, jwksUrl },
      { fetch: fetcher.fetch, now: () => now * 1000 },
    );
    const principal = await verifier.verify(await token(issuer));
    assert.deepEqual(principal, { issuer, subject: 'subject-123' });
    assert.deepEqual(fetcher.requested, [jwksUrl]);
  }
});

test('exposes email for invitation acceptance only when the access-token claim is verified', async () => {
  const verifier = createAccessTokenVerifier(
    { issuer: auth0Issuer, audience, jwksUrl },
    { fetch: fixtureFetch().fetch, now: () => now * 1000 },
  );
  assert.deepEqual(await verifier.verify(await token(auth0Issuer, {
    email: 'person@example.test',
    email_verified: true,
  })), {
    issuer: auth0Issuer,
    subject: 'subject-123',
    verifiedEmail: 'person@example.test',
  });
  assert.deepEqual(await verifier.verify(await token(auth0Issuer, {
    email: 'person@example.test',
    email_verified: false,
  })), { issuer: auth0Issuer, subject: 'subject-123' });
});

test('loads profile fields from the configured UserInfo endpoint and binds them to the verified account', async () => {
  const principal = { issuer: auth0Issuer, subject: 'subject-123' };
  let response = { sub: principal.subject, name: ' Example member ', email: 'member@example.test', email_verified: true };
  let requests = 0;
  const resolveProfile = createOidcProfileResolver({ issuer: auth0Issuer, userInfoUrl: `${auth0Issuer}userinfo` }, {
    fetch: async (url, options) => {
      requests++;
      assert.equal(String(url), `${auth0Issuer}userinfo`);
      assert.equal(new Headers(options?.headers).get('authorization'), 'Bearer access-token');
      assert.equal(options?.redirect, 'error');
      return Response.json(response);
    },
  });
  assert.deepEqual(await resolveProfile('access-token', principal), {
    displayName: 'Example member', verifiedEmail: 'member@example.test',
  });
  response.email_verified = false;
  assert.deepEqual(await resolveProfile('access-token', principal), { displayName: 'Example member' });
  response = { ...response, sub: 'another-account' };
  await assert.rejects(resolveProfile('access-token', principal), /subject does not match/);
  const before = requests;
  await assert.rejects(resolveProfile('access-token', { ...principal, issuer: 'https://other.example/' }), /issuer does not match/);
  assert.equal(requests, before);
});

test('surfaces UserInfo service failures and rejects oversized profile responses', async () => {
  const config = { issuer: auth0Issuer, userInfoUrl: `${auth0Issuer}userinfo` };
  const principal = { issuer: auth0Issuer, subject: 'subject-123' };
  const unavailable = createOidcProfileResolver(config, { fetch: async () => new Response(null, { status: 503 }) });
  await assert.rejects(unavailable('access-token', principal), /status 503/);
  const oversized = createOidcProfileResolver(config, { fetch: async () => Response.json({ sub: principal.subject, name: 'x'.repeat(70_000) }) });
  await assert.rejects(oversized('access-token', principal), /size limit/);
});

test('rejects invalid issuer, audience, expiry, and not-before claims', async () => {
  const verifier = createAccessTokenVerifier(
    { issuer: auth0Issuer, audience, jwksUrl },
    { fetch: fixtureFetch().fetch, now: () => now * 1000 },
  );

  await assert.rejects(verifier.verify(await token('https://wrong.example/')));
  await assert.rejects(verifier.verify(await token(auth0Issuer, { aud: 'client-id' })));
  await assert.rejects(verifier.verify(await token(auth0Issuer, { exp: now - 60 })));
  await assert.rejects(verifier.verify(await token(auth0Issuer, { nbf: now + 60 })));
});

test('uses only configured JWKS URL, rejects ID-token audiences, and bounds the JWKS cache', async () => {
  const fetcher = fixtureFetch();
  const verifier = createAccessTokenVerifier(
    { issuer: auth0Issuer, audience, jwksUrl },
    { fetch: fetcher.fetch, now: () => now * 1000 },
  );
  const first = await token(auth0Issuer, {}, { jku: 'https://attacker.example/jwks' });
  const second = await token(auth0Issuer);

  await verifier.verify(first);
  await verifier.verify(second);
  assert.deepEqual(fetcher.requested, [jwksUrl]);
  await assert.rejects(verifier.verify(await token(auth0Issuer, { aud: 'client-id', nonce: 'client-nonce' })));
  await assert.rejects(verifier.verify(await token(auth0Issuer, { scope: undefined })));
});
