import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceApi } from '../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

const owner = { issuer: 'https://identity.example.test/', subject: 'owner' };
const admin = { issuer: 'https://identity.example.test/', subject: 'admin' };
const editor = { issuer: 'https://identity.example.test/', subject: 'editor' };
const member = { issuer: 'https://identity.example.test/', subject: 'member' };
const invited = {
  issuer: 'https://identity.example.test/',
  subject: 'invited',
  verifiedEmail: 'invitee@example.test',
};
const identities = new Map([
  ['owner-token', owner],
  ['admin-token', admin],
  ['editor-token', editor],
  ['member-token', member],
  ['invited-token', invited],
  ['unverified-token', { issuer: invited.issuer, subject: 'unverified' }],
]);

test('exposes authenticated workspace operations with authorization and safe conflicts', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    now: () => '2030-01-01T00:00:00.000Z',
    verifier: {
      async verify(token) {
        const principal = identities.get(token);
        if (!principal) throw new Error('test token rejected');
        return principal;
      },
    },
  });

  const unauthorized = await api.request('/api/v1/workspaces', { method: 'POST' });
  assert.equal(unauthorized.status, 401);

  const created = await api.request('/api/v1/workspaces', {
    method: 'POST',
    headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Research', content: { private: true } }),
  });
  assert.equal(created.status, 201);
  const workspace = await created.json() as { id: string };
  await storage.setMembership({ workspaceId: workspace.id, actor: owner, member: admin, role: 'admin' });
  await storage.setMembership({ workspaceId: workspace.id, actor: owner, member: editor, role: 'editor' });
  await storage.setMembership({ workspaceId: workspace.id, actor: owner, member, role: 'member' });

  const initialSyncResponse = await api.request(`/api/v1/workspaces/${workspace.id}/sync`, {
    headers: { authorization: 'Bearer member-token' },
  });
  const initialSync = await initialSyncResponse.json() as { documents: unknown[]; cursor: string };
  assert.deepEqual(initialSync.documents, []);

  const save = (content: unknown) => api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    {
      method: 'PUT',
      headers: { authorization: 'Bearer editor-token', 'content-type': 'application/json' },
      body: JSON.stringify({ mutationId: 'save-1', expectedRevision: null, content }),
    },
  );
  assert.equal((await save({ title: 'Draft' })).status, 201);
  assert.equal((await save({ title: 'Different payload' })).status, 409);

  const draftForMember = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1?visibility=draft`,
    { headers: { authorization: 'Bearer member-token' } },
  );
  assert.equal(draftForMember.status, 404);
  const draftForAdmin = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1?visibility=draft`,
    { headers: { authorization: 'Bearer admin-token' } },
  );
  assert.equal(draftForAdmin.status, 404);

  const publish = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1/publication`,
    {
      method: 'PUT',
      headers: { authorization: 'Bearer admin-token', 'content-type': 'application/json' },
      body: JSON.stringify({ revision: 1 }),
    },
  );
  assert.equal(publish.status, 200);
  const deltaResponse = await api.request(
    `/api/v1/workspaces/${workspace.id}/sync?cursor=${encodeURIComponent(initialSync.cursor)}`,
    { headers: { authorization: 'Bearer member-token' } },
  );
  const delta = await deltaResponse.json() as {
    changes: Array<{ kind: string; document: { content: unknown } }>;
  };
  assert.equal(delta.changes.length, 1);
  assert.deepEqual(delta.changes[0]?.document.content, { title: 'Draft' });
  const publishedForMember = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    { headers: { authorization: 'Bearer member-token' } },
  );
  assert.equal(publishedForMember.status, 200);
  const publishedForAdmin = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    { headers: { authorization: 'Bearer admin-token' } },
  );
  assert.equal(publishedForAdmin.status, 404);

  await storage.grantDocumentAccess({
    workspaceId: workspace.id,
    documentId: 'document-1',
    actor: owner,
    grantee: admin,
    permission: 'read',
    granted: true,
  });
  const grantedForAdmin = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    { headers: { authorization: 'Bearer admin-token' } },
  );
  assert.equal(grantedForAdmin.status, 200);

  const deletion = () => api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    {
      method: 'DELETE',
      headers: { authorization: 'Bearer editor-token', 'content-type': 'application/json' },
      body: JSON.stringify({ mutationId: 'delete-1', expectedRevision: 1 }),
    },
  );
  assert.equal((await deletion()).status, 204);
  assert.equal((await deletion()).status, 204);
  const deleted = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    { headers: { authorization: 'Bearer member-token' } },
  );
  assert.equal(deleted.status, 404);

  await storage.setMembership({ workspaceId: workspace.id, actor: owner, member, role: null });
  const revokedMember = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    { headers: { authorization: 'Bearer member-token' } },
  );
  assert.equal(revokedMember.status, 404);
  await storage.close();
});

test('creates hashed, rate-limited invitations and requires verified email to accept', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  const workspace = await storage.createWorkspace({ id: 'workspace-1', name: 'Research', owner });
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    now: () => '2030-01-01T00:00:00.000Z',
    verifier: {
      async verify(token) {
        const principal = identities.get(token);
        if (!principal) throw new Error('test token rejected');
        return principal;
      },
    },
  });
  const createInvite = (number: number) => api.request(`/api/v1/workspaces/${workspace.id}/invitations`, {
    method: 'POST',
    headers: { authorization: 'Bearer owner-token', 'content-type': 'application/json' },
    body: JSON.stringify({
      email: number === 1 ? 'invitee@example.test' : `invite${number}@example.test`,
      role: 'member',
    }),
  });
  const invitationResponse = await createInvite(1);
  assert.equal(invitationResponse.status, 201);
  const invitation = await invitationResponse.json() as { id: string; token: string };
  const stored = await storage.getInvitation(invitation.id);
  assert.equal(stored?.workspaceId, workspace.id);
  assert.equal('token' in (stored ?? {}), false);
  const auditLog = JSON.stringify(await storage.listAudit(workspace.id));
  assert.equal(auditLog.includes(invitation.token), false);
  assert.equal(auditLog.includes('invitee@example.test'), false);

  const unverified = await api.request(`/api/v1/invitations/${invitation.id}/accept`, {
    method: 'POST',
    headers: { authorization: 'Bearer unverified-token', 'content-type': 'application/json' },
    body: JSON.stringify({ token: invitation.token }),
  });
  assert.equal(unverified.status, 400);
  const accepted = await api.request(`/api/v1/invitations/${invitation.id}/accept`, {
    method: 'POST',
    headers: { authorization: 'Bearer invited-token', 'content-type': 'application/json' },
    body: JSON.stringify({ token: invitation.token }),
  });
  assert.equal(accepted.status, 200);
  const replay = await api.request(`/api/v1/invitations/${invitation.id}/accept`, {
    method: 'POST',
    headers: { authorization: 'Bearer invited-token', 'content-type': 'application/json' },
    body: JSON.stringify({ token: invitation.token }),
  });
  assert.equal(replay.status, 400);

  const responses = await Promise.all([2, 3, 4, 5, 6].map(createInvite));
  assert.deepEqual(responses.map(({ status }) => status), [201, 201, 201, 201, 429]);
  assert.ok((await storage.listAudit(workspace.id)).some(({ action, outcome }) =>
    action === 'request.invitation.create' && outcome === 'rate_limited'));
  await storage.close();
});
