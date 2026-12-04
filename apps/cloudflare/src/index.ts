import { createAccessTokenVerifier, createOidcProfileResolver } from '../../../packages/identity/src/index.js';
import type { D1Database } from '../../../packages/storage-d1/src/index.js';
import { createD1Storage } from '../../../packages/storage-d1/src/index.js';
import { parsePlatformAdminSubjects, parsePrivacyOperators, parseUiConfig } from '../../api/src/runtime-config.js';
import { createWorkspaceApi } from '../../api/src/workspaces.js';
import { AdministrationConfigurationError } from '../../../packages/storage-contract/src/index.js';

class StorageUnavailableError extends Error {}

export interface WorkerEnv {
  DB: D1Database;
  ASSETS: { fetch(request: Request): Promise<Response> };
  OIDC_ISSUER: string;
  OIDC_CLIENT_ID: string;
  OIDC_AUDIENCE: string;
  OIDC_JWKS_URL?: string;
  OIDC_USERINFO_URL?: string;
  CURSOR_SECRET: string;
  PLATFORM_ADMIN_SUBJECTS?: string;
  PRIVACY_OPERATORS_JSON?: string;
  WORKSPACE_CREATION_POLICY?: string;
  UI_LOCALE?: string;
  UI_MESSAGES_JSON?: string;
}

function httpsUrl(value: string, label: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${label} must be an HTTPS URL.`);
  return url.href;
}

async function apiFor(env: WorkerEnv) {
  const issuer = httpsUrl(env.OIDC_ISSUER, 'OIDC_ISSUER');
  const clientId = env.OIDC_CLIENT_ID?.trim();
  const audience = env.OIDC_AUDIENCE?.trim();
  if (!clientId || !audience || !env.CURSOR_SECRET || new TextEncoder().encode(env.CURSOR_SECRET).length < 32) {
    throw new Error('OIDC configuration and a stable cursor secret of at least 32 bytes are required.');
  }
  const jwksUrl = httpsUrl(env.OIDC_JWKS_URL || new URL('.well-known/jwks.json', issuer).href, 'OIDC_JWKS_URL');
  const userInfoUrl = httpsUrl(env.OIDC_USERINFO_URL || new URL('userinfo', issuer).href, 'OIDC_USERINFO_URL');
  const subjects = parsePlatformAdminSubjects(env.PLATFORM_ADMIN_SUBJECTS);
  const privacyOperators = parsePrivacyOperators(env.PRIVACY_OPERATORS_JSON);
  const uiConfig = parseUiConfig(env.UI_LOCALE, env.UI_MESSAGES_JSON);
  const workspaceCreation = env.WORKSPACE_CREATION_POLICY ?? 'authenticated';
  if (workspaceCreation !== 'authenticated' && workspaceCreation !== 'platform-admin') {
    throw new Error('WORKSPACE_CREATION_POLICY must be authenticated or platform-admin.');
  }
  const storage = createD1Storage(env.DB);
  const platformAdministrators = subjects.map(subject => ({ issuer, subject }));
  try {
    await storage.recordAdministrationConfiguration(platformAdministrators, workspaceCreation, new Date().toISOString());
  } catch (error) {
    if (error instanceof AdministrationConfigurationError) throw error;
    throw new StorageUnavailableError('Administration configuration storage is unavailable.', { cause: error });
  }
  const api = createWorkspaceApi({
    storage,
    verifier: createAccessTokenVerifier({ issuer, audience, jwksUrl }),
    resolveProfile: createOidcProfileResolver({ issuer, userInfoUrl }),
    cursorSecret: env.CURSOR_SECRET,
    platformAdministrators,
    privacyOperators,
    workspaceCreation,
  });
  api.get('/api/v1/config', context => context.json({
    configured: true, issuer, clientId, audience, profileSyncEnabled: true, ...uiConfig,
  }));
  return api;
}

async function serveAsset(request: Request, env: WorkerEnv): Promise<Response> {
  const url = new URL(request.url);
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Not Found', { status: 404 });
  if (url.pathname === '/admin') return Response.redirect(new URL('/admin/', url), 302);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return new Response('Not Found', { status: 404 });
  }
  if (pathname.split('/').some(segment => segment === '..' || segment === '.') || pathname.includes('\\')) {
    return new Response('Not Found', { status: 404 });
  }
  const response = await env.ASSETS.fetch(request);
  if (response.status !== 404) return response;
  const lastSegment = pathname.split('/').at(-1) ?? '';
  if (lastSegment.includes('.')) return response;
  url.pathname = '/index.html';
  url.search = '';
  return env.ASSETS.fetch(new Request(url, { method: request.method, headers: request.headers }));
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const path = new URL(request.url).pathname;
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(path);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (decodedPath === '/api' || decodedPath.startsWith('/api/')) {
      try {
        return await (await apiFor(env)).fetch(request);
      } catch (error) {
        return Response.json({ error: { code: error instanceof StorageUnavailableError
          ? 'storage_unavailable' : 'configuration_error' } }, { status: 503 });
      }
    }
    return serveAsset(request, env);
  },
};
