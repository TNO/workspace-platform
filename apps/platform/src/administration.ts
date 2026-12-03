import m from 'mithril';
import { Avatar, Button, FlatButton, Select, SubmitButton, TextInput } from 'mithril-materialized';
import type {
  AdministrativeMember, AdministrativeUser, AdministrativeWorkspace, AdministrationPage, IdentityKey, ManagedWorkspace,
} from '@workspace-platform/storage-contract';
import { WorkspaceTools } from './workspace-tools';
import { t } from './i18n';

interface AdministrationAttrs {
  api: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
  run: (action: () => Promise<void>) => Promise<void>;
  refreshRoles: () => Promise<{ canAdminister: boolean; platformAdministrator: boolean }>;
  notify: (message: string) => void;
  busy: boolean;
  actor: IdentityKey;
  platformAdministrator: boolean;
  canCreateWorkspace: boolean;
  workspaces: ManagedWorkspace[];
}

const RoleSelect = Select<string>();
const ManagerSelect = Select<string>();
const MemberSelect = Select<string>();
const pageSize = 25;
const emptyPage = <T>(): AdministrationPage<T> => ({ items: [], total: 0 });
export const accountName = (user: { displayName: string; verifiedEmail: string | null; subject: string }) =>
  user.displayName || user.verifiedEmail || t('Profile not available');
export const formatDate = (value: string | null) => value
  ? new Date(value).toLocaleDateString(document.documentElement.lang, { year: 'numeric', month: 'short', day: 'numeric' }) : t('Not recorded');

function userCell(user: AdministrativeUser | AdministrativeMember) {
  return m('.admin-user', [
    m(Avatar, { name: user.displayName || user.verifiedEmail || undefined, iconName: 'person', alt: '', size: 'small' }),
    m('div', [
      m('strong', accountName(user)),
      user.displayName && user.verifiedEmail ? m('small', user.verifiedEmail) : null,
      !user.displayName && !user.verifiedEmail ? m('small', t('Ask this user to sign in or set their display name.')) : null,
      m('details.user-identifiers', [
        m('summary', t('Account ID')),
        m('small', user.subject), m('small', user.issuer),
      ]),
    ]),
  ]);
}

function pager(total: number, offset: number, busy: boolean, change: (offset: number) => void) {
  return m('.actions.admin-pagination', [
    m('span', total && offset < total ? t('{value0}-{value1} of {value2}', { value0: offset + 1, value1: Math.min(offset + pageSize, total), value2: total }) : t('No results on this page')),
    m(FlatButton, { label: t('Previous'), disabled: busy || offset === 0, onclick: () => change(Math.max(0, offset - pageSize)) }),
    m(FlatButton, { label: t('Next'), disabled: busy || offset + pageSize >= total, onclick: () => change(offset + pageSize) }),
  ]);
}

