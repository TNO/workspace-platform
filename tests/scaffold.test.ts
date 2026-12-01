import assert from 'node:assert/strict';
import { test } from 'node:test';
import { app } from '../apps/api/src/app.js';

test('health endpoint responds with JSON', async () => {
  const response = await app.request('/api/v1/health');

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok' });
});

test('unknown API routes return a JSON 404', async () => {
  const response = await app.request('/api/v1/missing');

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: { code: 'not_found' } });
});
