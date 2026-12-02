import m from 'mithril';
import { createOidcClient, type OidcClient } from '@workspace-platform/oidc-client';
import type { DocumentRecord, ManagedWorkspace, WorkspaceDocument } from '@workspace-platform/storage-contract';
import './styles.css';

interface Session {
  issuer: string;
  subject: string;
  workspaces: ManagedWorkspace[];
}
interface PublicConfig {
  configured: boolean;
  issuer?: string;
  clientId?: string;
  audience?: string;
}
interface VisibleDocument extends DocumentRecord {
  draft: boolean;
  received: boolean;
  editable: boolean;
}

let client: OidcClient | undefined;
let session: Session | undefined;
let config: PublicConfig | undefined;
let workspace: ManagedWorkspace | undefined;
let documents: VisibleDocument[] = [];
let selected: VisibleDocument | undefined;
let text = '';
let savedText = '';
let latest: VisibleDocument | undefined;
let stale = false;
let cursor = '';
let busy = false;
let error = '';
let message = '';
let workspaceName = '';
let workspaceDescription = '';
let memberSubject = '';
let memberRole = 'editor';
let grantSubject = '';
let grantPermission = 'edit';
let presenceCount = 0;
let consumer = window.location.pathname.startsWith('/app');

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`Request failed (${status}: ${code}).`);
  }
}

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const token = client?.getAccessToken();
  if (!token) throw new Error('Your session has expired. Sign in again; unsaved edits are still in the editor.');
  const response = await fetch(`/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const result = await response.json() as { error?: { code?: string } };
    throw new ApiError(response.status, result.error?.code ?? 'request_failed');
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}

async function run(action: () => Promise<void>): Promise<void> {
  busy = true;
  error = '';
  message = '';
  m.redraw();
  try {
    await action();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : 'The operation failed. Please retry.';
  } finally {
    busy = false;
    m.redraw();
  }
}

function unsaved(): boolean {
  return text !== savedText;
}

function markStale(): void {
  stale = true;
  documents = [];
  if (!unsaved()) {
    selected = undefined;
    latest = undefined;
    text = savedText = '';
  }
}

function mayLeave(): boolean {
  return !unsaved() || window.confirm('Discard your unsaved document edits?');
}

async function loadWorkspace(next: ManagedWorkspace, preserveEdits = false): Promise<void> {
  const [drafts, snapshot, received] = await Promise.all([
    api<WorkspaceDocument[]>(`/workspaces/${next.id}/documents`),
    api<{ documents: DocumentRecord[]; cursor: string }>(`/workspaces/${next.id}/sync`),
    next.role === 'admin' ? Promise.resolve([] as DocumentRecord[])
      : api<DocumentRecord[]>(`/workspaces/${next.id}/received`),
  ]);
  const combined = new Map<string, VisibleDocument>();
  for (const document of snapshot.documents) combined.set(document.id, { ...document, draft: false, received: false, editable: false });
  for (const document of drafts) combined.set(document.id, { ...document, draft: true, received: false, editable: document.permission === 'edit' });
  for (const document of received) combined.set(document.id, { ...document, draft: false, received: true, editable: false });
  if (preserveEdits && selected) {
    const current = combined.get(selected.id);
    if (!current?.draft) {
      markStale();
      throw new Error('Document access was removed. Your unsaved edits are preserved; copy them before leaving.');
    }
    selected = { ...selected, editable: current.editable };
    latest = current.revision !== selected.revision ? current : undefined;
  } else {
    selected = undefined;
    latest = undefined;
    text = savedText = '';
    presenceCount = 0;
  }
  workspace = next;
  documents = [...combined.values()];
  cursor = snapshot.cursor;
  stale = false;
}

async function refreshRoles(): Promise<void> {
  session = await api<Session>('/me');
  if (workspace) {
    const current = session.workspaces.find(({ id }) => id === workspace?.id);
    if (current) workspace = current;
    else markStale();
  }
}

async function refreshWorkspace(): Promise<void> {
  const id = workspace?.id;
  if (!id) return;
  await refreshRoles();
  const current = session?.workspaces.find((item) => item.id === id);
  if (!current) throw new Error('Workspace access was removed. Copy your unsaved edits before leaving.');
  await loadWorkspace(current, unsaved());
  message = 'Workspace access and roles refreshed. Unsaved edits are preserved.';
}

async function createWorkspace(): Promise<void> {
  const created = await api<{ id: string }>('/workspaces', 'POST', {
    name: workspaceName, description: workspaceDescription,
  });
  await refreshRoles();
  const next = session?.workspaces.find(({ id }) => id === created.id);
  if (!next) throw new Error('Workspace was created, but its role could not be loaded. Refresh your roles.');
  await loadWorkspace(next);
  workspaceName = workspaceDescription = '';
  message = 'Workspace created. You are its owner and manager.';
}

async function importFile(event: Event): Promise<void> {
  const input = event.currentTarget as HTMLInputElement;
  const file = input.files?.[0];
  if (!file || !workspace) return;
  const target = workspace;
  if (!mayLeave()) { input.value = ''; return; }
  await run(async () => {
    if (file.size > 1_000_000) throw new Error('Choose a JSON file smaller than 1 MB.');
    const value: unknown = JSON.parse(await file.text());
    const entries = Array.isArray(value) ? value : [value];
    if (entries.length < 1 || entries.length > 100) throw new Error('Import between 1 and 100 documents at a time.');
    await api(`/workspaces/${target.id}/collections`, 'POST', { documents: entries });
    await loadWorkspace(target);
    message = `Imported ${entries.length} draft document(s). You are the initial custodian.`;
  });
  input.value = '';
}

function chooseDocument(document: VisibleDocument): void {
  if (!mayLeave()) return;
  selected = document;
  latest = undefined;
  text = savedText = JSON.stringify(document.content, null, 2);
  presenceCount = 0;
}

async function saveDocument(): Promise<void> {
  if (!selected || !workspace) return;
  const document = selected;
  try {
    const saved = await api<DocumentRecord>(`/workspaces/${workspace.id}/documents/${document.id}`, 'PUT', {
      expectedRevision: document.revision, mutationId: crypto.randomUUID(), content: JSON.parse(text),
    });
    selected = { ...saved, draft: true, received: false, editable: true };
    documents = documents.map((item) => item.id === saved.id ? selected! : item);
    savedText = text;
    message = 'Draft saved.';
  } catch (cause) {
    if (!(cause instanceof ApiError) || cause.status !== 409) throw cause;
    const current = await api<DocumentRecord>(`/workspaces/${workspace.id}/documents/${document.id}?visibility=draft`);
    latest = { ...current, draft: true, received: false, editable: document.editable };
    error = 'Someone saved a newer revision. Your unsaved edits are preserved. Compare both versions before resolving.';
  }
}

async function checkAccess(): Promise<void> {
  if (!workspace || busy || stale) return;
  const target = workspace;
  try {
    const result = await api<{ resetRequired: boolean; cursor: string | null }>(
      `/workspaces/${target.id}/sync?cursor=${encodeURIComponent(cursor)}`);
    if (workspace !== target) return;
    if (result.resetRequired) {
      markStale();
      message = 'Access changed. Refresh the workspace before continuing. Unsaved edits are preserved.';
    } else {
      if (result.cursor) cursor = result.cursor;
    }
  } catch (cause) {
    if (workspace !== target) return;
    markStale();
    error = cause instanceof Error ? cause.message : 'Could not check workspace access.';
  }
  m.redraw();
}

async function updatePresence(): Promise<void> {
  if (!selected?.editable || !workspace || busy || stale) return;
  const document = selected;
  const target = workspace;
  try {
    await api(`/workspaces/${target.id}/documents/${document.id}/presence`, 'POST');
    const active = await api<Array<{ issuer: string; subject: string }>>(
      `/workspaces/${target.id}/documents/${document.id}/presence`);
    if (selected !== document || workspace !== target) return;
    presenceCount = active.filter((actor) => actor.issuer !== session?.issuer || actor.subject !== session?.subject).length;
  } catch (cause) {
    error = cause instanceof Error ? cause.message : 'Could not update presence.';
  }
  m.redraw();
}

function field(id: string, label: string, value: string, update: (value: string) => void, required = true) {
  return m('label.field', { for: id }, [
    m('span', label),
    m('input', { id, type: 'text', value, required, disabled: busy,
      oninput: (event: Event) => update((event.target as HTMLInputElement).value) }),
  ]);
}

function title(document: DocumentRecord): string {
  const value = document.content;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.title === 'string') return value.title;
    if (typeof value.name === 'string') return value.name;
  }
  return document.id;
}

const App: m.Component = {
  view: () => m('main.container', [
    m('header', [
      m('h1', consumer ? 'Workspace app' : 'Workspace Platform'),
      m('p', consumer ? 'A generic managed document app. PAX and Spark keep their own GUIs and document formats.'
        : 'Create a workspace, import JSON, and manage explicit access.'),
      m('nav.actions', { 'aria-label': 'Applications' }, [
        m('a', { href: '/', onclick: () => mayLeave() }, 'Platform'),
        m('a', { href: '/app/', onclick: () => mayLeave() }, 'Open generic app'),
        session ? m('button', { disabled: busy, onclick: () => {
          if (!mayLeave()) return;
          client?.clear(); session = undefined; workspace = undefined;
          selected = undefined; documents = []; text = savedText = '';
        } }, 'End local session') : null,
      ]),
    ]),
    m('p', { role: 'status', 'aria-live': 'polite' }, busy ? 'Working...' : message),
    error ? m('p.error', { role: 'alert' }, error) : null,
    !config ? m('p', 'Loading authentication configuration...') : !config.configured
      ? m('section.card', [
        m('h2', 'Auth0 setup required'),
        m('p', 'Configure AUTH0_DOMAIN, AUTH0_CLIENT_ID, and AUTH0_AUDIENCE in .env, then restart the API.'),
        m('p', 'Register http://127.0.0.1:5176/callback as an allowed Auth0 callback.'),
      ]) : !session ? m('section.card', [
        m('h2', 'Sign in to your instance'),
        m('p', 'Auth0 handles authentication. Workspace roles come from this instance, not from browser claims.'),
        m('button', { disabled: busy, onclick: () => void run(async () => {
          sessionStorage.setItem('platform:return', consumer ? '/app/' : '/');
          if (!client) throw new Error('Authentication configuration is incomplete. Restart the API with valid Auth0 settings.');
          await client.startLogin();
        }) }, 'Log in via Auth0'),
      ]) : [
        m('section.card', [
          m('h2', 'Your workspace roles'),
          m('p.identity', `Signed in as ${session.subject}`),
          m('p', 'Share this subject with a manager to be added to another workspace. Roles are scoped per workspace.'),
          m('button', { disabled: busy, onclick: () => void run(refreshRoles) }, 'Refresh roles'),
          session.workspaces.length ? m('ul.workspace-list', session.workspaces.map((item) =>
            m('li', { key: item.id }, [
              m('button', { disabled: busy, 'aria-pressed': workspace?.id === item.id ? 'true' : 'false',
                onclick: () => { if (mayLeave()) void run(() => loadWorkspace(item)); } }, item.name),
              m('span', ` ${item.role === 'owner' ? 'Owner / manager' : item.role}`),
            ]))) : m('p', 'No assigned workspaces yet. Create one below or ask a manager to add you.'),
        ]),
        !consumer ? m('section.card', [
          m('h2', 'Create a workspace'),
          m('p', 'Local test profile: any authenticated user can create a workspace and becomes its owner. Platform-admin gating is not enabled yet.'),
          m('form', { onsubmit: (event: Event) => { event.preventDefault(); if (mayLeave()) void run(createWorkspace); } }, [
            field('workspace-name', 'Workspace name', workspaceName, (value) => { workspaceName = value; }),
            field('workspace-description', 'Description (optional)', workspaceDescription, (value) => { workspaceDescription = value; }, false),
            m('button', { type: 'submit', disabled: busy || !workspaceName.trim() }, 'Create and manage workspace'),
          ]),
        ]) : null,
        workspace ? m('section.workspace', [
          m('h2', workspace.name),
          m('p', workspace.description),
          stale ? m('p.error', { role: 'alert' }, 'This workspace snapshot is stale. Saving is disabled until you refresh access.') : null,
          m('button', { disabled: busy, onclick: () => void run(refreshWorkspace) }, 'Refresh workspace'),
          ['owner', 'admin', 'editor'].includes(workspace.role) ? m('label.file-action', [
            'Import JSON collection',
            m('input', { type: 'file', accept: '.json,application/json', disabled: busy || stale, onchange: importFile }),
          ]) : null,
          m('p', 'An array imports one draft per entry (up to 100). Other JSON is preserved as one document, including shared resources. The importer becomes the custodian; managers grant editors explicitly.'),
          documents.length ? m('ul.document-list', documents.map((document) => m('li', { key: document.id }, [
            m('button', { disabled: busy, onclick: () => chooseDocument(document) }, title(document)),
            m('span', ` v${document.revision} / ${document.received ? 'Received (read-only)' : document.draft
              ? document.editable ? 'Draft' : 'Draft (read-only)' : 'Published (read-only)'}`),
          ]))) : m('p', 'No accessible documents. Import JSON or ask a manager for a document grant.'),
          selected ? m('section.editor', [
            m('h3', title(selected)),
            m('label.field', { for: 'document-json' }, [
              m('span', `Document JSON / revision ${selected.revision}`),
              m('textarea#document-json', { value: text, readonly: !selected.editable, spellcheck: false,
                oninput: (event: Event) => { text = (event.target as HTMLTextAreaElement).value; } }),
            ]),
            selected.draft ? m('p', `${presenceCount} other active editor(s). Presence is advisory, expires after a minute, and never locks a document.`) : null,
            m('p', unsaved() ? 'Unsaved edits' : 'No unsaved edits'),
            latest ? m('section.conflict', { role: 'alert' }, [
              m('h4', `Newer server revision ${latest.revision}`),
              m('pre', JSON.stringify(latest.content, null, 2)),
              m('button', { disabled: busy, onclick: () => {
                selected = latest!; latest = undefined;
                message = 'Your edits are preserved against the newer revision. Review them, then save explicitly.';
              } }, 'Keep my edits against this revision'),
              m('button', { disabled: busy, onclick: () => {
                if (!window.confirm('Discard your unsaved edits and use the server version?')) return;
                selected = latest!; latest = undefined;
                text = savedText = JSON.stringify(selected.content, null, 2);
              } }, 'Discard my edits and use server version'),
            ]) : null,
            selected.editable ? m('button', { disabled: busy || stale || !!latest || !unsaved(),
              onclick: () => void run(saveDocument) }, 'Save draft') : null,
            selected.draft && ['owner', 'admin'].includes(workspace.role) ? m('div.actions', [
              m('button', { disabled: busy || stale || unsaved(), onclick: () => void run(async () => {
                await api(`/workspaces/${workspace!.id}/documents/${selected!.id}/publication`, 'PUT', { revision: selected!.revision });
                message = 'Revision published.';
              }) }, 'Publish saved revision'),
              m('button', { disabled: busy || stale, onclick: () => void run(async () => {
                await api(`/workspaces/${workspace!.id}/documents/${selected!.id}/publication`, 'PUT', { revision: null });
                message = 'Publication withdrawn.';
              }) }, 'Withdraw publication'),
            ]) : null,
            selected.draft && ['owner', 'admin'].includes(workspace.role) ? m('form', {
              onsubmit: (event: Event) => { event.preventDefault(); void run(async () => {
                await api(`/workspaces/${workspace!.id}/documents/${selected!.id}/grants`, 'PUT', {
                  issuer: session!.issuer, subject: grantSubject, permission: grantPermission, granted: true,
                });
                message = 'Explicit document access granted.';
              }); },
            }, [
              m('h4', 'Grant document access'),
              field('grant-subject', 'Member subject (from their role screen)', grantSubject, (value) => { grantSubject = value; }),
              m('label.field', ['Permission', m('select', { value: grantPermission,
                onchange: (event: Event) => { grantPermission = (event.target as HTMLSelectElement).value; } },
              [m('option', { value: 'read' }, 'Read'), m('option', { value: 'edit' }, 'Edit')])]),
              m('button', { type: 'submit', disabled: busy || stale }, 'Grant access'),
            ]) : null,
          ]) : null,
          ['owner', 'admin'].includes(workspace.role) && !consumer ? m('form', {
            onsubmit: (event: Event) => { event.preventDefault(); void run(async () => {
              await api(`/workspaces/${workspace!.id}/members/${encodeURIComponent(memberSubject)}`, 'PUT', {
                issuer: session!.issuer, role: memberRole,
              });
              message = 'Workspace role assigned. Document edit access still requires an explicit grant.';
            }); },
          }, [
            m('h3', 'Add a workspace member'),
            field('member-subject', 'Auth0 subject (from their role screen)', memberSubject, (value) => { memberSubject = value; }),
            m('label.field', ['Workspace role', m('select', { value: memberRole,
              onchange: (event: Event) => { memberRole = (event.target as HTMLSelectElement).value; } },
            [m('option', { value: 'admin' }, 'Workspace admin'), m('option', { value: 'editor' }, 'Editor'),
              m('option', { value: 'member' }, 'Member')])]),
            m('button', { type: 'submit', disabled: busy || stale }, 'Assign workspace role'),
          ]) : null,
        ]) : null,
      ],
  ]),
};

const root = document.getElementById('app');
if (!root) throw new Error('Platform mount point is missing.');
m.mount(root, App);
window.addEventListener('beforeunload', (event) => {
  if (unsaved()) { event.preventDefault(); event.returnValue = ''; }
});

void run(async () => {
  const response = await fetch('/api/v1/config');
  if (!response.ok) throw new Error('Could not load configuration. Start the API with pnpm dev:api.');
  config = await response.json() as PublicConfig;
  if (!config.configured) return;
  if (!config.issuer || !config.clientId || !config.audience) {
    throw new Error('Authentication configuration is incomplete. Restart the API with valid Auth0 settings.');
  }
  client = createOidcClient({
    issuer: config.issuer, clientId: config.clientId, audience: config.audience,
    authorizationUrl: `${config.issuer}authorize`, tokenUrl: `${config.issuer}oauth/token`,
    redirectUri: `${window.location.origin}/callback`, scope: 'openid profile email',
  }, { storage: sessionStorage, navigate: (url) => { window.location.href = url; } });
  if (window.location.pathname === '/callback') {
    await client.completeAuthorization(window.location.href);
    const destination = sessionStorage.getItem('platform:return') === '/app/' ? '/app/' : '/';
    sessionStorage.removeItem('platform:return');
    history.replaceState(null, '', destination);
    consumer = destination === '/app/';
    await refreshRoles();
  }
});
window.setInterval(() => { void checkAccess(); void updatePresence(); }, 20_000);
