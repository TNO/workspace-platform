import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createWorkspaceApi } from '../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../packages/storage-sqlite/src/index.js';

test('administration configuration requires an attributable operator and audits accepted changes', async () => {
  const db = new DatabaseSync(':memory:');
  const storage = createSqliteStorage(db);
  await storage.migrate();
  const admins = [{ issuer: 'https://tenant.example.test/', subject: 'platform' }];
  const time = '2026-12-02T12:00:00.000Z';
  await storage.recordAdministrationConfiguration([], 'authenticated', time);
  await assert.rejects(() => storage.recordAdministrationConfiguration(admins, 'authenticated', time), /audited operator command/);
  await storage.recordAdministrationConfiguration(admins, 'authenticated', time, 'os-uid:test');
  await storage.recordAdministrationConfiguration(admins, 'authenticated', time);
  await assert.rejects(() => storage.recordAdministrationConfiguration(admins, 'platform-admin', time), /audited operator command/);
  await storage.recordAdministrationConfiguration(admins, 'platform-admin', time, 'os-uid:test');
  assert.deepEqual(db.prepare('SELECT operator, action, outcome FROM administration_configuration_audit ORDER BY id').all().map(row => ({ ...row })),
    [
      { operator: 'os-uid:test', action: 'administration.bootstrap', outcome: 'success' },
      { operator: 'os-uid:test', action: 'administration.configure', outcome: 'success' },
    ]);
  await storage.close();
});

test('legacy administration configuration must be explicitly reapplied without fabricating its actor', async () => {
  const db = new DatabaseSync(':memory:');
  const storage = createSqliteStorage(db);
  await storage.migrate(8);
  const admins = [{ issuer: 'https://tenant.example.test/', subject: 'platform' }];
  const time = '2026-12-02T12:00:00.000Z';
  db.prepare(`INSERT INTO administration_configuration_audit
    (source, administrators_json, workspace_creation, created_at) VALUES ('deployment-configuration', ?, 'authenticated', ?)`)
    .run(JSON.stringify(admins), time);
  await storage.migrate();
  await assert.rejects(() => storage.recordAdministrationConfiguration(admins, 'authenticated', time), /audited operator command/);
  await storage.recordAdministrationConfiguration(admins, 'authenticated', time, 'os-uid:test');
  assert.deepEqual(db.prepare('SELECT operator FROM administration_configuration_audit ORDER BY id').all().map(row => row.operator),
    ['not-recorded', 'os-uid:test']);
  await storage.close();
});

test('profile sync supplies names and verified emails for members without trusting browser profile claims', async () => {
  const actor = { issuer: 'https://tenant.example.test/', subject: 'member' };
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  await storage.createWorkspace({ id: 'managed', name: 'Managed', owner: actor });
  const api = createWorkspaceApi({
    storage, cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    verifier: { async verify() { return actor; } },
    resolveProfile: async (token, principal) => {
      assert.equal(token, 'test-token');
      assert.deepEqual(principal, actor);
      return { displayName: 'Member Name', verifiedEmail: 'member@example.test' };
    },
  });
  assert.equal((await api.request('/api/v1/me/profile/sync', { method: 'POST' })).status, 401);
  const sync = () => api.request('/api/v1/me/profile/sync', {
    method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ displayName: 'Forged name', verifiedEmail: 'forged@example.test' }),
  });
  assert.equal((await sync()).status, 200);
  const response = await api.request('/api/v1/admin/workspaces/managed/members', { headers: { authorization: 'Bearer test-token' } });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const { items } = await response.json();
  assert.equal(items[0].displayName, 'Member Name');
  assert.equal(items[0].verifiedEmail, 'member@example.test');
  const registeredAt = (await storage.getUser(actor))?.registeredAt;
  await storage.updateDisplayName(actor, 'Chosen name', new Date().toISOString());
  await sync();
  assert.equal((await storage.getUser(actor))?.displayName, 'Chosen name');
  assert.equal((await storage.getUser(actor))?.registeredAt, registeredAt);
  await storage.close();
});

