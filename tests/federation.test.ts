import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceApi } from '../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

const issuer = 'https://identity.example.test/';
const owner = { issuer, subject: 'owner' };
const recipient = { issuer, subject: 'recipient' };
const outsider = { issuer, subject: 'outsider' };

async function setup() {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'source', name: 'Source', description: 'Public description', owner });
  await storage.createWorkspace({ id: 'target', name: 'Target', owner: recipient });
  const principals = new Map([
    ['owner', owner],
    ['recipient', recipient],
    ['outsider', outsider],
  ]);
  const api = createWorkspaceApi({
    storage,
    cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: {
      async verify(token) {
        const principal = principals.get(token);
        if (!principal) throw new Error('test token rejected');
        return principal;
      },
    },
  });
  const request = (path: string, actor: string, method = 'GET', body?: unknown) => api.request(path, {
    method,
    headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { storage, request };
}

test('directory participation is opt-in and reveals only approved workspace metadata', async () => {
  const { storage, request } = await setup();
  let response = await request('/api/v1/workspaces/target/directory', 'recipient');
  assert.deepEqual(await response.json(), []);
  assert.equal((await request('/api/v1/workspaces/source/directory', 'outsider', 'PUT', {
    listed: true,
  })).status, 403);
  assert.equal((await request('/api/v1/workspaces/source/directory', 'owner', 'PUT', {
    listed: true,
  })).status, 204);
  response = await request('/api/v1/workspaces/target/directory', 'recipient');
  assert.deepEqual(await response.json(), [{
    id: 'source', name: 'Source', description: 'Public description',
  }]);
  assert.equal((await request('/api/v1/workspaces/target/directory', 'outsider')).status, 403);
  await storage.close();
});

test('sharing requires owner offer and recipient acceptance; revocation removes access', async () => {
  const { storage, request } = await setup();
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'document-1', actor: owner,
    mutationId: 'create', expectedRevision: null, content: { value: 'published' },
  });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'document-1', actor: owner, revision: 1 });
  assert.equal((await request('/api/v1/workspaces/source/shares', 'recipient', 'POST', {
    targetWorkspaceId: 'target', documentId: 'document-1', allowFork: false,
  })).status, 403);
  const offer = await request('/api/v1/workspaces/source/shares', 'owner', 'POST', {
    targetWorkspaceId: 'target', documentId: 'document-1', allowFork: false,
  });
  assert.equal(offer.status, 201);
  const share = await offer.json() as { id: string };
  let received = await request('/api/v1/workspaces/target/received', 'recipient');
  assert.deepEqual(await received.json(), []);
  assert.equal((await request(`/api/v1/workspaces/target/shares/${share.id}/accept`, 'outsider', 'POST')).status, 403);
  assert.equal((await request(`/api/v1/workspaces/target/shares/${share.id}/accept`, 'recipient', 'POST')).status, 204);
  assert.equal((await request(`/api/v1/workspaces/target/shares/${share.id}/fork`, 'recipient', 'POST')).status, 403);
  received = await request('/api/v1/workspaces/target/received', 'recipient');
  const documents = await received.json() as Array<{ id: string; content: unknown }>;
  assert.deepEqual(documents.map(({ id, content }) => ({ id, content })), [
    { id: 'document-1', content: { value: 'published' } },
  ]);
  assert.equal((await request(`/api/v1/workspaces/source/shares/${share.id}/revoke`, 'owner', 'POST')).status, 204);
  received = await request('/api/v1/workspaces/target/received', 'recipient');
  assert.deepEqual(await received.json(), []);
  await storage.close();
});

test('five owned and twenty received documents remain distinct and track current published revisions', async () => {
  const { storage, request } = await setup();
  for (let index = 0; index < 5; index++) {
    await storage.saveDocument({
      workspaceId: 'target', documentId: `own-${index}`, actor: recipient,
      mutationId: `own-${index}`, expectedRevision: null, content: { index },
    });
    await storage.publishDocument({ workspaceId: 'target', documentId: `own-${index}`, actor: recipient, revision: 1 });
  }
  for (let index = 0; index < 20; index++) {
    const documentId = `shared-${index}`;
    await storage.saveDocument({
      workspaceId: 'source', documentId, actor: owner,
      mutationId: `create-${index}`, expectedRevision: null, content: { index },
    });
    await storage.publishDocument({ workspaceId: 'source', documentId, actor: owner, revision: 1 });
    const id = `share-${index}`;
    await storage.offerShare({
      id, sourceWorkspaceId: 'source', targetWorkspaceId: 'target', documentId, actor: owner, allowFork: false,
    });
    await storage.acceptShare('target', id, recipient);
  }
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'shared-0', actor: owner, mutationId: 'update',
    expectedRevision: 1, content: { index: 'updated draft' },
  });
  assert.deepEqual((await storage.getPublishedSnapshot('target', recipient)).documents.map(({ id }) => id).sort(),
    ['own-0', 'own-1', 'own-2', 'own-3', 'own-4']);
  let received = await (await request('/api/v1/workspaces/target/received', 'recipient')).json() as
    Array<{ id: string; revision: number; content: unknown }>;
  assert.equal(received.length, 20);
  assert.deepEqual(received.find(({ id }) => id === 'shared-0')?.content, { index: 0 });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'shared-0', actor: owner, revision: 2 });
  received = await (await request('/api/v1/workspaces/target/received', 'recipient')).json() as typeof received;
  assert.equal(received.find(({ id }) => id === 'shared-0')?.revision, 2);
  assert.deepEqual(received.find(({ id }) => id === 'shared-0')?.content, { index: 'updated draft' });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'shared-0', actor: owner, revision: null });
  received = await (await request('/api/v1/workspaces/target/received', 'recipient')).json() as typeof received;
  assert.equal(received.length, 19);
  await storage.close();
});

