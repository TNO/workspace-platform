import m from 'mithril';
import { Avatar, Button, FlatButton, SubmitButton, TextInput, TextArea, PasswordInput, Select, FileUpload, ThemeManager, ThemeSwitcher } from 'mithril-materialized';
import { createOidcClient, type OidcClient } from '@workspace-platform/oidc-client';
import type { DocumentComment, DocumentRecord, EditingHold, ManagedWorkspace, WorkspaceDocument, UserRecord, PersonalDataExport } from '@workspace-platform/storage-contract';
import { Administration, formatDate } from './administration';
import { configureI18n, t } from './i18n';
import 'mithril-materialized/index.css';
import '@fontsource/material-icons';
import './styles.css';

ThemeManager.initialize('auto');
const PermissionSelect = Select<string>();
const RoleSelect = Select<string>();

interface Session {
  issuer: string;
  subject: string;
  workspaces: ManagedWorkspace[];
  profile: UserRecord;
  platformAdministrator: boolean;
  canAdminister: boolean;
  canCreateWorkspace: boolean;
}
interface PublicConfig {
  configured: boolean;
  issuer?: string;
  clientId?: string;
  audience?: string;
  profileSyncEnabled?: boolean;
  locale?: string;
  messages?: Record<string, string>;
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
let profileError = '';
let message = '';
let workspaceName = '';
let workspaceDescription = '';
let memberSubject = '';
let memberRole = 'editor';
let grantSubject = '';
let grantPermission = 'edit';
let presenceCount = 0;
let comments: DocumentComment[] = [];
let commentsLoaded = false;
let commentOffset = 0;
let commentText = '';
let commentReference = '';
let editingHoldId: string | undefined;
let editingHolds: EditingHold[] = [];
let consumer = window.location.pathname.startsWith('/app');
let administration = window.location.pathname.startsWith('/admin');
let accountView = window.location.pathname.startsWith('/account');
let profileName = '';
let invitationId = '';
let invitationToken = '';

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(`Request failed (${status}: ${code}).`);
  }
}

async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const token = client?.getAccessToken();
  if (!token) throw new Error(t('Your session has expired. Sign in again; unsaved edits are still in the editor.'));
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

