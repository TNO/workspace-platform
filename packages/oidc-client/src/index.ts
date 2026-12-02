export interface OidcClientConfig {
  issuer: string;
  clientId: string;
  authorizationUrl: string;
  tokenUrl: string;
  redirectUri: string;
  audience: string;
  scope?: string;
}

export interface OidcClientOptions {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  navigate: (url: string) => void;
  fetch?: typeof fetch;
  crypto?: Crypto;
  now?: () => number;
}

export interface OidcClient {
  startLogin(): Promise<string>;
  completeAuthorization(callbackUrl: string): Promise<void>;
  getAccessToken(): string | undefined;
  clear(): void;
}

const STATE_KEY = 'oidc:state';
const VERIFIER_KEY = 'oidc:code-verifier';
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 24 * 60 * 60;

function validateHttpsUrl(value: string, label: string): URL {
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error(`${label} must use HTTPS.`);
  return url;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '');
}

function randomToken(cryptoProvider: Crypto): string {
  const bytes = new Uint8Array(32);
  cryptoProvider.getRandomValues(bytes);
  return base64Url(bytes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createOidcClient(config: OidcClientConfig, options: OidcClientOptions): OidcClient {
  validateHttpsUrl(config.issuer, 'OIDC issuer');
  const authorizationUrl = validateHttpsUrl(config.authorizationUrl, 'Authorization URL');
  const tokenUrl = validateHttpsUrl(config.tokenUrl, 'Token URL');
  const redirectUri = new URL(config.redirectUri);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(redirectUri.hostname);
  if (redirectUri.protocol !== 'https:' && !(redirectUri.protocol === 'http:' && loopback)) {
    throw new Error('Redirect URI must use HTTPS, except on loopback development hosts.');
  }
  if (!config.clientId.trim() || !config.audience.trim()) {
    throw new Error('OIDC client ID and API audience are required.');
  }

  const cryptoProvider = options.crypto ?? globalThis.crypto;
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  let accessToken: string | undefined;
  let expiresAt = 0;

  return {
    async startLogin() {
      const state = randomToken(cryptoProvider);
      const verifier = randomToken(cryptoProvider);
      const digest = await cryptoProvider.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
      const url = new URL(authorizationUrl);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('redirect_uri', config.redirectUri);
      url.searchParams.set('scope', config.scope ?? 'openid profile');
      url.searchParams.set('audience', config.audience);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('code_challenge', base64Url(new Uint8Array(digest)));
      options.storage.setItem(STATE_KEY, state);
      options.storage.setItem(VERIFIER_KEY, verifier);
      options.navigate(url.toString());
      return url.toString();
    },
    async completeAuthorization(callbackUrl) {
      const callback = new URL(callbackUrl);
      const state = callback.searchParams.get('state');
      const code = callback.searchParams.get('code');
      const expectedState = options.storage.getItem(STATE_KEY);
      const verifier = options.storage.getItem(VERIFIER_KEY);
      options.storage.removeItem(STATE_KEY);
      options.storage.removeItem(VERIFIER_KEY);
      if (callback.origin !== redirectUri.origin || callback.pathname !== redirectUri.pathname
        || !state || state !== expectedState || !code || !verifier) {
        throw new Error('OIDC authorization response could not be verified.');
      }
      if (callback.searchParams.has('error')) {
        throw new Error('OIDC authorization was not completed.');
      }

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: config.clientId,
        code,
        redirect_uri: config.redirectUri,
        code_verifier: verifier,
      });
      const response = await fetcher(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body,
      });
      if (!response.ok) throw new Error(`OIDC token exchange failed with status ${response.status}.`);
      const result: unknown = await response.json();
      if (!isRecord(result) || typeof result.access_token !== 'string' || !result.access_token
        || typeof result.token_type !== 'string' || result.token_type.toLowerCase() !== 'bearer'
        || typeof result.expires_in !== 'number' || !Number.isFinite(result.expires_in)
        || result.expires_in <= 0 || result.expires_in > MAX_ACCESS_TOKEN_LIFETIME_SECONDS) {
        throw new Error('OIDC token response is invalid.');
      }
      accessToken = result.access_token;
      expiresAt = now() + result.expires_in * 1000;
    },
    getAccessToken() {
      if (!accessToken || now() >= expiresAt) {
        accessToken = undefined;
        expiresAt = 0;
        return undefined;
      }
      return accessToken;
    },
    clear() {
      accessToken = undefined;
      expiresAt = 0;
      options.storage.removeItem(STATE_KEY);
      options.storage.removeItem(VERIFIER_KEY);
    },
  };
}
