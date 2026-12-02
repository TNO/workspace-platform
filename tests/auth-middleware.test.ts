import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { test } from 'node:test';
import { requireAccessToken, type AuthenticatedEnvironment } from '../apps/api/src/auth.js';
import { InvalidAccessTokenError } from '../packages/identity/src/index.js';

const principal = { issuer: 'https://identity.example.test/', subject: 'subject-123' };
const verifier = {
  async verify(token: string) {
    if (token !== 'valid-access-token') throw new InvalidAccessTokenError();
    return principal;
  },
};

test('requires a bearer access token and exposes issuer-subject identity to protected routes', async () => {
  const app = new Hono<AuthenticatedEnvironment>()
    .get('/protected', requireAccessToken(verifier), (context) => context.json(context.get('principal')));

  const missing = await app.request('/protected');
  assert.equal(missing.status, 401);
  assert.deepEqual(await missing.json(), { error: { code: 'unauthorized' } });

  const accepted = await app.request('/protected', {
    headers: { authorization: 'Bearer valid-access-token' },
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), principal);
});

test('does not convert JWKS service failures into invalid-token responses', async () => {
  const unavailable = new Hono<AuthenticatedEnvironment>()
    .get('/protected', requireAccessToken({
      async verify() {
        throw new Error('JWKS unavailable');
      },
    }), (context) => context.json(context.get('principal')));
  unavailable.onError((_error, context) => context.text('internal', 500));

  const response = await unavailable.request('/protected', {
    headers: { authorization: 'Bearer some-token' },
  });
  assert.equal(response.status, 500);
});