async function run(action: () => Promise<unknown>): Promise<void> {
  busy = true;
  error = '';
  message = '';
  m.redraw();
  try {
    await action();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : t('The operation failed. Please retry.');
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
  editingHolds = [];
  documents = [];
  comments = [];
  commentsLoaded = false;
  if (!unsaved()) {
    editingHoldId = undefined;
    selected = undefined;
    latest = undefined;
    text = savedText = '';
  }
}

function mayLeave(): boolean {
  return (!unsaved() && !commentText.trim())
    || window.confirm(t('Discard your unsaved document edits and comment?'));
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
  if (preserveEdits && selected && unsaved()) {
    const current = combined.get(selected.id);
    if (!current?.draft) {
      markStale();
      throw new Error(t('Document access was removed. Your unsaved edits are preserved; copy them before leaving.'));
    }
    selected = { ...selected, editable: current.editable };
    latest = current.revision !== selected.revision ? current : undefined;
  } else {
    selected = undefined;
    latest = undefined;
    text = savedText = '';
    presenceCount = 0;
    editingHoldId = undefined;
    editingHolds = [];
    commentText = commentReference = '';
  }
  comments = [];
  commentsLoaded = false;
  commentOffset = 0;
  workspace = next;
  documents = [...combined.values()];
  cursor = snapshot.cursor;
  stale = false;
  if (preserveEdits && selected?.editable && editingHoldId) await loadEditingHolds();
}

async function refreshRoles(): Promise<Session> {
  session = await api<Session>('/me');
  profileName = session.profile.displayName;
  if (workspace) {
    const current = session.workspaces.find(({ id }) => id === workspace?.id);
    if (current) workspace = current;
    else markStale();
  }
  return session;
}

async function refreshWorkspace(): Promise<void> {
  const id = workspace?.id;
  if (!id) return;
  await refreshRoles();
  const current = session?.workspaces.find((item) => item.id === id);
  if (!current) throw new Error(t('Workspace access was removed. Copy your unsaved edits before leaving.'));
  await loadWorkspace(current, true);
  message = t('Workspace access and roles refreshed. Unsaved edits are preserved.');
}

async function createWorkspace(): Promise<void> {
  const created = await api<{ id: string }>('/workspaces', 'POST', {
    name: workspaceName, description: workspaceDescription,
  });
  await refreshRoles();
  const next = session?.workspaces.find(({ id }) => id === created.id);
  if (!next) throw new Error(t('Workspace was created, but its role could not be loaded. Refresh your roles.'));
  await loadWorkspace(next);
  workspaceName = workspaceDescription = '';
  message = t('Workspace created. You are its owner and manager.');
}

async function importFile(file?: File): Promise<void> {
  if (!file || !workspace) return;
  const target = workspace;
  if (!mayLeave()) return;
  await run(async () => {
    if (file.size > 1_000_000) throw new Error(t('Choose a JSON file smaller than 1 MB.'));
    const value: unknown = JSON.parse(await file.text());
    const entries = Array.isArray(value) ? value : [value];
    if (entries.length < 1 || entries.length > 100) throw new Error(t('Import between 1 and 100 documents at a time.'));
    await api(`/workspaces/${target.id}/collections`, 'POST', { documents: entries });
    await loadWorkspace(target);
    message = t('Imported {value0} draft document(s). You are the initial custodian.', { value0: entries.length });
  });
}

async function chooseDocument(document: VisibleDocument): Promise<void> {
  if (!mayLeave()) return;
  selected = document;
  editingHoldId = undefined;
  editingHolds = [];
  latest = undefined;
  text = savedText = JSON.stringify(document.content, null, 2);
  presenceCount = 0;
  comments = [];
  commentsLoaded = false;
  commentOffset = 0;
  commentText = commentReference = '';
  if (document.editable) await startEditing();
  await loadComments();
}

function editingHoldPath(target: ManagedWorkspace, document: VisibleDocument): string {
  return `/workspaces/${encodeURIComponent(target.id)}/documents/${encodeURIComponent(document.id)}/editing-holds`;
}

async function loadEditingHolds(): Promise<void> {
  if (!workspace || !selected || !selected.draft) return;
  const target = workspace;
  const document = selected;
  const path = editingHoldPath(target, document);
  const holds = await api<EditingHold[]>(path);
  if (editingHoldId && !holds.some(hold => hold.id === editingHoldId) && holds.length === 100) {
    holds.push(...await api<EditingHold[]>(`${path}?id=${encodeURIComponent(editingHoldId)}`));
  }
  if (workspace !== target || selected !== document) return;
  editingHolds = holds;
  if (editingHoldId && !holds.some(hold => hold.id === editingHoldId)) {
    editingHoldId = undefined;
    error = t('Your editing protection was removed. Your unsaved edits remain here; copy them or start editing again.');
  }
}

async function startEditing(): Promise<void> {
  if (!workspace || !selected?.editable || stale || editingHoldId) return;
  const target = workspace;
  const document = selected;
  const id = crypto.randomUUID();
  await api(editingHoldPath(target, document), 'POST', { id });
  if (workspace !== target || selected !== document || stale) return;
  editingHoldId = id;
  await loadEditingHolds();
}

async function releaseEditingHold(id: string): Promise<void> {
  if (!workspace || !selected) return;
  if (id === editingHoldId && unsaved()
    && !window.confirm(t('Your edits are not saved. Releasing protection can allow retention to delete the document. Continue?'))) return;
  const target = workspace;
  const document = selected;
  await api(`${editingHoldPath(target, document)}/${encodeURIComponent(id)}`, 'DELETE');
  if (workspace !== target || selected !== document) return;
  if (editingHoldId === id) editingHoldId = undefined;
  await loadEditingHolds();
}

async function loadComments(offset = commentOffset): Promise<void> {
  if (!workspace || !selected || stale) return;
  const target = workspace;
  const document = selected;
  let result: DocumentComment[];
  try {
    result = await api<DocumentComment[]>(
      `/workspaces/${encodeURIComponent(target.id)}/documents/${encodeURIComponent(document.id)}/comments?revision=${document.revision}&offset=${offset}`);
  } catch (cause) {
    if (workspace === target && selected === document && cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) {
      markStale();
      throw new Error(t('Document access or revision changed. Refresh the workspace before continuing.'), { cause });
    }
    throw cause;
  }
  if (workspace !== target || selected !== document || stale) return;
  comments = result;
  commentOffset = offset;
  commentsLoaded = true;
}

async function addComment(): Promise<void> {
  if (!workspace || !selected || stale) return;
  const target = workspace;
  const document = selected;
  try {
    await api(`/workspaces/${encodeURIComponent(target.id)}/documents/${encodeURIComponent(document.id)}/comments?revision=${document.revision}`,
      'POST', { text: commentText, itemReference: commentReference || null });
  } catch (cause) {
    if (workspace === target && selected === document && cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) {
      markStale();
      throw new Error(t('Document access or revision changed. Refresh the workspace before continuing.'), { cause });
    }
    throw cause;
  }
  if (workspace !== target || selected !== document || stale) return;
  commentText = commentReference = '';
  commentOffset = 0;
  message = t('Comment added.');
  try { await loadComments(); }
  catch (cause) { throw new Error(t('Comment saved, but the list could not be refreshed.'), { cause }); }
}

async function saveDocument(): Promise<void> {
  if (!selected || !workspace || !editingHoldId) return;
  await loadEditingHolds();
  if (!editingHoldId) throw new Error(t('Editing protection was removed. Your unsaved edits remain here; start editing again.'));
  if (commentText.trim() && !window.confirm(t('Discard your unsent comment before saving a new revision?'))) return;
  const document = selected;
  const submittedText = text;
  try {
    const saved = await api<DocumentRecord>(`/workspaces/${workspace.id}/documents/${document.id}`, 'PUT', {
      expectedRevision: document.revision, mutationId: crypto.randomUUID(), content: JSON.parse(submittedText),
    });
    selected = { ...saved, draft: true, received: false, editable: true };
    comments = [];
    commentsLoaded = false;
    commentOffset = 0;
    commentText = commentReference = '';
    documents = documents.map((item) => item.id === saved.id ? selected! : item);
    savedText = submittedText;
    message = t('Draft saved.');
  } catch (cause) {
    if (cause instanceof ApiError && (cause.status === 403 || cause.status === 404)) {
      markStale();
      throw new Error(t('Document access changed. Refresh the workspace before continuing. Your unsaved edits are preserved; copy them before leaving.'), { cause });
    }
    if (!(cause instanceof ApiError) || cause.status !== 409) throw cause;
    try {
      const current = await api<DocumentRecord>(`/workspaces/${workspace.id}/documents/${document.id}?visibility=draft`);
      latest = { ...current, draft: true, received: false, editable: document.editable };
    } catch (reloadError) {
      markStale();
      throw new Error(t('Could not load the newer revision. Refresh workspace access before continuing. Your unsaved edits are preserved; copy them before leaving.'), { cause: reloadError });
    }
    error = t('Someone saved a newer revision. Your unsaved edits are preserved. Compare both versions before resolving.');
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
      message = t('Access changed. Refresh the workspace before continuing. Unsaved edits are preserved.');
    } else {
      if (result.cursor) cursor = result.cursor;
    }
  } catch (cause) {
    if (workspace !== target) return;
    markStale();
    error = cause instanceof Error ? cause.message : t('Could not check workspace access.');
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
    if (editingHoldId) await loadEditingHolds();
  } catch (cause) {
    error = cause instanceof Error ? cause.message : t('Could not update presence.');
  }
  m.redraw();
}