export const Administration: m.ClosureComponent<AdministrationAttrs> = () => {
  let tab: 'workspaces' | 'users' = 'workspaces';
  let workspaces = emptyPage<AdministrativeWorkspace>();
  let users = emptyPage<AdministrativeUser>();
  let members = emptyPage<AdministrativeMember>();
  let selected: AdministrativeWorkspace | undefined;
  let workspaceOffset = 0;
  let userOffset = 0;
  let memberOffset = 0;
  let workspaceSearch = '';
  let userSearch = '';
  let workspaceId = new URLSearchParams(location.search).get('workspace') ?? '';
  let userFilter: AdministrativeUser | undefined;
  let memberSubject = '';
  let memberIssuer = '';
  let memberRole = 'member';
  let createOpen = false;
  let name = '';
  let description = '';
  let managerId = '';
  let loaded = false;

  const loadWorkspaces = async (attrs: AdministrationAttrs) => {
    const query = new URLSearchParams({ limit: String(pageSize), offset: String(workspaceOffset), search: workspaceSearch });
    if (workspaceId) query.set('workspaceId', workspaceId);
    if (userFilter) { query.set('memberIssuer', userFilter.issuer); query.set('memberSubject', userFilter.subject); }
    workspaces = await attrs.api(`/admin/workspaces?${query}`);
  };
  const loadUsers = async (attrs: AdministrationAttrs) => {
    const query = new URLSearchParams({ limit: String(pageSize), offset: String(userOffset), search: userSearch });
    users = await attrs.api(`/admin/users?${query}`);
  };
  const loadMembers = async (attrs: AdministrationAttrs) => {
    if (!selected) return;
    members = await attrs.api(`/admin/workspaces/${encodeURIComponent(selected.id)}/members?limit=${pageSize}&offset=${memberOffset}`);
  };
  const selectWorkspace = async (attrs: AdministrationAttrs, value: AdministrativeWorkspace) => {
    selected = undefined;
    members = emptyPage();
    memberOffset = 0;
    memberSubject = '';
    memberIssuer = attrs.actor.issuer;
    memberRole = 'member';
    selected = value;
    await loadMembers(attrs);
  };
  const setRole = async (attrs: AdministrationAttrs, user: IdentityKey, role: string | null) => {
    if (!selected) return;
    await attrs.api(`/admin/workspaces/${encodeURIComponent(selected.id)}/members`, 'PUT', { ...user, role });
    const account = await attrs.refreshRoles();
    if (!account.canAdminister) {
      selected = undefined; members = emptyPage(); users = emptyPage(); workspaces = emptyPage();
    } else {
      if (!account.platformAdministrator && user.issuer === attrs.actor.issuer && user.subject === attrs.actor.subject && role !== 'admin') {
        selected = undefined; members = emptyPage();
      }
      await Promise.all([loadMembers(attrs), loadUsers(attrs), loadWorkspaces(attrs)]);
    }
    attrs.notify(role === null ? t('Membership removed. Document access is rechecked by the server.') : t('Workspace role saved. Document edit grants remain separate.'));
  };
  const initialize = async (attrs: AdministrationAttrs) => {
    await Promise.all([loadWorkspaces(attrs), loadUsers(attrs)]);
    if (workspaceId) {
      const target = workspaces.items.find(item => item.id === workspaceId);
      if (!target) throw new Error(t('This workspace does not exist or you do not administer it.'));
      await selectWorkspace(attrs, target);
    }
    loaded = true;
  };

  return {
    oninit: ({ attrs }) => {
      memberIssuer = attrs.actor.issuer;
      void attrs.run(() => initialize(attrs));
    },
    view: ({ attrs }) => m('section.administration', [
      m('h2', t('Administration')),
      m('p', attrs.platformAdministrator
        ? t('Platform administrator: manage users and workspace memberships across this instance.')
        : t('Workspace administrator: only your managed workspaces and their users are shown.')),
      m('p.admin-note', t('Administration does not grant private document access.')),
      m('.admin-tabs', { role: 'tablist', 'aria-label': t('Administration views'), onkeydown: (event: KeyboardEvent) => {
        if (attrs.busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        tab = event.key === 'Home' ? 'workspaces' : event.key === 'End' ? 'users' : tab === 'users' ? 'workspaces' : 'users';
        if (event.currentTarget instanceof HTMLElement) {
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')[tab === 'workspaces' ? 0 : 1]?.focus();
        }
      } }, [
        m(FlatButton, { label: t('Workspaces'), role: 'tab', 'aria-selected': tab === 'workspaces' ? 'true' : 'false',
          tabindex: tab === 'workspaces' ? 0 : -1,
          'aria-controls': 'admin-workspaces', disabled: attrs.busy, onclick: () => { tab = 'workspaces'; } }),
        m(FlatButton, { label: t('Users'), role: 'tab', 'aria-selected': tab === 'users' ? 'true' : 'false',
          tabindex: tab === 'users' ? 0 : -1,
          'aria-controls': 'admin-users', disabled: attrs.busy, onclick: () => { tab = 'users'; } }),
      ]),
      !loaded ? attrs.busy ? m('p', t('Loading administration data...'))
        : m(Button, { label: t('Retry loading administration'), onclick: () => void attrs.run(() => initialize(attrs)) }) : null,
      tab === 'workspaces' ? m('section#admin-workspaces', { role: 'tabpanel', 'aria-label': t('Workspaces') }, [
        userFilter ? m('p', [t('Workspaces for '), m('strong', accountName(userFilter))]) : null,
        (userFilter || workspaceId) ? m(FlatButton, { label: t('Show all managed workspaces'), disabled: attrs.busy,
          onclick: () => void attrs.run(async () => { userFilter = undefined; workspaceId = ''; workspaceOffset = 0; selected = undefined; await loadWorkspaces(attrs); }) }) : null,
        m('form.admin-search', { onsubmit: (event: Event) => {
          event.preventDefault(); workspaceOffset = 0; selected = undefined; void attrs.run(() => loadWorkspaces(attrs));
        } }, [
          m('.row', m(TextInput, { id: 'workspace-search', label: t('Find a workspace'), value: workspaceSearch,
            disabled: attrs.busy, oninput: value => { workspaceSearch = value; } })),
          m(SubmitButton, { label: t('Search workspaces'), disabled: attrs.busy }),
          attrs.canCreateWorkspace ? m(FlatButton, { label: createOpen ? t('Cancel creation') : t('Create workspace'),
            disabled: attrs.busy, onclick: () => { createOpen = !createOpen; } }) : null,
        ]),
        createOpen ? m('form.admin-create', { onsubmit: (event: Event) => {
          event.preventDefault();
          void attrs.run(async () => {
            const manager = users.items.find(user => JSON.stringify([user.issuer, user.subject]) === managerId);
            if (managerId && !manager) throw new Error(t('The selected manager is no longer in this list. Select the manager again.'));
            await attrs.api('/workspaces', 'POST', { name, description,
              ...(manager ? { owner: { issuer: manager.issuer, subject: manager.subject } } : {}) });
            await attrs.refreshRoles();
            name = ''; description = ''; managerId = ''; createOpen = false;
            workspaceSearch = ''; workspaceId = ''; userFilter = undefined; workspaceOffset = 0;
            await Promise.all([loadWorkspaces(attrs), loadUsers(attrs)]);
            attrs.notify(t('Workspace created and its initial manager assigned.'));
          });
        } }, [
          m('h3', t('Create a workspace')),
          m('.row', m(TextInput, { id: 'admin-workspace-name', label: t('Workspace name'), value: name, isMandatory: true,
            disabled: attrs.busy, oninput: value => { name = value; } })),
          m('.row', m(TextInput, { label: t('Description (optional)'), value: description,
            disabled: attrs.busy, oninput: value => { description = value; } })),
          attrs.platformAdministrator ? m('.row', m(ManagerSelect, {
            label: t('Initial owner / manager'), checkedId: managerId, disabled: attrs.busy,
            options: [{ id: '', label: t('My account') }, ...users.items.map(user => ({
              id: JSON.stringify([user.issuer, user.subject]), label: accountName(user),
            }))], onchange: ([value]) => { managerId = value ?? ''; },
          })) : null,
          m(SubmitButton, { label: t('Create workspace and assign manager'), disabled: attrs.busy || !name.trim() }),
        ]) : null,
        m('.admin-table-scroll', { tabindex: 0, 'aria-label': t('Workspace list') }, m('table', [
          m('caption', t('Managed workspaces')),
          m('thead', m('tr', [t('Workspace'), t('Created'), t('Active members'), t('Actions')].map(label => m('th', { scope: 'col' }, label)))),
          m('tbody', workspaces.items.map(item => m('tr', { key: item.id }, [
            m('td', [m('strong', item.name), m('small', item.description)]), m('td', formatDate(item.createdAt)),
            m('td', item.memberCount), m('td', m(Button, { label: t('Manage members'), disabled: attrs.busy,
              'aria-pressed': selected?.id === item.id ? 'true' : 'false', onclick: () => void attrs.run(() => selectWorkspace(attrs, item)) })),
          ]))),
        ])),
        pager(workspaces.total, workspaceOffset, attrs.busy, offset => { workspaceOffset = offset; void attrs.run(() => loadWorkspaces(attrs)); }),
        selected ? m('section.admin-members', [
          m('h3', t('Members of {value0}', { value0: selected.name })),
          m('p', t('Change workspace roles or remove membership. The owner and last active workspace admin cannot be removed or demoted. Editing another person\'s draft still requires an explicit document grant.')),
          m('.admin-table-scroll', { tabindex: 0, 'aria-label': t('Workspace members') }, m('table', [
            m('caption', t('Workspace memberships')),
            m('thead', m('tr', [t('User'), t('Role'), t('Status'), t('Registered here'), t('Actions')].map(label => m('th', { scope: 'col' }, label)))),
            m('tbody', members.items.map(user => m('tr', { key: JSON.stringify([user.issuer, user.subject]) }, [
              m('td', userCell(user)), m('td', user.role === 'owner' ? t('Owner / manager') : user.role),
              m('td', user.active ? t('Active') : t('Removed')), m('td', formatDate(user.registeredAt)),
              m('td', m('.actions', [
                m(FlatButton, { label: user.active ? t('Edit role') : t('Restore membership'), disabled: attrs.busy || user.role === 'owner', onclick: () => {
                  memberSubject = user.subject; memberIssuer = user.issuer; memberRole = user.role === 'owner' ? 'member' : user.role;
                  document.getElementById('admin-member-subject')?.focus();
                } }),
                user.active ? m(FlatButton, { label: t('Remove'), disabled: attrs.busy || user.role === 'owner', onclick: () => {
                  if (window.confirm(t('Remove {value0} from {value1}?', { value0: accountName(user), value1: selected!.name }))) void attrs.run(() => setRole(attrs, user, null));
                } }) : null,
              ])),
            ]))),
          ])),
          pager(members.total, memberOffset, attrs.busy, offset => { memberOffset = offset; void attrs.run(() => loadMembers(attrs)); }),
          m('form.admin-member-form', { onsubmit: (event: Event) => {
            event.preventDefault(); void attrs.run(() => setRole(attrs, { issuer: memberIssuer, subject: memberSubject }, memberRole));
          } }, [
            m('h4', t('Add a registered account or save a role')),
            m('p', t('Ask a new user to sign in first and share the account ID from their account menu. Workspace administrators cannot browse unrelated users.')),
            m('.row', m(MemberSelect, { label: t('Choose a known account (optional)'), disabled: attrs.busy,
              checkedId: JSON.stringify([memberIssuer, memberSubject]),
              options: users.items.map(user => ({ id: JSON.stringify([user.issuer, user.subject]), label: accountName(user) })),
              onchange: ([value]) => {
                const user = users.items.find(item => JSON.stringify([item.issuer, item.subject]) === value);
                if (user) { memberIssuer = user.issuer; memberSubject = user.subject; }
              } })),
            m('.row', m(TextInput, { id: 'admin-member-subject', label: t('Account ID'), value: memberSubject,
              isMandatory: true, disabled: attrs.busy, oninput: value => { memberSubject = value; } })),
            m('.row', m(TextInput, { label: t('Identity provider'), value: memberIssuer,
              isMandatory: true, disabled: attrs.busy, oninput: value => { memberIssuer = value; } })),
            m('.row', m(RoleSelect, { label: t('Workspace role'), checkedId: memberRole, disabled: attrs.busy,
              options: [{ id: 'admin', label: t('Workspace admin') }, { id: 'editor', label: t('Editor') }, { id: 'member', label: t('Member') }],
              onchange: ([value]) => { if (value) memberRole = value; } })),
            m(SubmitButton, { label: t('Save membership'), disabled: attrs.busy || !memberSubject.trim() || !memberIssuer.trim() }),
          ]),
          m('div', m(WorkspaceTools, {
            key: selected.id, workspaceId: selected.id, membership: attrs.workspaces.find(item => item.id === selected?.id),
            api: attrs.api, run: attrs.run, notify: attrs.notify, busy: attrs.busy,
          })),
        ]) : null,
      ]) : m('section#admin-users', { role: 'tabpanel', 'aria-label': t('Users') }, [
        m('form.admin-search', { onsubmit: (event: Event) => {
          event.preventDefault(); userOffset = 0; void attrs.run(() => loadUsers(attrs));
        } }, [
          m('.row', m(TextInput, { id: 'user-search', label: t('Find a user by name, verified email or account ID'), value: userSearch,
            disabled: attrs.busy, oninput: value => { userSearch = value; } })),
          m(SubmitButton, { label: t('Search users'), disabled: attrs.busy }),
        ]),
        m('p', t('Registration dates record the first authenticated account visit observed by this platform version, not the Auth0 registration date.')),
        m('.admin-table-scroll', { tabindex: 0, 'aria-label': t('User list') }, m('table', [
          m('caption', attrs.platformAdministrator ? t('Instance users') : t('Users in your managed workspaces')),
          m('thead', m('tr', [t('User'), t('Added here'), t('Registered here'), t('Workspaces')].map(label => m('th', { scope: 'col' }, label)))),
          m('tbody', users.items.map(user => m('tr', { key: JSON.stringify([user.issuer, user.subject]) }, [
            m('td', userCell(user)), m('td', formatDate(user.addedAt)), m('td', formatDate(user.registeredAt)),
            m('td', m(FlatButton, { label: t('{value0} / view workspaces', { value0: user.workspaceCount }), disabled: attrs.busy, onclick: () => void attrs.run(async () => {
              userFilter = user; workspaceId = ''; workspaceSearch = ''; workspaceOffset = 0; selected = undefined;
              await loadWorkspaces(attrs); tab = 'workspaces';
            }) })),
          ]))),
        ])),
        pager(users.total, userOffset, attrs.busy, offset => { userOffset = offset; void attrs.run(() => loadUsers(attrs)); }),
      ]),
    ]),
  };
};