test('requests require source-owner approval and target-admin acceptance, and may be denied', async () => {
  const { storage, request } = await setup();
  await storage.setDirectoryListed('source', owner, true);
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'document-1', actor: owner,
    mutationId: 'create', expectedRevision: null, content: { value: 1 },
  });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'document-1', actor: owner, revision: 1 });
  const response = await request('/api/v1/workspaces/target/share-requests', 'recipient', 'POST', {
    sourceWorkspaceId: 'source', documentId: 'document-1',
  });
  assert.equal(response.status, 201);
  const share = await response.json() as { id: string };
  assert.equal((await request(`/api/v1/workspaces/target/shares/${share.id}/accept`, 'recipient', 'POST')).status, 403);
  assert.equal((await request(`/api/v1/workspaces/source/shares/${share.id}/approve`, 'recipient', 'POST', {
    allowFork: true,
  })).status, 403);
  assert.equal((await request(`/api/v1/workspaces/source/shares/${share.id}/approve`, 'owner', 'POST', {
    allowFork: true,
  })).status, 204);
  assert.equal((await request(`/api/v1/workspaces/target/shares/${share.id}/deny`, 'recipient', 'POST')).status, 204);
  assert.equal((await request(`/api/v1/workspaces/target/shares/${share.id}/accept`, 'recipient', 'POST')).status, 403);
  assert.deepEqual(await (await request('/api/v1/workspaces/target/received', 'recipient')).json(), []);
  await storage.close();
});

test('only explicitly permitted forks survive revocation and received documents cannot be re-shared', async () => {
  const { storage, request } = await setup();
  await storage.createWorkspace({ id: 'third', name: 'Third', owner: outsider });
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'document-1', actor: owner,
    mutationId: 'create', expectedRevision: null, content: { value: 'original' },
  });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'document-1', actor: owner, revision: 1 });
  const offer = await request('/api/v1/workspaces/source/shares', 'owner', 'POST', {
    targetWorkspaceId: 'target', documentId: 'document-1', allowFork: true,
  });
  const share = await offer.json() as { id: string };
  await request(`/api/v1/workspaces/target/shares/${share.id}/accept`, 'recipient', 'POST');
  assert.equal((await request('/api/v1/workspaces/target/shares', 'recipient', 'POST', {
    targetWorkspaceId: 'third', documentId: 'document-1', allowFork: true,
  })).status, 403);
  const fork = await request(`/api/v1/workspaces/target/shares/${share.id}/fork`, 'recipient', 'POST');
  assert.equal(fork.status, 201);
  const copy = await fork.json() as { id: string; content: unknown };
  assert.notEqual(copy.id, 'document-1');
  assert.deepEqual(copy.content, { value: 'original' });
  await request(`/api/v1/workspaces/source/shares/${share.id}/revoke`, 'owner', 'POST');
  const draft = await request(`/api/v1/workspaces/target/documents/${copy.id}?visibility=draft`, 'recipient');
  assert.equal(draft.status, 200);
  assert.deepEqual((await draft.json() as { content: unknown }).content, { value: 'original' });
  assert.equal((await request(`/api/v1/workspaces/target/shares/${share.id}/fork`, 'recipient', 'POST')).status, 403);
  await storage.close();
});

test('recipient administrators cannot read content by virtue of their role', async () => {
  const { storage, request } = await setup();
  await storage.setMembership({ workspaceId: 'target', actor: recipient, member: outsider, role: 'admin' });
  await storage.saveDocument({
    workspaceId: 'source', documentId: 'document-1', actor: owner,
    mutationId: 'create', expectedRevision: null, content: { private: 'content' },
  });
  await storage.publishDocument({ workspaceId: 'source', documentId: 'document-1', actor: owner, revision: 1 });
  await storage.offerShare({
    id: 'share-1', sourceWorkspaceId: 'source', targetWorkspaceId: 'target',
    documentId: 'document-1', actor: owner, allowFork: true,
  });
  assert.equal((await request('/api/v1/workspaces/target/shares/share-1/accept', 'outsider', 'POST')).status, 204);
  assert.equal((await request('/api/v1/workspaces/target/received', 'outsider')).status, 403);
  assert.equal((await request('/api/v1/workspaces/target/shares/share-1/fork', 'outsider', 'POST')).status, 403);
  assert.equal((await request('/api/v1/workspaces/target/received', 'recipient')).status, 200);
  await storage.close();
});

test('federation requests are rate limited for active workspace members', async () => {
  const { storage, request } = await setup();
  for (let count = 0; count < 120; count++) {
    assert.equal((await request('/api/v1/workspaces/target/directory', 'recipient')).status, 200);
  }
  const response = await request('/api/v1/workspaces/target/directory', 'recipient');
  assert.equal(response.status, 429);
  assert.ok(response.headers.get('retry-after'));
  await storage.close();
});
