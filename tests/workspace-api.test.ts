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

test('one immutable instance catalogue is readable by members and writable by workspace admins only', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'catalogue-readers', name: 'Readers', owner });
  await storage.createWorkspace({ id: 'catalogue-admins', name: 'Admins', owner });
  await storage.setMembership({ workspaceId: 'catalogue-readers', actor: owner, member, role: 'member' });
  await storage.setMembership({ workspaceId: 'catalogue-admins', actor: owner, member: admin, role: 'admin' });
  await storage.setMembership({ workspaceId: 'catalogue-readers', actor: owner, member: editor, role: 'editor' });
  await storage.saveDocument({
    workspaceId: 'catalogue-readers', documentId: 'private-script', actor: owner, mutationId: 'private-script',
    expectedRevision: null, content: { title: 'Private script' },
  });
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: { async verify(token) {
      const principal = identities.get(token);
      if (!principal) throw new Error('test token rejected');
      return principal;
    } },
  });
  const path = '/api/v1/instance/catalogue';
  const request = (token: string, method = 'GET', body?: object, suffix = '') =>
    api.request(`${path}${suffix}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const first = { catalogueVersion: 'catalogue-1', content: { taxonomy: { cast: [{ id: 'role-1', name: 'Observer' }] } } };
  const missing = await request('member-token');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
  const unauthorized = await request('member-token', 'PUT', { expectedVersion: null, ...first });
  assert.equal(unauthorized.status, 403);
  assert.equal(unauthorized.headers.get('cache-control'), 'no-store');
  assert.equal((await request('editor-token', 'PUT', { expectedVersion: null, ...first })).status, 403);
  let deeplyNested: unknown = 'leaf';
  for (let depth = 0; depth < 65; depth++) deeplyNested = [deeplyNested];
  assert.equal((await request('admin-token', 'PUT', {
    expectedVersion: null, catalogueVersion: 'too-deep', content: deeplyNested,
  })).status, 400);
  assert.equal((await request('admin-token', 'PUT', {
    expectedVersion: null, catalogueVersion: 'too-large', content: { data: 'x'.repeat(1_900_001) },
  })).status, 400);
  assert.equal((await request('admin-token', 'PUT', { expectedVersion: null, ...first })).status, 201);
  const read = await request('member-token');
  assert.equal(read.status, 200);
  assert.equal(read.headers.get('cache-control'), 'no-store');
  const readValue = await read.json() as typeof first & { createdAt: string };
  assert.equal(readValue.catalogueVersion, first.catalogueVersion);
  assert.deepEqual(readValue.content, first.content);
  assert.ok(Number.isFinite(Date.parse(readValue.createdAt)));
  const historical = await request('member-token', 'GET', undefined, '?version=catalogue-1');
  assert.equal(historical.status, 200);
  assert.equal((await historical.json() as { catalogueVersion: string }).catalogueVersion, 'catalogue-1');
  const second = { catalogueVersion: 'catalogue-2', content: { taxonomy: { cast: [{ id: 'role-1', name: 'Observer' }, { id: 'role-2', name: 'Analyst' }] } } };
  assert.equal((await request('admin-token', 'PUT', { expectedVersion: 'catalogue-1', ...second })).status, 201);
  const stale = await request('admin-token', 'PUT', { expectedVersion: 'catalogue-1', ...second });
  assert.equal(stale.status, 409);
  assert.equal(stale.headers.get('cache-control'), 'no-store');
  assert.equal((await request('admin-token', 'PUT', { expectedVersion: 'catalogue-2', ...first })).status, 409);
  assert.equal((await request('admin-token', 'GET', undefined, '?version=catalogue-1')).status, 200);
  assert.equal((await request('admin-token', 'GET', undefined, '?version=missing')).status, 404);
  const duplicateVersion = await Promise.all([
    request('admin-token', 'PUT', {
      expectedVersion: 'catalogue-2', catalogueVersion: 'catalogue-same', content: { edition: 'a' },
    }),
    request('admin-token', 'PUT', {
      expectedVersion: 'catalogue-2', catalogueVersion: 'catalogue-same', content: { edition: 'b' },
    }),
  ]);
  assert.deepEqual(duplicateVersion.map(response => response.status).sort(), [201, 409]);
  const competing = await Promise.all([
    request('admin-token', 'PUT', {
      expectedVersion: 'catalogue-same', catalogueVersion: 'catalogue-3', content: { edition: 3 },
    }),
    request('admin-token', 'PUT', {
      expectedVersion: 'catalogue-same', catalogueVersion: 'catalogue-4', content: { edition: 4 },
    }),
  ]);
  assert.deepEqual(competing.map(response => response.status).sort(), [201, 409]);
  const latest = await request('member-token');
  assert.ok(['catalogue-3', 'catalogue-4'].includes((await latest.json() as { catalogueVersion: string }).catalogueVersion));
  await assert.rejects(storage.exportMigration(['catalogue-admins'], 'test operator'), /catalogue reconciliation is not implemented/u);
  assert.equal((await api.request('/api/v1/workspaces/catalogue-readers/documents/private-script?visibility=draft', {
    headers: { authorization: 'Bearer admin-token' },
  })).status, 404);
  await storage.setMembership({ workspaceId: 'catalogue-readers', actor: owner, member, role: null });
  assert.equal((await request('member-token')).status, 403);
  await storage.close();
});

test('collaboration endpoints apply no-store to workspace, share, and grant responses', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'source', name: 'Source', owner });
  await storage.createWorkspace({ id: 'target', name: 'Target', owner: admin });
  await storage.setMembership({ workspaceId: 'source', actor: owner, member, role: 'editor' });
  await storage.setDirectoryListed('source', owner, true);
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'script', actor: owner, mutationId: 'create-script',
    expectedRevision: null, content: { script: true },
  });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'script', actor: owner, revision: 1 });
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'offered-script', actor: owner, mutationId: 'create-offered-script',
    expectedRevision: null, content: { script: true },
  });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'offered-script', actor: owner, revision: 1 });
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: { async verify(token) {
      const principal = identities.get(token);
      if (!principal) throw new Error('test token rejected');
      return principal;
    } },
  });
  const request = (workspaceId: string, token: string, path: string, method = 'GET', body?: object) =>
    api.request(`/api/v1/workspaces/${workspaceId}/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const directory = await request('source', 'owner-token', 'directory');
  assert.equal(directory.status, 200);
  assert.equal(directory.headers.get('cache-control'), 'no-store');
  const requestCreated = await request('target', 'admin-token', 'share-requests', 'POST', {
    sourceWorkspaceId: 'source', documentId: 'script',
  });
  assert.equal(requestCreated.status, 201);
  assert.equal(requestCreated.headers.get('cache-control'), 'no-store');
  const requestedShare = await requestCreated.json() as { id: string };
  const approved = await request('source', 'owner-token', `shares/${requestedShare.id}/approve`, 'POST', {
    allowFork: false,
  });
  assert.equal(approved.status, 204);
  assert.equal(approved.headers.get('cache-control'), 'no-store');
  const requestedAcceptance = await request('target', 'admin-token', `shares/${requestedShare.id}/accept`, 'POST');
  assert.equal(requestedAcceptance.status, 204);
  assert.equal(requestedAcceptance.headers.get('cache-control'), 'no-store');
  const offer = await request('source', 'owner-token', 'shares', 'POST', {
    targetWorkspaceId: 'target', documentId: 'offered-script', allowFork: true,
  });
  assert.equal(offer.status, 201);
  assert.equal(offer.headers.get('cache-control'), 'no-store');
  const share = await offer.json() as { id: string };
  const shares = await request('source', 'owner-token', 'shares');
  assert.equal(shares.headers.get('cache-control'), 'no-store');
  const accepted = await request('target', 'admin-token', `shares/${share.id}/accept`, 'POST');
  assert.equal(accepted.status, 204);
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  const grant = await request('source', 'owner-token', 'documents/script/grants', 'PUT', {
    issuer: member.issuer, subject: member.subject, permission: 'edit', granted: true,
  });
  assert.equal(grant.status, 204);
  assert.equal(grant.headers.get('cache-control'), 'no-store');
  const unauthenticated = await api.request('/api/v1/workspaces/source/shares');
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get('cache-control'), 'no-store');
  await storage.close();
});