function field(id: string, label: string, value: string, update: (value: string) => void, required = true) {
  return m('.row.field-row', m(TextInput, {
    id, label, value, isMandatory: required, disabled: busy, oninput: update,
  }));
}

function title(document: DocumentRecord): string {
  const value = document.content;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (typeof value.title === 'string') return value.title;
    if (typeof value.name === 'string') return value.name;
  }
  return document.id;
}

function returnDestination(value: string): string {
  const destination = new URL(value, window.location.origin);
  if (destination.origin !== window.location.origin
    || !['/', '/app/', '/admin/', '/account/'].includes(destination.pathname)) {
    throw new Error(t('The sign-in return address is invalid. Open the platform and sign in again.'));
  }
  return `${destination.pathname}${destination.search}`;
}

function routeLink(event: MouseEvent): void {
  if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  if (!(event.currentTarget instanceof HTMLAnchorElement)) return;
  event.preventDefault();
  if (!busy) m.route.set(returnDestination(event.currentTarget.href));
}

async function startLogin(): Promise<void> {
  sessionStorage.setItem('platform:return', returnDestination(`${location.pathname}${location.search}`));
  if (!client) throw new Error(t('Authentication configuration is incomplete. Restart the API with valid Auth0 settings.'));
  await client.startLogin();
}

async function syncProfile(): Promise<void> {
  profileError = '';
  try {
    if (config?.profileSyncEnabled) await api('/me/profile/sync', 'POST');
  } catch (cause) {
    profileError = t('Your account profile could not be refreshed. Use "Refresh account and roles" to retry. {value0}', { value0: cause instanceof Error ? cause.message : 'The profile service is unavailable.' });
  }
  await refreshRoles();
}

