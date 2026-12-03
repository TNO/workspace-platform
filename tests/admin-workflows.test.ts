import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceApi } from '../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

const issuer = 'https://identity.example.test/';

test('invitation administration is scoped and never returns invitation secrets or email hashes', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  const api = createWorkspaceApi({
    storage, cursorSecret: 'admin-workflow-fixture-at-least-thirty-two-bytes',
    verifier: { async verify(subject) { return { issuer, subject }; } },
  });
  const request = (path: string, subject = 'owner', method = 'GET', body?: unknown) => api.request(`/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${subject}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const workspace = await (await request('/workspaces', 'owner', 'POST', { name: 'Invitations' })).json() as { id: string };
    await request('/workspaces', 'outsider', 'POST', { name: 'Other workspace' });
    const invitation = await (await request(`/workspaces/${workspace.id}/invitations`, 'owner', 'POST', {
      email: 'invited@example.test', role: 'editor',
    })).json() as { id: string; token: string };
    const list = `/admin/workspaces/${workspace.id}/invitations`;
    const response = await request(list);
    assert.equal(response.status, 200);
    const page = await response.json() as { items: Array<{ id: string }>; total: number };
    assert.equal(page.total, 1);
    assert.equal(page.items[0]?.id, invitation.id);
    assert.equal(JSON.stringify(page).includes(invitation.token), false);
    assert.equal(JSON.stringify(page).includes('invited@example.test'), false);
    assert.equal(JSON.stringify(page).includes('hash'), false);
    assert.equal((await request(list, 'outsider')).status, 403);
    assert.equal((await request(`${list}?limit=101`)).status, 400);
    assert.equal((await request(`${list}/${invitation.id}/revoke`, 'outsider', 'POST')).status, 403);
    assert.equal((await request(`${list}/${invitation.id}/revoke`, 'owner', 'POST')).status, 204);
  } finally {
    await storage.close();
  }
});