test('comments require access to the exact document revision', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'review', name: 'Review', owner });
  await storage.setMembership({ workspaceId: 'review', actor: owner, member, role: 'member' });
  await storage.saveDocument({
    workspaceId: 'review', documentId: 'doc', actor: owner, mutationId: 'create',
    expectedRevision: null, content: { title: 'Published' },
  });
  await storage.publishDocument({ workspaceId: 'review', documentId: 'doc', actor: owner, revision: 1 });
  await storage.saveDocument({
    workspaceId: 'review', documentId: 'doc', actor: owner, mutationId: 'draft',
    expectedRevision: 1, content: { title: 'Private draft' },
  });
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: { async verify(token) {
      const principal = identities.get(token);
      if (!principal) throw new Error('test token rejected');
      return principal;
    } },
  });
  const path = '/api/v1/workspaces/review/documents/doc/comments';
  const request = (token: string, method: 'GET' | 'POST', revision: number, body?: object) =>
    api.request(`${path}?revision=${revision}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  const published = await request('member-token', 'POST', 1, { text: 'Looks good', itemReference: 'item-123' });
  assert.equal(published.status, 201);
  const draft = await request('owner-token', 'POST', 2, { text: 'Private draft note' });
  assert.equal(draft.status, 201);
  assert.equal((await request('member-token', 'GET', 2)).status, 404);
  assert.equal((await request('member-token', 'POST', 2, { text: 'Not allowed' })).status, 404);
  const list = await request('member-token', 'GET', 1);
  assert.equal(list.status, 200);
  const comments = await list.json() as Array<{ text: string; itemReference: string | null }>;
  assert.deepEqual(comments.map(({ text, itemReference }) => ({ text, itemReference })),
    [{ text: 'Looks good', itemReference: 'item-123' }]);
  await storage.setMembership({ workspaceId: 'review', actor: owner, member, role: null });
  assert.equal((await request('member-token', 'GET', 1)).status, 404);
  await storage.close();
});

test('federated recipients can comment only while the published revision is shared', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'source', name: 'Source', owner });
  await storage.createWorkspace({ id: 'target', name: 'Target', owner });
  await storage.setMembership({ workspaceId: 'target', actor: owner, member, role: 'member' });
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'shared', actor: owner, mutationId: 'create',
    expectedRevision: null, content: { title: 'Published' },
  });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'shared', actor: owner, revision: 1 });
  await storage.offerShare({ id: 'share', sourceWorkspaceId: 'source', targetWorkspaceId: 'target',
    documentId: 'shared', actor: owner, allowFork: false });
  await storage.acceptShare('target', 'share', owner);
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: { async verify(token) {
      const principal = identities.get(token);
      if (!principal) throw new Error('test token rejected');
      return principal;
    } },
  });
  const request = (workspace: string, token: string, method: 'GET' | 'POST') =>
    api.request(`/api/v1/workspaces/${workspace}/documents/shared/comments?revision=1`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(method === 'POST' ? { body: JSON.stringify({ text: 'Recipient feedback' }) } : {}),
    });

  assert.equal((await request('target', 'member-token', 'POST')).status, 201);
  const comments = await (await request('source', 'owner-token', 'GET')).json() as Array<{ text: string }>;
  assert.equal(comments[0].text, 'Recipient feedback');
  assert.ok(!JSON.stringify(comments).includes(member.subject));
  assert.ok(!JSON.stringify(comments).includes(member.issuer));
  await storage.revokeShare('source', 'share', owner);
  assert.equal((await request('target', 'member-token', 'GET')).status, 404);
  assert.equal((await request('target', 'member-token', 'POST')).status, 404);
  await storage.close();
});

test('comments do not expose a published revision to an administrator without a read grant', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'admin-review', name: 'Review', owner });
  await storage.setMembership({ workspaceId: 'admin-review', actor: owner, member: admin, role: 'admin' });
  await storage.saveDocument({ workspaceId: 'admin-review', documentId: 'doc', actor: admin,
    mutationId: 'create', expectedRevision: null, content: {} });
  await storage.publishDocument({ workspaceId: 'admin-review', documentId: 'doc', actor: owner, revision: 1 });
  await storage.saveDocument({ workspaceId: 'admin-review', documentId: 'doc', actor: admin,
    mutationId: 'next', expectedRevision: 1, content: { private: true } });
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: { async verify() { return admin; } },
  });
  const response = await api.request('/api/v1/workspaces/admin-review/documents/doc/comments?revision=1', {
    headers: { authorization: 'Bearer admin-token' },
  });
  assert.equal(response.status, 404);
  await storage.close();
});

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

  const unauthenticatedMe = await api.request('/api/v1/me');
  assert.equal(unauthenticatedMe.status, 401);
  assert.equal(unauthenticatedMe.headers.get('cache-control'), 'no-store');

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
  assert.equal(initialSyncResponse.headers.get('cache-control'), 'no-store');
  const initialSync = await initialSyncResponse.json() as { documents: unknown[]; cursor: string };
  assert.deepEqual(initialSync.documents, []);
  const workspaceList = await api.request(`/api/v1/workspaces/${workspace.id}/documents`, {
    headers: { authorization: 'Bearer editor-token' },
  });
  assert.equal(workspaceList.status, 200);
  assert.equal(workspaceList.headers.get('cache-control'), 'no-store');

  const save = (content: unknown) => api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    {
      method: 'PUT',
      headers: { authorization: 'Bearer editor-token', 'content-type': 'application/json' },
      body: JSON.stringify({ mutationId: 'save-1', expectedRevision: null, content }),
    },
  );
  const savedDraft = await save({ title: 'Draft' });
  assert.equal(savedDraft.status, 201);
  assert.equal(savedDraft.headers.get('cache-control'), 'no-store');
  assert.equal((await save({ title: 'Different payload' })).status, 409);
  const memberWrite = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1`,
    {
      method: 'PUT',
      headers: { authorization: 'Bearer member-token', 'content-type': 'application/json' },
      body: JSON.stringify({ mutationId: 'member-write', expectedRevision: 1, content: { title: 'Denied' } }),
    },
  );
  assert.equal(memberWrite.status, 403);
  assert.equal(memberWrite.headers.get('cache-control'), 'no-store');
  const listedDrafts = await api.request(`/api/v1/workspaces/${workspace.id}/documents`, {
    headers: { authorization: 'Bearer editor-token' },
  });
  assert.deepEqual((await listedDrafts.json() as Array<{ id: string; permission: string }>).map(({ id, permission }) =>
    ({ id, permission })), [{ id: 'document-1', permission: 'edit' }]);

  const draftForMember = await api.request(
    `/api/v1/workspaces/${workspace.id}/documents/document-1?visibility=draft`,
    { headers: { authorization: 'Bearer member-token' } },
  );
  assert.equal(draftForMember.status, 404);
  assert.equal(draftForMember.headers.get('cache-control'), 'no-store');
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
  assert.equal(publish.headers.get('cache-control'), 'no-store');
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
