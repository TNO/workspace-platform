import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceApi } from '../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

test('a signed-in user creates a managed workspace, imports documents and explicitly grants editing', async () => {
  const owner = { issuer: 'https://tenant.example.test/', subject: 'owner' };
  const editor = { issuer: owner.issuer, subject: 'editor' };
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  const api = createWorkspaceApi({
    storage, cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: { async verify(token) { return token === 'owner' ? owner : editor; } },
  });
  const request = (path: string, actor = 'owner', method = 'GET', body?: unknown) => api.request(path, {
    method, headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await api.request('/api/v1/me')).status, 401);
  const created = await request('/api/v1/workspaces', 'owner', 'POST', { name: 'Research' });
  const workspace = await created.json() as { id: string };
  const me = await (await request('/api/v1/me')).json() as {
    workspaces: Array<{ id: string; role: string }>;
  };
  assert.deepEqual(me.workspaces.map(({ id, role }) => ({ id, role })), [{ id: workspace.id, role: 'owner' }]);
  await storage.setMembership({ workspaceId: workspace.id, actor: owner, member: editor, role: 'editor' });
  const imported = await request(`/api/v1/workspaces/${workspace.id}/collections`, 'owner', 'POST', {
    documents: [{ title: 'First', steps: [] }, { title: 'Second' }],
  });
  assert.equal(imported.status, 201);
  assert.equal(imported.headers.get('cache-control'), 'no-store');
  const documents = await imported.json() as Array<{ id: string; content: unknown }>;
  assert.equal(documents.length, 2);
  assert.deepEqual(documents[0]?.content, { title: 'First', steps: [] });
  assert.deepEqual(await (await request(`/api/v1/workspaces/${workspace.id}/documents`, 'editor')).json(), []);
  const document = documents[0]!;
  await request(`/api/v1/workspaces/${workspace.id}/documents/${document.id}/grants`,
    'owner', 'PUT', { issuer: editor.issuer, subject: editor.subject, permission: 'read', granted: true });
  const readOnly = await (await request(`/api/v1/workspaces/${workspace.id}/documents`, 'editor')).json() as
    Array<{ permission: string }>;
  assert.equal(readOnly[0]?.permission, 'read');
  const grant = await request(`/api/v1/workspaces/${workspace.id}/documents/${document.id}/grants`,
    'owner', 'PUT', { issuer: editor.issuer, subject: editor.subject, permission: 'edit', granted: true });
  assert.equal(grant.status, 204);
  const readable = await (await request(`/api/v1/workspaces/${workspace.id}/documents`, 'editor')).json() as
    Array<{ permission: string }>;
  assert.equal(readable.length, 1);
  assert.equal(readable[0]?.permission, 'edit');
  assert.equal((await request(`/api/v1/workspaces/${workspace.id}/documents/${document.id}`, 'editor',
    'PUT', { expectedRevision: 1, mutationId: 'edit', content: { title: 'Edited' } })).status, 200);
  await storage.grantDocumentAccess({
    workspaceId: workspace.id, documentId: document.id, actor: owner,
    grantee: editor, permission: 'edit', granted: false,
  });
  assert.equal((await request(`/api/v1/workspaces/${workspace.id}/documents/${document.id}`, 'editor',
    'PUT', { expectedRevision: 2, mutationId: 'denied', content: { title: 'Not allowed' } })).status, 403);
  const invalidImport = await request(`/api/v1/workspaces/${workspace.id}/collections`, 'owner', 'POST',
    { documents: Array.from({ length: 101 }, () => ({})) });
  assert.equal(invalidImport.status, 400);
  assert.equal((await storage.listWorkspaceDocuments(workspace.id, owner)).length, 2);
  await storage.setMembership({ workspaceId: workspace.id, actor: owner, member: editor, role: null });
  assert.deepEqual((await (await request('/api/v1/me', 'editor')).json() as {
    workspaces: unknown[];
  }).workspaces, []);
  assert.equal((await request(`/api/v1/workspaces/${workspace.id}/collections`, 'editor', 'POST',
    { documents: [{}] })).status, 404);
  await storage.close();
});
