import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceApi } from '../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

const issuer = 'https://identity.example.test/';

test('privacy destruction is disabled without operator configuration and an explicit retention policy', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  const principal = { issuer, subject: 'owner' };
  const makeApi = (enabled: boolean) => createWorkspaceApi({
    storage, cursorSecret: 'privacy-workflow-fixture-at-least-thirty-two-bytes',
    privacyOperators: enabled ? [principal] : [],
    verifier: { async verify(subject) { return { issuer, subject }; } },
  });

  let api = makeApi(false);
  const request = (path: string, method = 'GET', body?: unknown) => api.request(`/api/v1${path}`, {
    method, headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const workspace = await (await request('/workspaces', 'POST', { name: 'Private workspace' })).json() as { id: string };
    const path = `/admin/workspaces/${workspace.id}/privacy`;
    const response = await request(path);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      policy: { workspaceId: workspace.id, version: 0, retentionDays: null, purgeAfterDays: null, legalHold: false },
      canManagePrivacy: false,
    });
    const update = { version: 0, retentionDays: 30, purgeAfterDays: 7, legalHold: false };
    assert.equal((await request(path, 'PUT', update)).status, 403);
    api = makeApi(true);
    const run = await request(`${path}/retention`, 'POST', { policyVersion: 0, confirmWorkspaceId: workspace.id });
    assert.equal(run.status, 409);
    assert.deepEqual(await run.json(), { error: { code: 'privacy_policy_required' } });
    assert.equal((await request(path, 'PUT', update)).status, 200);
    assert.equal((await request(path, 'PUT', update)).status, 409);
  } finally {
    await storage.close();
  }
});

test('editing holds survive inactivity and protect against retention until each session is released', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  let time = '2030-01-01T00:00:00.000Z';
  const principal = { issuer, subject: 'owner' };
  const api = createWorkspaceApi({
    storage, privacyOperators: [principal], now: () => time,
    cursorSecret: 'privacy-workflow-fixture-at-least-thirty-two-bytes',
    verifier: { async verify(subject) { return { issuer, subject }; } },
  });
  const request = (path: string, method = 'GET', body?: unknown) => api.request(`/api/v1${path}`, {
    method, headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    const workspace = await (await request('/workspaces', 'POST', { name: 'Editing protection' })).json() as { id: string };
    const document = `/workspaces/${workspace.id}/documents/doc`;
    const privacy = `/admin/workspaces/${workspace.id}/privacy`;
    assert.equal((await request(document, 'PUT', {
      expectedRevision: null, mutationId: 'initial', content: { value: 'server version' },
    })).status, 201);
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    assert.equal((await request(`${document}/editing-holds`, 'POST', { id: first })).status, 204);
    assert.equal((await request(`${document}/editing-holds`, 'POST', { id: second })).status, 204);
    assert.equal((await request(`${document}/editing-holds`)).status, 400);
    const firstSessionHolds = await (await request(`${document}/editing-holds?id=${first}`)).json() as Array<{ id: string }>;
    assert.deepEqual(firstSessionHolds.map(hold => hold.id), [first]);
    assert.equal((await request(privacy, 'PUT', {
      version: 0, retentionDays: 30, purgeAfterDays: 1, legalHold: false,
    })).status, 200);
    time = '2030-04-01T00:00:00.000Z';
    const execute = () => request(`${privacy}/retention`, 'POST', { policyVersion: 1, confirmWorkspaceId: workspace.id });
    assert.deepEqual((await (await execute()).json() as { candidates: unknown[] }).candidates, []);
    assert.equal((await request(`${document}/editing-holds/${first}`, 'DELETE')).status, 204);
    assert.deepEqual((await (await execute()).json() as { candidates: unknown[] }).candidates, []);
    assert.equal((await request(`${document}/editing-holds/${second}`, 'DELETE')).status, 204);
    assert.deepEqual((await (await execute()).json() as { candidates: unknown[] }).candidates,
      [{ documentId: 'doc', revision: 1, action: 'delete' }]);
  } finally {
    await storage.close();
  }
});

