import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import { createAccessTokenVerifier, createOidcProfileResolver, InvalidAccessTokenError } from '@workspace-platform/identity';
import { createSqliteStorage } from '@workspace-platform/storage-sqlite';
import { createWorkspaceApi } from './workspaces.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const domain = process.env.AUTH0_DOMAIN;
const clientId = process.env.AUTH0_CLIENT_ID;
const audience = process.env.AUTH0_AUDIENCE;
const configured = !!(domain && clientId && audience);
if (domain && !/^[a-z0-9.-]+$/iu.test(domain)) throw new Error('AUTH0_DOMAIN must be a hostname without a scheme or path.');
const issuer = domain ? `https://${domain}/` : undefined;
const adminSubjects: unknown = JSON.parse(process.env.PLATFORM_ADMIN_SUBJECTS ?? '[]');
function isAccountIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(subject => typeof subject === 'string' && subject.length > 0);
}
if (!isAccountIdList(adminSubjects)
  || (adminSubjects.length > 0 && !issuer)) throw new Error('PLATFORM_ADMIN_SUBJECTS must be a JSON array of account IDs for the configured issuer.');
const platformAdministrators = adminSubjects.map(subject => ({ issuer: issuer!, subject }));
const workspaceCreation = process.env.WORKSPACE_CREATION_POLICY ?? 'authenticated';
if (workspaceCreation !== 'authenticated' && workspaceCreation !== 'platform-admin') {
  throw new Error('WORKSPACE_CREATION_POLICY must be authenticated or platform-admin.');
}
if (!platformAdministrators.length) console.warn('No platform administrators configured. Workspace managers can administer only their own workspaces.');
const databasePath = resolve(process.env.DATABASE_PATH ?? '.local/workspaces.sqlite');
mkdirSync(dirname(databasePath), { recursive: true });
const storage = createSqliteStorage(new DatabaseSync(databasePath));
storage.migrate();
let operator: string | undefined;
if (process.argv.includes('--apply-administration-configuration')) {
  const user = userInfo();
  operator = user.uid >= 0 ? `os-uid:${user.uid}` : `os-user:${user.username}`;
}
storage.recordAdministrationConfiguration(platformAdministrators, workspaceCreation, new Date().toISOString(), operator);
const cursorSecret = process.env.CURSOR_SECRET ?? randomBytes(32).toString('base64url');
if (!process.env.CURSOR_SECRET) console.warn('Using a temporary cursor secret; restarting invalidates sync cursors.');
if (!configured) console.warn('Auth0 is not configured. Set AUTH0_DOMAIN, AUTH0_CLIENT_ID, and AUTH0_AUDIENCE in .env.');
const verifier = configured && issuer && audience
  ? createAccessTokenVerifier({ issuer, audience, jwksUrl: `${issuer}.well-known/jwks.json` })
  : { async verify(): Promise<never> { throw new InvalidAccessTokenError(); } };
const resolveProfile = configured && issuer
  ? createOidcProfileResolver({ issuer, userInfoUrl: `${issuer}userinfo` }) : undefined;
const api = createWorkspaceApi({ storage, verifier, cursorSecret, platformAdministrators, workspaceCreation, resolveProfile });
api.get('/api/v1/config', (context) => context.json(configured
  ? { configured: true, issuer, clientId, audience, profileSyncEnabled: true }
  : { configured: false }));
const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
const server = serve({ fetch: api.fetch, hostname: '127.0.0.1', port }, () => {
  console.log(`Workspace API listening on http://127.0.0.1:${port}`);
});
function shutdown() {
  server.close(() => { storage.close(); });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
