import { DatabaseSync } from 'node:sqlite';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import type { DocumentRecord } from '../../packages/storage-contract/src/index.js';
import { InvalidAccessTokenError } from '../../packages/identity/src/index.js';
import { createWorkspaceApi } from '../../apps/api/src/workspaces.js';
import { createSqliteStorage } from '../../packages/storage-sqlite/src/index.js';

const issuer = 'https://identity.example.test/';
const origin = 'http://127.0.0.1:5180';
const actors = {
  owner: { issuer, subject: 'owner', verifiedEmail: 'owner@example.test' },
  editor: { issuer, subject: 'editor', verifiedEmail: 'editor@example.test' },
};
type Actor = keyof typeof actors;

async function createFixture() {
  const storage = createSqliteStorage(new DatabaseSync(':memory:'));
  await storage.migrate();
  let serverOffset = 0;
  let locale = 'en';
  let messages: Record<string, string> = {};
  const api = createWorkspaceApi({
    storage, cursorSecret: 'browser-fixture-secret-at-least-thirty-two-bytes',
    privacyOperators: [actors.owner],
    now: () => new Date(Date.now() + serverOffset).toISOString(),
    verifier: { async verify(token) {
      if (token !== 'owner' && token !== 'editor') throw new InvalidAccessTokenError();
      return actors[token];
    } },
  });
  api.get('/api/v1/config', context => context.json({
    configured: true, issuer, clientId: 'browser-fixture', audience: 'browser-api',
    locale, messages,
  }));
  async function request<T>(path: string, actor: Actor = 'owner', method = 'GET', body?: unknown): Promise<T> {
    const response = await api.request(`/api/v1${path}`, {
      method, headers: { authorization: `Bearer ${actor}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`Fixture API ${method} ${path}: ${response.status} ${await response.text()}`);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }
  const workspace = await request<{ id: string }>('/workspaces', 'owner', 'POST', { name: 'Concurrent editing' });
  const path = `/workspaces/${workspace.id}`;
  await request(`${path}/members/editor`, 'owner', 'PUT', { issuer, role: 'editor' });
  const [document] = await request<DocumentRecord[]>(`${path}/collections`, 'owner', 'POST', {
    documents: [{ title: 'Shared draft', notes: 'original' }],
  });
  const documentPath = `${path}/documents/${document.id}`;
  const grant = (permission: 'read' | 'edit', granted: boolean) => request(`${documentPath}/grants`, 'owner', 'PUT', {
    ...actors.editor, permission, granted,
  });
  await grant('edit', true);
  return {
    api, storage, request, workspacePath: path, workspaceId: workspace.id, documentPath,
    advanceServerTime: (milliseconds: number) => { serverOffset += milliseconds; },
    configureUi: (language: string, catalog: Record<string, string>) => { locale = language; messages = catalog; },
    grant,
    read: () => request<DocumentRecord>(`${documentPath}?visibility=draft`),
    save: (revision: number, notes: string, actor: Actor = 'owner') => request<DocumentRecord>(documentPath, actor, 'PUT', {
      expectedRevision: revision, mutationId: crypto.randomUUID(), content: { title: 'Shared draft', notes },
    }),
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;
export const test = base.extend<{ workspace: Omit<Fixture, 'storage' | 'api'> & { openEditor: (actor: Actor) => Promise<Page> } }>({
  workspace: async ({ browser, viewport, colorScheme }, use) => {
    const fixture = await createFixture();
    const contexts: BrowserContext[] = [];
    const browserErrors: string[] = [];
    try {
      await use({
        ...fixture,
        openEditor: async actor => {
          const context = await browser.newContext({ viewport, colorScheme });
          contexts.push(context);
          await context.route('**/*', async route => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.origin === new URL(issuer).origin) {
              if (url.pathname === '/authorize') return route.fulfill({ status: 302, headers: {
                location: `${origin}/callback?code=fixture&state=${url.searchParams.get('state')}`,
              } });
              if (url.pathname === '/oauth/token') return route.fulfill({
                json: { access_token: actor, token_type: 'Bearer', expires_in: 3600 },
                headers: { 'access-control-allow-origin': origin },
              });
            }
            if (url.origin === origin && url.pathname.startsWith('/api/v1/')) {
              const response = await fixture.api.request(url.pathname + url.search, {
                method: request.method(), headers: request.headers(),
                ...(['GET', 'HEAD'].includes(request.method()) ? {} : { body: request.postData() }),
              });
              return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
            }
            if (url.origin === origin) return route.continue();
            throw new Error(`Unexpected external browser request: ${url.origin}${url.pathname}`);
          });
          const page = await context.newPage();
          page.on('pageerror', error => browserErrors.push(error.message));
          await page.clock.install();
          await page.goto(`${origin}/app/?workspace=${fixture.workspaceId}`);
          await page.getByRole('button', { name: 'Log in via Auth0', exact: true }).click();
          await expect(page.locator('.workspace h2')).toHaveText('Concurrent editing');
          await page.getByRole('button', { name: 'Shared draft', exact: true }).click();
          await expect(page.locator('#document-json')).toBeEditable();
          await expect(page.getByRole('button', { name: 'Refresh workspace', exact: true })).toBeEnabled();
          return page;
        },
      });
      expect(browserErrors).toEqual([]);
    } finally {
      await Promise.all(contexts.map(context => context.close()));
      await fixture.storage.close();
    }
  },
});

export { expect } from '@playwright/test';