test('administration lists are scoped and do not confer private document access', async () => {
  const issuer = 'https://tenant.example.test/';
  const identities = {
    platform: { issuer, subject: 'platform' },
    owner: { issuer, subject: 'owner' },
    member: { issuer, subject: 'member' },
    other: { issuer, subject: 'other' },
    impostor: { issuer: 'https://other.example.test/', subject: 'platform' },
  };
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  let time = '2026-12-02T12:00:00.000Z';
  const api = createWorkspaceApi({
    storage, cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    platformAdministrators: [identities.platform],
    now: () => time,
    verifier: { async verify(token) { return identities[token as keyof typeof identities]; } },
  });
  const request = (path: string, actor = 'owner', method = 'GET', body?: unknown) => api.request(`/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const workspace = await storage.createWorkspace({ id: 'managed', name: 'Managed', owner: identities.owner,
    content: { confidential: 'not administration metadata' } });
  await storage.createWorkspace({ id: 'unrelated', name: 'Unrelated', owner: identities.other });
  await storage.setMembership({ workspaceId: workspace.id, actor: identities.owner, member: identities.member, role: 'member' });
  await storage.setMembership({ workspaceId: 'unrelated', actor: identities.other, member: identities.member, role: 'editor' });
  await storage.saveDocument({
    workspaceId: workspace.id, documentId: 'private', actor: identities.owner,
    expectedRevision: null, mutationId: 'first', content: { confidential: 'not administration metadata' },
  });
  assert.equal((await api.request('/api/v1/admin/users')).status, 401);
  assert.equal((await request('/admin/users', 'member')).status, 403);
  assert.equal((await request('/admin/users', 'impostor')).status, 403);
  const ownerUsers = await (await request('/admin/users')).json() as { items: Array<{ subject: string; workspaceCount: number }> };
  assert.deepEqual(ownerUsers.items.map(user => user.subject).sort(), ['member', 'owner']);
  assert.equal(ownerUsers.items.find(user => user.subject === 'member')?.workspaceCount, 1);
  const memberWorkspaces = await (await request('/admin/workspaces?memberIssuer=https%3A%2F%2Ftenant.example.test%2F&memberSubject=member')).json() as { total: number };
  assert.equal(memberWorkspaces.total, 1);
  const ownerWorkspaces = await (await request('/admin/workspaces')).json() as { items: Array<{ id: string }> };
  assert.deepEqual(ownerWorkspaces.items.map(item => item.id), ['managed']);
  assert.equal((await request('/admin/workspaces/unrelated/members')).status, 403);
  const allWorkspaces = await (await request('/admin/workspaces', 'platform')).json() as { items: unknown[]; total: number };
  assert.equal(allWorkspaces.total, 2);
  assert.equal(JSON.stringify(allWorkspaces).includes('confidential'), false);
  const me = await (await request('/me', 'member')).json() as {
    profile: { registeredAt: string }; canAdminister: boolean;
  };
  assert.equal(me.profile.registeredAt, time);
  assert.equal(me.canAdminister, false);
  time = '2026-12-03T12:00:00.000Z';
  assert.equal((await (await request('/me', 'member')).json()).profile.registeredAt, me.profile.registeredAt);
  assert.equal((await request('/me/profile', 'member', 'PUT', { displayName: 'x'.repeat(121) })).status, 400);
  assert.equal((await request('/me/profile', 'member', 'PUT', { displayName: 'x'.repeat(5000) })).status, 413);
  assert.equal((await request('/me/profile', 'member', 'PUT', { displayName: 'Member name' })).status, 200);
  const originalMembers = await (await request('/admin/workspaces/managed/members')).json() as {
    items: Array<{ subject: string; membershipRecordedAt: string }>;
  };
  assert.equal((await request('/admin/workspaces/managed/members', 'platform', 'PUT', {
    issuer, subject: 'member', role: 'admin',
  })).status, 200);
  const members = await (await request('/admin/workspaces/managed/members')).json() as {
    items: Array<{ subject: string; role: string; displayName: string; membershipRecordedAt: string }>;
  };
  assert.equal(members.items.find(user => user.subject === 'member')?.role, 'admin');
  assert.equal(members.items.find(user => user.subject === 'member')?.displayName, 'Member name');
  assert.equal(members.items.find(user => user.subject === 'member')?.membershipRecordedAt,
    originalMembers.items.find(user => user.subject === 'member')?.membershipRecordedAt);
  const privatePath = '/workspaces/managed/documents/private?visibility=draft';
  assert.equal((await request(privatePath, 'owner')).status, 200);
  assert.equal((await request(privatePath, 'platform')).status, 404);
  assert.equal((await request(privatePath, 'member')).status, 404);
  assert.equal((await request('/admin/workspaces/managed/members', 'platform', 'PUT', {
    issuer, subject: 'owner', role: null,
  })).status, 403);
  assert.ok((await storage.listAudit(workspace.id)).some(entry => entry.action === 'membership.set' && entry.actor.subject === 'platform'));
  assert.equal((await request('/admin/users?limit=0')).status, 400);
  const page = await (await request('/admin/workspaces?limit=1', 'platform')).json() as { items: unknown[]; total: number };
  assert.equal(page.items.length, 1);
  assert.equal(page.total, 2);
  assert.equal((await request('/admin/workspaces/unrelated/members', 'owner', 'PUT', {
    issuer, subject: 'member', role: 'admin', platformAdministrator: true,
  })).status, 403);
  await storage.close();
});

test('an instance can restrict creation and assign a manager without granting platform content access', async () => {
  const platform = { issuer: 'https://tenant.example.test/', subject: 'platform' };
  const manager = { issuer: platform.issuer, subject: 'manager' };
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  const api = createWorkspaceApi({
    storage, cursorSecret: 'test-secret-with-more-than-thirty-two-bytes',
    platformAdministrators: [platform], workspaceCreation: 'platform-admin',
    verifier: { async verify(token) { return token === 'platform' ? platform : manager; } },
  });
  const request = (path: string, actor: string, method = 'GET', body?: unknown) => api.request(`/api/v1${path}`, {
    method, headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  await request('/me', 'manager');
  assert.equal((await request('/workspaces', 'manager', 'POST', { name: 'Denied' })).status, 403);
  const response = await request('/workspaces', 'platform', 'POST', { name: 'Assigned', owner: manager });
  assert.equal(response.status, 201);
  const workspace = await response.json() as { id: string };
  const me = await (await request('/me', 'manager')).json() as { workspaces: Array<{ role: string }> };
  assert.equal(me.workspaces[0]?.role, 'owner');
  assert.equal(await storage.getMembership(workspace.id, platform), null);
  assert.equal((await storage.listAudit(workspace.id))[0]?.actor.subject, 'platform');
  await storage.close();
});