function endSession(): void {
  if (!mayLeave()) return;
  client?.clear(); session = undefined; workspace = undefined;
  selected = undefined; documents = []; text = savedText = '';
  comments = []; commentsLoaded = false; commentText = commentReference = ''; commentOffset = 0;
  profileError = '';
  invitationId = invitationToken = '';
}

function accountMenu() {
  return m('details.account-menu', {
    onkeydown: (event: KeyboardEvent) => {
      if (event.key === 'Escape' && event.currentTarget instanceof HTMLDetailsElement) {
        event.currentTarget.open = false;
        event.currentTarget.querySelector('summary')?.focus();
      }
    },
  }, [
    m('summary', { 'aria-label': t('Account menu'), title: t('Account menu') },
      m(Avatar, { name: session?.profile.displayName || undefined, iconName: 'person', alt: '', size: 'medium' })),
    m('.account-popover', [
      m('h2', t('Your account')),
      session ? [
        m('p.account-name', session.profile.displayName || session.profile.verifiedEmail || t('Signed in')),
        session.platformAdministrator ? m('p', t('Platform administrator')) : null,
        m(FlatButton, { href: '/account/', label: t('Account details'), onclick: routeLink }),
        m(FlatButton, { label: t('Refresh account and roles'), disabled: busy, onclick: () => void run(syncProfile) }),
        session.canAdminister ? m(FlatButton, { href: '/admin/', label: t('Administration'), onclick: routeLink }) : null,
        m('h3', t('Your workspaces')),
        session.workspaces.length ? m('ul.account-workspaces', session.workspaces.map(item => m('li', { key: item.id }, [
          m('a', { href: `/app/?workspace=${encodeURIComponent(item.id)}`, onclick: routeLink }, item.name),
          m('small', item.role === 'owner' ? t('Owner / manager') : item.role),
        ]))) : m('p', t('No assigned workspaces.')),
      ] : m(Button, { label: t('Log in via Auth0'), disabled: busy, onclick: () => void run(startLogin) }),
      m(ThemeSwitcher, { showLabels: true, i18n: { auto: 'System', autoTitle: 'Follow your system theme' } }),
      session ? m(FlatButton, { label: t('End local session'), disabled: busy, onclick: endSession }) : null,
    ]),
  ]);
}