test('only the editor or an authorized privacy operator can release an editing hold', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  const owner = { issuer, subject: 'owner' };
  const editor = { issuer, subject: 'editor' };
  const other = { issuer, subject: 'other' };
  const api = createWorkspaceApi({
    storage, privacyOperators: [owner], cursorSecret: 'privacy-workflow-fixture-at-least-thirty-two-bytes',
    verifier: { async verify(subject) { return { issuer, subject }; } },
  });
  const request = (path: string, actor: string, method = 'GET', body?: unknown) => api.request(`/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    await storage.createWorkspace({ id: 'auth-holds', name: 'Auth', owner });
    for (const member of [editor, other]) await storage.setMembership({ workspaceId: 'auth-holds', actor: owner, member, role: 'editor' });
    await storage.saveDocument({ workspaceId: 'auth-holds', documentId: 'doc', actor: owner,
      expectedRevision: null, mutationId: 'create', content: {} });
    await storage.grantDocumentAccess({ workspaceId: 'auth-holds', documentId: 'doc',
      actor: owner, grantee: editor, permission: 'edit', granted: true });
    const path = '/workspaces/auth-holds/documents/doc/editing-holds';
    const operatorPath = '/admin/workspaces/auth-holds/privacy/editing-holds';
    const id = '00000000-0000-4000-8000-000000000003';
    assert.equal((await request(path, 'other', 'POST', { id })).status, 403);
    assert.equal((await request(path, 'editor', 'POST', { id })).status, 204);
    assert.equal((await request(`${path}/${id}`, 'other', 'DELETE')).status, 403);
    assert.equal((await request(operatorPath, 'other')).status, 403);
    assert.equal((await request(`${operatorPath}/${id}`, 'other', 'DELETE')).status, 403);
    assert.equal((await (await request(operatorPath, 'owner')).json() as unknown[]).length, 1);
    assert.equal((await request(`${operatorPath}/${id}`, 'owner', 'DELETE')).status, 204);
    assert.deepEqual(await (await request(`${path}?id=${id}`, 'editor')).json(), []);
  } finally { await storage.close(); }
});

test('legal holds, retention grace, document-scoped purge and personal export preserve least privilege', async () => {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  let time = '2030-01-01T00:00:00.000Z';
  const principal = { issuer, subject: 'owner' };
  const api = createWorkspaceApi({
    storage, privacyOperators: [principal], now: () => time,
    cursorSecret: 'privacy-workflow-fixture-at-least-thirty-two-bytes',
    verifier: { async verify(subject) { return { issuer, subject }; } },
  });
  const request = (path: string, method = 'GET', body?: unknown) => api.request(`/api/v1${path}`, {
    method, headers: { authorization: 'Bearer owner', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  try {
    await request('/me');
    const workspace = await (await request('/workspaces', 'POST', { name: 'Retention test' })).json() as { id: string };
    const base = `/workspaces/${workspace.id}/documents`;
    const privacy = `/admin/workspaces/${workspace.id}/privacy`;
    assert.equal((await request(`${base}/old`, 'PUT', {
      expectedRevision: null, mutationId: 'old-create', content: { confidential: 'old-document-body' },
    })).status, 201);
    time = '2030-02-01T00:00:00.000Z';
    const recent = { expectedRevision: null, mutationId: 'recent-create', content: { confidential: 'recent-document-body' } };
    const created = await (await request(`${base}/recent`, 'PUT', recent)).json();
    assert.equal((await request(privacy, 'PUT', { version: 0, retentionDays: 30, purgeAfterDays: 1, legalHold: true })).status, 200);
    const held = await request(`${base}/old`, 'DELETE', { expectedRevision: 1, mutationId: 'held-delete' });
    assert.equal(held.status, 409);
    assert.deepEqual(await held.json(), { error: { code: 'legal_hold' } });
    assert.equal((await request(privacy, 'PUT', { version: 1, retentionDays: 30, purgeAfterDays: 1, legalHold: false })).status, 200);
    const preview = await (await request(`${privacy}/retention`)).json() as { candidates: unknown[] };
    assert.deepEqual(preview.candidates, [{ documentId: 'old', revision: 1, action: 'delete' }]);
    const execute = () => request(`${privacy}/retention`, 'POST', { policyVersion: 2, confirmWorkspaceId: workspace.id });
    assert.equal((await execute()).status, 200);
    assert.equal((await request(`${base}/old?visibility=draft`)).status, 404);
    assert.deepEqual((await (await request(`${privacy}/retention`)).json() as { candidates: unknown[] }).candidates, []);
    time = '2030-02-02T00:00:00.000Z';
    assert.deepEqual((await (await request(`${privacy}/retention`)).json() as { candidates: unknown[] }).candidates,
      [{ documentId: 'old', revision: 1, action: 'purge' }]);
    assert.equal((await execute()).status, 200);
    const replay = await request(`${base}/recent`, 'PUT', recent);
    assert.equal(replay.status, 201);
    assert.deepEqual(await replay.json(), created);
    const exported = await request('/me/privacy-export');
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get('cache-control'), 'no-store');
    const exportedText = await exported.text();
    assert.ok(!exportedText.includes('document-body'));
    assert.equal((JSON.parse(exportedText) as { account: { subject: string } }).account.subject, 'owner');
    const auditText = await (await request(`/admin/workspaces/${workspace.id}/audit`)).text();
    assert.ok(auditText.includes('retention.purge'));
    assert.ok(!auditText.includes('document-body'));
  } finally {
    await storage.close();
  }
});
