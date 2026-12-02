import { decodeProtectedHeader, importJWK, jwtVerify, type JWK } from 'jose';

export interface OidcProviderConfig {
  issuer: string;
  audience: string;
  jwksUrl: string;
}

export interface AccessTokenPrincipal {
  issuer: string;
  subject: string;
  verifiedEmail?: string;
}

export class InvalidAccessTokenError extends Error {
  constructor() {
    super('Bearer access token is invalid.');
    this.name = 'InvalidAccessTokenError';
  }
}

export interface AccessTokenVerifier {
  verify(token: string): Promise<AccessTokenPrincipal>;
}

export interface OidcProfile {
  displayName?: string;
  verifiedEmail?: string;
}

export type OidcProfileResolver = (token: string, principal: AccessTokenPrincipal) => Promise<OidcProfile>;

export interface AccessTokenVerifierOptions {
  fetch?: typeof fetch;
  now?: () => number;
  cacheTtlMs?: number;
  clockToleranceSeconds?: number;
}

interface CachedKeys {
  keys: Map<string, JWK>;
  fetchedAt: number;
  expiresAt: number;
}

const MAX_JWKS_BYTES = 64 * 1024;
const MAX_JWKS_KEYS = 50;
const MAX_TOKEN_LENGTH = 16 * 1024;
const MAX_CACHE_TTL_MS = 5 * 60 * 1000;
const KEY_REFRESH_COOLDOWN_MS = 30 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateHttpsUrl(value: string, label: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error(`${label} must use HTTPS.`);
  return url;
}

async function readBoundedBody(response: Response, label = 'JWKS'): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_JWKS_BYTES) {
    throw new Error(`${label} response exceeds the configured size limit.`);
  }
  if (!response.body) throw new Error(`${label} response has no body.`);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_JWKS_BYTES) {
      await reader.cancel();
      throw new Error(`${label} response exceeds the configured size limit.`);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export function createOidcProfileResolver(
  config: { issuer: string; userInfoUrl: string },
  options: Pick<AccessTokenVerifierOptions, 'fetch'> = {},
): OidcProfileResolver {
  const issuer = validateHttpsUrl(config.issuer, 'OIDC issuer').toString();
  const userInfoUrl = validateHttpsUrl(config.userInfoUrl, 'UserInfo URL');
  const fetcher = options.fetch ?? fetch;
  return async (token, principal) => {
    if (principal.issuer !== issuer) throw new Error('UserInfo issuer does not match the authenticated account.');
    const response = await fetcher(userInfoUrl, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`UserInfo request failed with status ${response.status}.`);
    const profile: unknown = JSON.parse(await readBoundedBody(response, 'UserInfo'));
    if (!isRecord(profile) || profile.sub !== principal.subject) {
      throw new Error('UserInfo subject does not match the authenticated account.');
    }
    return {
      ...(typeof profile.name === 'string' && profile.name.trim()
        ? { displayName: profile.name.trim().slice(0, 120) } : {}),
      ...(typeof profile.email === 'string' && profile.email.trim() && profile.email.length <= 320 && profile.email_verified === true
        ? { verifiedEmail: profile.email.trim() } : {}),
    };
  };
}

function parseJwks(body: string): Map<string, JWK> {
  const value: unknown = JSON.parse(body);
  if (!isRecord(value) || !Array.isArray(value.keys) || value.keys.length > MAX_JWKS_KEYS) {
    throw new Error('JWKS response has an invalid shape.');
  }

  const keys = new Map<string, JWK>();
  for (const key of value.keys) {
    if (!isRecord(key) || key.kty !== 'RSA' || key.alg !== 'RS256' || key.use !== 'sig'
      || typeof key.kid !== 'string' || !key.kid || typeof key.n !== 'string' || typeof key.e !== 'string'
      || 'd' in key) {
      continue;
    }
    if (keys.has(key.kid)) throw new Error('JWKS response contains duplicate key IDs.');
    keys.set(key.kid, {
      kty: 'RSA',
      kid: key.kid,
      alg: 'RS256',
      use: 'sig',
      n: key.n,
      e: key.e,
    });
  }
  return keys;
}

export function createAccessTokenVerifier(
  config: OidcProviderConfig,
  options: AccessTokenVerifierOptions = {},
): AccessTokenVerifier {
  const issuer = validateHttpsUrl(config.issuer, 'OIDC issuer').toString();
  const jwksUrl = validateHttpsUrl(config.jwksUrl, 'JWKS URL');
  if (!config.audience.trim()) throw new Error('OIDC audience is required.');

  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const cacheTtlMs = Math.min(Math.max(options.cacheTtlMs ?? MAX_CACHE_TTL_MS, 1_000), MAX_CACHE_TTL_MS);
  const clockToleranceSeconds = Math.min(Math.max(options.clockToleranceSeconds ?? 5, 0), 30);
  let cache: CachedKeys | undefined;
  let pending: Promise<CachedKeys> | undefined;

  async function loadKeys(force = false): Promise<CachedKeys> {
    if (!force && cache && now() < cache.expiresAt) return cache;
    if (force && cache && now() - cache.fetchedAt < KEY_REFRESH_COOLDOWN_MS) return cache;
    if (pending) return pending;
    pending = (async () => {
      const response = await fetcher(jwksUrl, { signal: AbortSignal.timeout(5_000) });
      if (!response.ok) throw new Error(`JWKS request failed with status ${response.status}.`);
      const keys = parseJwks(await readBoundedBody(response));
      const fetchedAt = now();
      cache = { keys, fetchedAt, expiresAt: fetchedAt + cacheTtlMs };
      return cache;
    })();
    try {
      return await pending;
    } finally {
      pending = undefined;
    }
  }

  return {
    async verify(token) {
      if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
        throw new InvalidAccessTokenError();
      }
      let header: ReturnType<typeof decodeProtectedHeader>;
      try {
        header = decodeProtectedHeader(token);
      } catch {
        throw new InvalidAccessTokenError();
      }
      if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
        throw new InvalidAccessTokenError();
      }

      let keys = await loadKeys();
      let jwk = keys.keys.get(header.kid);
      if (!jwk && now() - keys.fetchedAt >= KEY_REFRESH_COOLDOWN_MS) {
        keys = await loadKeys(true);
        jwk = keys.keys.get(header.kid);
      }
      if (!jwk) throw new InvalidAccessTokenError();

      const key = await importJWK(jwk, 'RS256');
      let payload;
      try {
        ({ payload } = await jwtVerify(token, key, {
          algorithms: ['RS256'],
          issuer,
          audience: config.audience,
          currentDate: new Date(now()),
          clockTolerance: clockToleranceSeconds,
          requiredClaims: ['exp', 'sub'],
        }));
      } catch {
        throw new InvalidAccessTokenError();
      }
      const hasAccessTokenClaims = typeof payload.scope === 'string'
        || (Array.isArray(payload.permissions) && payload.permissions.every((permission) => typeof permission === 'string'));
      if (typeof payload.sub !== 'string' || !payload.sub || 'nonce' in payload || !hasAccessTokenClaims) {
        throw new InvalidAccessTokenError();
      }
      return {
        issuer,
        subject: payload.sub,
        ...(typeof payload.email === 'string' && payload.email_verified === true
          ? { verifiedEmail: payload.email }
          : {}),
      };
    },
  };
}