function accountPage() {
  if (!session) return null;
  return m('section.card.account-page', [
    m('h2', t('Account details')),
    m('dl', [
      m('dt', t('Account ID')), m('dd', session.subject),
      m('dt', t('Identity provider')), m('dd', session.issuer),
      m('dt', t('Registered in this instance')), m('dd', formatDate(session.profile.registeredAt)),
      m('dt', t('Last recorded account visit')), m('dd', formatDate(session.profile.lastSeenAt)),
      m('dt', t('Platform role')), m('dd', session.platformAdministrator ? t('Platform administrator') : t('No platform administration role')),
    ]),
    m('p', t('The account ID and identity provider are used for membership and grants. They are not a display name. Registration dates belong to this instance, not Auth0.')),
    m('form', { onsubmit: (event: Event) => {
      event.preventDefault(); void run(async () => {
        const profile = await api<UserRecord>('/me/profile', 'PUT', { displayName: profileName });
        if (session) session.profile = profile;
        message = t('Display name updated. Your identity and permissions are unchanged.');
      });
    } }, [
      field('display-name', t('Display name (optional)'), profileName, value => { profileName = value; }, false),
      m(SubmitButton, { label: t('Save display name'), disabled: busy }),
    ]),
    m('h3', t('Accept a workspace invitation')),
    m('p', t('Sign in with the verified email address used by the manager. Paste the invitation ID and token sent privately; do not put tokens in URLs.')),
    m('form', { onsubmit: (event: Event) => {
      event.preventDefault();
      void run(async () => {
        const token = invitationToken;
        invitationToken = '';
        await api(`/invitations/${encodeURIComponent(invitationId.trim())}/accept`, 'POST', { token });
        invitationId = '';
        await refreshRoles();
        message = t('Invitation accepted. Your workspace roles have been refreshed.');
      });
    } }, [
      field('invitation-id', t('Invitation ID'), invitationId, value => { invitationId = value; }),
      m('.row', m(PasswordInput, { label: t('Invitation token'), value: invitationToken, isMandatory: true,
        disabled: busy, oninput: value => { invitationToken = value; } })),
      m(SubmitButton, { label: t('Accept invitation'), disabled: busy || !invitationId.trim() || !invitationToken }),
    ]),
    m('h3', t('Your privacy export')),
    m('p', t('Export your own profile and workspace membership metadata. This does not include opaque document bodies, other accounts, or credentials.')),
    m(Button, { label: t('Export my account metadata'), disabled: busy, onclick: () => void run(async () => {
      const data = await api<PersonalDataExport>('/me/privacy-export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const anchor = document.createElement('a');
      anchor.href = url; anchor.download = 'workspace-account.json';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
      message = t('Account metadata exported. Keep the downloaded file private.');
    }) }),
    m('h3', t('Workspaces and roles')),
    session.workspaces.length ? m('ul.workspace-list', session.workspaces.map(item => m('li', { key: item.id }, [
      m('a', { href: `/app/?workspace=${encodeURIComponent(item.id)}`, onclick: routeLink }, item.name),
      m('span', t(' / {value0}', { value0: item.role === 'owner' ? 'Owner / manager' : item.role })),
    ]))) : m('p', t('No workspace memberships yet. Ask a workspace manager to add this account.')),
  ]);
}

const App: m.Component = {
  view: () => m('main.container.platform-container', [
    m('header', [
      m('.platform-heading', [
        m('h1', consumer ? t('Workspace app') : t('Workspace Platform')),
        accountMenu(),
      ]),
      m('p', administration ? t('Manage accounts, workspaces, and membership roles in this instance.')
        : accountView ? t('Your account details, workspace memberships, and roles.')
        : consumer ? t('A generic managed document app. PAX and Spark keep their own GUIs and document formats.')
        : t('Create a workspace, import JSON, and manage explicit access.')),
      m('nav.actions', { 'aria-label': t('Applications') }, [
        m(FlatButton, { href: '/', label: t('Platform'), onclick: routeLink }),
        m(FlatButton, { href: '/app/', label: t('Open generic app'), onclick: routeLink }),
        session?.canAdminister ? m(FlatButton, { href: '/admin/', label: t('Administration'), onclick: routeLink }) : null,
      ]),
    ]),
    m('p', { role: 'status', 'aria-live': 'polite' }, busy ? t('Working...') : message),
    error ? m('p.error', { role: 'alert' }, error) : null,
    profileError ? m('p.error', { role: 'alert' }, profileError) : null,
    !config ? m('p', t('Loading authentication configuration...')) : !config.configured
      ? m('section.card', [
        m('h2', t('Auth0 setup required')),
        m('p', t('Configure AUTH0_DOMAIN, AUTH0_CLIENT_ID, and AUTH0_AUDIENCE in .env, then restart the API.')),
        m('p', t('Register http://127.0.0.1:5176/callback as an allowed Auth0 callback.')),
      ]) : !session ? m('section.card', [
        m('h2', t('Sign in to your instance')),
        m('p', t('Auth0 handles authentication. Workspace roles come from this instance, not from browser claims.')),
        m(Button, { label: t('Log in via Auth0'), disabled: busy, onclick: () => void run(startLogin) }),
      ]) : administration ? session.canAdminister ? m('div', m(Administration, {
        key: currentRoute,
        api, run, refreshRoles, notify: (value: string) => { message = value; }, busy,
        actor: session, platformAdministrator: session.platformAdministrator, canCreateWorkspace: session.canCreateWorkspace,
        workspaces: session.workspaces,
      })) : m('section.card', [
        m('h2', t('Administration access required')),
        m('p', t('Only platform administrators and workspace owners/admins can use this area. Ask a manager to assign the appropriate role.')),
        m(FlatButton, { href: '/account/', label: t('View my account and roles'), onclick: routeLink }),
      ]) : accountView ? accountPage() : [
        m('section.card', [
          m('h2', t('Your workspace roles')),
          m('p', t('You are signed in. Roles are scoped per workspace.')),
          m(Button, { label: t('Refresh roles'), disabled: busy, onclick: () => void run(refreshRoles) }),
          session.workspaces.length ? m('ul.workspace-list', session.workspaces.map((item) =>
            m('li', { key: item.id }, [
              m(Button, { label: item.name, disabled: busy, 'aria-pressed': workspace?.id === item.id ? 'true' : 'false',
                onclick: () => { if (mayLeave()) void run(() => loadWorkspace(item)); } }),
              m('span', t(' {value0}', { value0: item.role === 'owner' ? 'Owner / manager' : item.role })),
            ]))) : m('p', session.canCreateWorkspace ? t('No assigned workspaces yet. Create one below or ask a manager to add you.')
              : t('No assigned workspaces yet. Ask a manager to add you.')),
        ]),
        !consumer && session.canCreateWorkspace ? m('section.card', [
          m('h2', t('Create a workspace')),
          m('p', session.platformAdministrator
            ? t('You become the owner/manager when creating here. Use Administration to assign a different initial manager.')
            : t('This instance permits authenticated users to create a workspace and become its owner/manager.')),
          m('form', { onsubmit: (event: Event) => { event.preventDefault(); if (mayLeave()) void run(createWorkspace); } }, [
            field('workspace-name', t('Workspace name'), workspaceName, (value) => { workspaceName = value; }),
            field('workspace-description', t('Description (optional)'), workspaceDescription, (value) => { workspaceDescription = value; }, false),
            m(SubmitButton, { label: t('Create and manage workspace'), disabled: busy || !workspaceName.trim() }),
          ]),
        ]) : null,
        workspace ? m('section.workspace', [
          m('h2', workspace.name),
          m('p', workspace.description),
          stale ? m('p.error', { role: 'alert' }, t('This workspace snapshot is stale. Saving is disabled until you refresh access.')) : null,
          m(Button, { label: t('Refresh workspace'), disabled: busy, onclick: () => void run(refreshWorkspace) }),
          ['owner', 'admin', 'editor'].includes(workspace.role) ? m('.row.field-row', m(FileUpload, {
            label: t('Import JSON collection'), accept: '.json,application/json', maxSize: 1_000_000,
            disabled: busy || stale, onFilesSelected: (files) => void importFile(files[0]),
          })) : null,
          m('p', t('An array imports one draft per entry (up to 100). Other JSON is preserved as one document, including shared resources. The importer becomes the custodian; managers grant editors explicitly.')),
          documents.length ? m('ul.document-list', documents.map((document) => m('li', { key: document.id }, [
            m(Button, { label: title(document), disabled: busy, onclick: () => void run(() => chooseDocument(document)) }),
            m('span', t(' v{value0} / {value1}', { value0: document.revision, value1: document.received ? 'Received (read-only)' : document.draft
              ? document.editable ? 'Draft' : 'Draft (read-only)' : 'Published (read-only)' })),
          ]))) : m('p', t('No accessible documents. Import JSON or ask a manager for a document grant.')),
          selected ? m('section.editor', [
            m('h3', title(selected)),
            m('.row.field-row', m(TextArea, {
              id: 'document-json', label: t('Document JSON / revision {value0}', { value0: selected.revision }),
              value: text, readOnly: !selected.editable || !editingHoldId, rows: 12, spellcheck: false,
              oninput: (value) => { text = value; },
            })),
            selected.draft ? m('p', t('{value0} other active editor(s). Presence is advisory, expires after a minute, and never locks a document.', { value0: presenceCount })) : null,
            selected.editable ? m('section', { 'aria-label': t('Editing protection') }, [
              m('p', editingHoldId
                ? t('This editing session protects the server document from retention until you release it. Unsaved edits are not stored by this protection.')
                : t('Editing protection is not active. Start editing to protect the document from retention.')),
              !editingHoldId ? m(Button, { label: t('Start editing'), disabled: busy || stale,
                onclick: () => void run(startEditing) }) : null,
              editingHolds.length ? m('ul', editingHolds.map(hold => m('li', { key: hold.id }, [
                m('time', { datetime: hold.createdAt }, new Date(hold.createdAt).toLocaleString(document.documentElement.lang)),
                hold.id === editingHoldId ? ` — ${t('This session')}` : ` — ${t('Another or interrupted session')}`,
                m('details', [m('summary', t('Protection ID')), m('code', hold.id)]),
                m(FlatButton, { label: hold.id === editingHoldId ? t('Finish editing and release protection') : t('Release this protection'),
                  disabled: busy || stale, onclick: () => {
                    if (hold.id !== editingHoldId && !window.confirm(t('Only release this protection if the other editing session has finished. Continue?'))) return;
                    void run(() => releaseEditingHold(hold.id));
                  } }),
              ]))) : null,
            ]) : null,
            m('p', unsaved() ? t('Unsaved edits') : t('No unsaved edits')),
            latest ? m('section.conflict', { role: 'alert' }, [
              m('h4', t('Newer server revision {value0}', { value0: latest.revision })),
              m('pre', JSON.stringify(latest.content, null, 2)),
              m(Button, { label: t('Keep my edits against this revision'), disabled: busy, onclick: () => {
                if (commentText.trim() && !window.confirm(t('Discard your unsent comment before changing revisions?'))) return;
                selected = latest!; latest = undefined;
                savedText = JSON.stringify(selected.content, null, 2);
                comments = []; commentsLoaded = false; commentText = commentReference = ''; commentOffset = 0;
                message = t('Your edits are preserved against the newer revision. Review them, then save explicitly.');
              } }),
              m(Button, { label: t('Discard my edits and use server version'), disabled: busy, onclick: () => {
                if (!window.confirm(t('Discard your unsaved edits and comment and use the server version?'))) return;
                selected = latest!; latest = undefined;
                text = savedText = JSON.stringify(selected.content, null, 2);
                comments = []; commentsLoaded = false; commentText = commentReference = ''; commentOffset = 0;
              } }),
            ]) : null,
            selected.editable ? m(Button, { label: t('Save draft'), disabled: busy || stale || !editingHoldId || !!latest || !unsaved(),
              onclick: () => void run(saveDocument) }) : null,
            m('section.comments', { 'aria-labelledby': 'comments-heading' }, [
              m('h4#comments-heading', t('Comments on revision {value0}', { value0: selected.revision })),
              m('p', t('Comments are visible to everyone authorized to read this revision, including recipients of shared documents.')),
              m(Button, { label: t('Refresh comments'), disabled: busy || stale,
                onclick: () => void run(loadComments) }),
              commentsLoaded ? comments.length
                ? m('ol.comment-list', comments.map(comment => m('li', { key: comment.id }, [
                  m('strong', comment.authorName || t('Workspace member')),
                  m('time', { datetime: comment.createdAt }, ` · ${formatDate(comment.createdAt)}`),
                  comment.itemReference ? m('p', t('Item reference: {value0}', { value0: comment.itemReference })) : null,
                  m('p.comment-text', comment.text),
                ]))) : m('p', t('No comments on this page.'))
                : m('p', t('Refresh to load comments for this revision.')),
              m('.actions', [
                m(Button, { label: t('Previous comments'), disabled: busy || stale || commentOffset === 0,
                  onclick: () => void run(() => loadComments(commentOffset - 100)) }),
                m(Button, { label: t('Next comments'), disabled: busy || stale || !commentsLoaded || comments.length < 100,
                  onclick: () => void run(() => loadComments(commentOffset + 100)) }),
              ]),
              m('form', { onsubmit: (event: Event) => { event.preventDefault(); void run(addComment); } }, [
                field('comment-reference', t('Item reference (optional)'), commentReference, value => { commentReference = value; }, false),
                m('.row.field-row', m(TextArea, {
                  id: 'comment-text', label: t('Comment'), value: commentText, rows: 4,
                  oninput: (value) => { commentText = value; },
                })),
                m(SubmitButton, { label: t('Add comment'),
                  disabled: busy || stale || !commentText.trim() || commentText.length > 4000 || commentReference.length > 512 }),
              ]),
            ]),
            selected.draft && ['owner', 'admin'].includes(workspace.role) ? m('div.actions', [
              m(Button, { label: t('Publish saved revision'), disabled: busy || stale || unsaved(), onclick: () => void run(async () => {
                await api(`/workspaces/${workspace!.id}/documents/${selected!.id}/publication`, 'PUT', { revision: selected!.revision });
                message = t('Revision published.');
              }) }),
              m(Button, { label: t('Withdraw publication'), disabled: busy || stale, onclick: () => void run(async () => {
                await api(`/workspaces/${workspace!.id}/documents/${selected!.id}/publication`, 'PUT', { revision: null });
                message = t('Publication withdrawn.');
              }) }),
            ]) : null,
            selected.draft && ['owner', 'admin'].includes(workspace.role) ? m('form', {
              onsubmit: (event: Event) => { event.preventDefault(); void run(async () => {
                await api(`/workspaces/${workspace!.id}/documents/${selected!.id}/grants`, 'PUT', {
                  issuer: session!.issuer, subject: grantSubject, permission: grantPermission, granted: true,
                });
                message = t('Explicit document access granted.');
              }); },
            }, [
              m('h4', t('Grant document access')),
              field('grant-subject', t('Member account ID (in Account details)'), grantSubject, (value) => { grantSubject = value; }),
              m('.row.field-row', m(PermissionSelect, {
                label: t('Permission'), checkedId: grantPermission, disabled: busy || stale,
                options: [{ id: 'read', label: t('Read') }, { id: 'edit', label: t('Edit') }],
                onchange: ([value]) => { if (value) grantPermission = value; },
              })),
              m(SubmitButton, { label: t('Grant access'), disabled: busy || stale }),
            ]) : null,
          ]) : null,
          ['owner', 'admin'].includes(workspace.role) && !consumer ? m('form', {
            onsubmit: (event: Event) => { event.preventDefault(); void run(async () => {
              await api(`/workspaces/${workspace!.id}/members/${encodeURIComponent(memberSubject)}`, 'PUT', {
                issuer: session!.issuer, role: memberRole,
              });
              message = t('Workspace role assigned. Document edit access still requires an explicit grant.');
            }); },
          }, [
            m('h3', t('Add a workspace member')),
            field('member-subject', t('Member account ID (in Account details)'), memberSubject, (value) => { memberSubject = value; }),
            m('.row.field-row', m(RoleSelect, {
              label: t('Workspace role'), checkedId: memberRole, disabled: busy || stale,
              options: [{ id: 'admin', label: t('Workspace admin') }, { id: 'editor', label: t('Editor') },
                { id: 'member', label: t('Member') }],
              onchange: ([value]) => { if (value) memberRole = value; },
            })),
            m(SubmitButton, { label: t('Assign workspace role'), disabled: busy || stale }),
          ]) : null,
        ]) : null,
      ],
  ]),
};

const root = document.getElementById('app');
if (!root) throw new Error(t('Platform mount point is missing.'));
let currentRoute = location.pathname + location.search;
const route: m.RouteResolver = {
  onmatch: async (_args, path) => {
    if (path !== currentRoute && (busy || !mayLeave())) {
      m.route.set(currentRoute, {}, { replace: true });
      return m.route.SKIP;
    }
    const destination = new URL(path, location.origin);
    const nextAdministration = destination.pathname === '/admin/';
    const nextAccountView = destination.pathname === '/account/';
    if (path !== currentRoute) invitationToken = '';
    if (path !== currentRoute && session) {
      text = savedText; latest = undefined;
      comments = []; commentsLoaded = false; commentText = commentReference = ''; commentOffset = 0;
      await run(async () => {
        await refreshRoles();
        if (nextAdministration || nextAccountView) return;
        const workspaceId = destination.searchParams.get('workspace');
        if (workspaceId) {
          const next = session?.workspaces.find(item => item.id === workspaceId);
          workspace = undefined; documents = []; selected = undefined; text = savedText = '';
          if (!next) throw new Error(t('You are not assigned to this workspace. Ask its manager for access.'));
          await loadWorkspace(next);
        } else if (workspace) await refreshWorkspace();
      });
    }
    currentRoute = path;
    consumer = destination.pathname === '/app/';
    administration = nextAdministration;
    accountView = nextAccountView;
    const menu = document.querySelector('details.account-menu');
    if (menu instanceof HTMLDetailsElement) menu.open = false;
    return App;
  },
};
m.route.prefix = '';
m.route(root, '/', { '/': route, '/app/': route, '/admin/': route, '/account/': route, '/callback': App });
window.addEventListener('beforeunload', (event) => {
  if (unsaved()) { event.preventDefault(); event.returnValue = ''; }
});

let signedInDestination: string | undefined;
void run(async () => {
  const response = await fetch('/api/v1/config');
  if (!response.ok) throw new Error(t('Could not load configuration. Start the API with pnpm dev:api.'));
  config = await response.json() as PublicConfig;
  configureI18n(config.locale, config.messages);
  if (!config.configured) return;
  if (!config.issuer || !config.clientId || !config.audience) {
    throw new Error(t('Authentication configuration is incomplete. Restart the API with valid Auth0 settings.'));
  }
  client = createOidcClient({
    issuer: config.issuer, clientId: config.clientId, audience: config.audience,
    authorizationUrl: `${config.issuer}authorize`, tokenUrl: `${config.issuer}oauth/token`,
    redirectUri: `${window.location.origin}/callback`, scope: 'openid profile email',
  }, { storage: sessionStorage, navigate: (url) => { window.location.href = url; } });
  if (window.location.pathname === '/callback') {
    await client.completeAuthorization(window.location.href);
    const destination = returnDestination(sessionStorage.getItem('platform:return') ?? '/');
    sessionStorage.removeItem('platform:return');
    await refreshRoles();
    signedInDestination = destination;
    await syncProfile();
  }
}).then(() => {
  if (signedInDestination) m.route.set(signedInDestination, {}, { replace: true });
});
window.setInterval(() => {
  if (!administration && !accountView) { void checkAccess(); void updatePresence(); }
}, 20_000);
window.addEventListener('click', event => {
  const menu = document.querySelector('details.account-menu');
  if (menu instanceof HTMLDetailsElement && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
});
