import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { userInfo } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { serve } from '@hono/node-server';
import { createAccessTokenVerifier, createOidcProfileResolver, InvalidAccessTokenError } from '@workspace-platform/identity';
import { createPostgresStorage } from '@workspace-platform/storage-postgres';
import { createSqliteStorage } from '@workspace-platform/storage-sqlite';
import type { WorkspaceStorage } from '@workspace-platform/storage-contract';
import { createWorkspaceApi } from './workspaces.js';
import { parsePrivacyOperators, parseUiConfig } from './runtime-config.js';

if (existsSync('.env')) process.loadEnvFile('.env');

const domain = process.env.AUTH0_DOMAIN;
if (domain && !/^[a-z0-9.-]+$/iu.test(domain)) throw new Error('AUTH0_DOMAIN must be a hostname without a scheme or path.');
const issuer = process.env.OIDC_ISSUER || (domain ? `https://${domain}/` : undefined);
const clientId = process.env.OIDC_CLIENT_ID || process.env.AUTH0_CLIENT_ID;
const audience = process.env.OIDC_AUDIENCE || process.env.AUTH0_AUDIENCE;
const jwksUrl = process.env.OIDC_JWKS_URL || (issuer ? new URL('.well-known/jwks.json', issuer).href : undefined);
const userInfoUrl = process.env.OIDC_USERINFO_URL || (issuer ? new URL('userinfo', issuer).href : undefined);
const configured = !!(issuer && clientId && audience && jwksUrl);
for (const [name, value] of [['OIDC_ISSUER', issuer], ['OIDC_JWKS_URL', jwksUrl], ['OIDC_USERINFO_URL', userInfoUrl]] as const) {
  if (value) {
    const url = new URL(value);
    if (url.protocol !== 'https:' && process.env.NODE_ENV === 'production') {
      throw new Error(`${name} must use HTTPS in production.`);
    }
  }
}

function isAccountIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(subject => typeof subject === 'string' && subject.length > 0);
}
function parseAccountIds(variable: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(process.env[variable] ?? '[]');
  } catch {
    throw new Error(`${variable} must be a JSON array of account IDs.`);
  }
  if (!isAccountIdList(value) || (value.length > 0 && !issuer)) {
    throw new Error(`${variable} must be a JSON array of account IDs for the configured issuer.`);
  }
  return value;
}

const platformAdministrators = parseAccountIds('PLATFORM_ADMIN_SUBJECTS').map(subject => ({ issuer: issuer!, subject }));
const privacyOperators = parsePrivacyOperators(process.env.PRIVACY_OPERATORS_JSON);
const uiConfig = parseUiConfig(process.env.UI_LOCALE, process.env.UI_MESSAGES_JSON || undefined);
const workspaceCreation = process.env.WORKSPACE_CREATION_POLICY ?? 'authenticated';
if (workspaceCreation !== 'authenticated' && workspaceCreation !== 'platform-admin') {
  throw new Error('WORKSPACE_CREATION_POLICY must be authenticated or platform-admin.');
}
if (!platformAdministrators.length) console.warn('No platform administrators configured. Workspace managers can administer only their own workspaces.');

const provider = process.env.DATABASE_PROVIDER ?? 'sqlite';
if (provider !== 'sqlite' && provider !== 'postgres') {
  throw new Error('DATABASE_PROVIDER must be sqlite or postgres.');
}
let storage: WorkspaceStorage;
if (provider === 'postgres') {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required when DATABASE_PROVIDER=postgres.');
  storage = createPostgresStorage({
    connectionString,
    ...(process.env.DATABASE_SSL === 'require' ? { ssl: { rejectUnauthorized: true } } : {}),
  });
} else {
  const databasePath = resolve(process.env.DATABASE_PATH ?? '.local/workspaces.sqlite');
  mkdirSync(dirname(databasePath), { recursive: true });
  storage = createSqliteStorage(new DatabaseSync(databasePath));
}
await storage.migrate();

let operator: string | undefined;
if (process.argv.includes('--apply-administration-configuration')) {
  const user = userInfo();
  operator = user.uid >= 0 ? `os-uid:${user.uid}` : `os-user:${user.username}`;
}
await storage.recordAdministrationConfiguration(
  platformAdministrators,
  workspaceCreation,
  new Date().toISOString(),
  operator,
);
const cursorSecret = process.env.CURSOR_SECRET ?? randomBytes(32).toString('base64url');
if (!process.env.CURSOR_SECRET) console.warn('Using a temporary cursor secret; restarting invalidates sync cursors.');
if (!configured) console.warn('OIDC is not configured. Set OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_AUDIENCE, and OIDC_JWKS_URL (or the AUTH0_* equivalents).');
const verifier = configured && issuer && audience && jwksUrl
  ? createAccessTokenVerifier({ issuer, audience, jwksUrl })
  : { async verify(): Promise<never> { throw new InvalidAccessTokenError(); } };
const resolveProfile = configured && issuer && userInfoUrl
  ? createOidcProfileResolver({ issuer, userInfoUrl }) : undefined;
const api = createWorkspaceApi({
  storage, verifier, cursorSecret, platformAdministrators, privacyOperators, workspaceCreation, resolveProfile,
});
api.get('/api/v1/config', (context) => context.json(configured
  ? { configured: true, issuer, clientId, audience, profileSyncEnabled: true, ...uiConfig }
  : { configured: false, ...uiConfig }));

const contentTypes: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};
const staticDirectory = resolve(process.env.STATIC_DIR ?? 'apps/platform/dist');
api.notFound(async (context) => {
  const pathname = context.req.path;
  if (pathname === '/admin') return context.redirect('/admin/');
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    return context.json({ error: { code: 'not_found' } }, 404);
  }
  let requested: string;
  try {
    requested = decodeURIComponent(pathname);
  } catch {
    return context.text('Not Found', 404);
  }
  const file = resolve(staticDirectory, requested.replace(/^\/+/u, ''));
  if (file !== staticDirectory && !file.startsWith(`${staticDirectory}${sep}`)) {
    return context.text('Not Found', 404);
  }
  try {
    const content = await readFile(file);
    return new Response(content, {
      headers: { 'content-type': contentTypes[extname(file)] ?? 'application/octet-stream' },
    });
  } catch {
    if (extname(requested)) return context.text('Not Found', 404);
    try {
      return new Response(await readFile(resolve(staticDirectory, 'index.html')), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    } catch {
      return context.text('Not Found', 404);
    }
  }
});

const port = Number(process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
const hostname = process.env.HOST ?? '127.0.0.1';
const server = serve({ fetch: api.fetch, hostname, port }, () => {
  console.log(`Workspace API listening on http://${hostname}:${port}`);
});
function shutdown() {
  server.close(() => {
    void storage.close().catch(error => {
      console.error('Storage shutdown failed.', error);
      process.exitCode = 1;
    });
  });
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
