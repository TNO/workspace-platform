import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceApi } from '../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

test('presence expires and does not change document authorization or revision conflicts', async () => {
  const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
  const editor = { issuer: owner.issuer, subject: 'editor' };
  const member = { issuer: owner.issuer, subject: 'member' };
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'workspace', name: 'Workspace', owner });
  await storage.setMembership({ workspaceId: 'workspace', actor: owner, member: editor, role: 'editor' });
  await storage.setMembership({ workspaceId: 'workspace', actor: owner, member, role: 'member' });
  await storage.saveDocument({
    workspaceId: 'workspace', documentId: 'document', actor: owner,
    mutationId: 'initial', expectedRevision: null, content: { value: 'initial' },
  });
  await storage.grantDocumentAccess({
    workspaceId: 'workspace', documentId: 'document', actor: owner,
    grantee: editor, permission: 'edit', granted: true,
  });
  let time = '2030-01-01T00:00:00.000Z';
  const principals = new Map([['owner', owner], ['editor', editor], ['member', member]]);
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    now: () => time,
    verifier: {
      async verify(token) {
        const principal = principals.get(token);
        if (!principal) throw new Error('test token rejected');
        return principal;
      },
    },
  });
  const presence = '/api/v1/workspaces/workspace/documents/document/presence';
  const request = (path: string, actor: string, method = 'GET', body?: unknown) => api.request(path, {
    method,
    headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  assert.equal((await request(presence, 'editor', 'POST')).status, 204);
  assert.equal((await request(presence, 'member', 'GET')).status, 404);
  assert.equal((await request(presence, 'member', 'POST')).status, 404);
  const active = await (await request(presence, 'owner')).json() as Array<{ subject: string }>;
  assert.deepEqual(active.map(({ subject }) => subject), ['editor']);
  const document = '/api/v1/workspaces/workspace/documents/document';
  assert.equal((await request(`${document}/grants`, 'owner', 'PUT', {
    ...member, permission: 'read', granted: true,
  })).status, 204);
  assert.equal((await request(presence, 'member')).status, 200);
  assert.equal((await request(presence, 'member', 'POST')).status, 403);
  assert.equal((await request(document, 'member', 'PUT', {
    mutationId: 'read-only', expectedRevision: 1, content: { value: 'not allowed' },
  })).status, 403);

  assert.equal((await request('/api/v1/workspaces/workspace/documents/document', 'owner', 'PUT', {
    mutationId: 'next', expectedRevision: 1, content: { value: 'newer' },
  })).status, 200);
  assert.equal((await request('/api/v1/workspaces/workspace/documents/document', 'editor', 'PUT', {
    mutationId: 'conflict', expectedRevision: 1, content: { value: 'older' },
  })).status, 409);
  assert.deepEqual((await (await request(`${document}?visibility=draft`, 'owner')).json() as {
    content: unknown;
  }).content, { value: 'newer' });

  await storage.grantDocumentAccess({
    workspaceId: 'workspace', documentId: 'document', actor: owner,
    grantee: editor, permission: 'edit', granted: false,
  });
  assert.deepEqual(await (await request(presence, 'owner')).json(), []);
  assert.equal((await request(presence, 'editor', 'POST')).status, 404);
  await storage.grantDocumentAccess({
    workspaceId: 'workspace', documentId: 'document', actor: owner,
    grantee: editor, permission: 'edit', granted: true,
  });
  assert.equal((await request(presence, 'editor', 'POST')).status, 204);
  time = '2030-01-01T00:00:59.999Z';
  assert.equal((await (await request(presence, 'owner')).json() as unknown[]).length, 1);
  time = '2030-01-01T00:01:00.000Z';
  assert.deepEqual(await (await request(presence, 'owner')).json(), []);
  assert.equal((await request(document, 'editor', 'PUT', {
    mutationId: 'after-expiry', expectedRevision: 2, content: { value: 'saved without presence' },
  })).status, 200);
  await storage.close();
});
