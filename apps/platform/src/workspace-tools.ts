import m from 'mithril';
import { Button, EmailInput, FlatButton, Select, SubmitButton, TextInput } from 'mithril-materialized';
import type { AdministrationPage, AuditEntry, DirectoryEntry, EditingHold, InvitationRecord, ManagedWorkspace, RetentionPlan, ShareSummary, WorkspacePrivacyPolicy } from '@workspace-platform/storage-contract';
import { t } from './i18n';

interface WorkspaceToolsAttrs {
  workspaceId: string;
  membership?: ManagedWorkspace;
  api: <T>(path: string, method?: string, body?: unknown) => Promise<T>;
  run: (action: () => Promise<void>) => Promise<void>;
  notify: (message: string) => void;
  busy: boolean;
}

const RoleSelect = Select<string>();
const HoldSelect = Select<string>();
const PartnerSelect = Select<string>();
const ForkSelect = Select<string>();
const pageSize = 25;

interface SettingsTabsAttrs {
  selectedTabId: string;
  busy: boolean;
  onTabChange: (id: string) => void;
  tabs: { id: string; title: string; vnode: m.Child }[];
}

const SettingsTabs: m.Component<SettingsTabsAttrs> = {
  view: ({ attrs }) => {
    const index = attrs.tabs.findIndex(tab => tab.id === attrs.selectedTabId);
    return m('div', [
      m('.admin-tabs', { role: 'tablist', 'aria-label': t('Workspace settings'), onkeydown: (event: KeyboardEvent) => {
        if (attrs.busy || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? attrs.tabs.length - 1
          : (index + (event.key === 'ArrowRight' ? 1 : -1) + attrs.tabs.length) % attrs.tabs.length;
        attrs.onTabChange(attrs.tabs[next].id);
        if (event.currentTarget instanceof HTMLElement) {
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
        }
      } }, attrs.tabs.map(tab => m(FlatButton, {
        label: tab.title, role: 'tab', 'aria-selected': String(tab.id === attrs.selectedTabId),
        tabindex: tab.id === attrs.selectedTabId ? 0 : -1, 'aria-controls': tab.id,
        disabled: attrs.busy, onclick: () => attrs.onTabChange(tab.id),
      }))),
      ...attrs.tabs.map(tab => m('section', {
        id: tab.id, role: 'tabpanel', 'aria-label': tab.title, hidden: tab.id !== attrs.selectedTabId,
      }, tab.vnode)),
    ]);
  },
};

export const WorkspaceTools: m.ClosureComponent<WorkspaceToolsAttrs> = () => {
  let invitations: AdministrationPage<InvitationRecord> = { items: [], total: 0 };
  let offset = 0;
  let email = '';
  let role = 'member';
  let secret: (InvitationRecord & { token: string }) | undefined;
  let loaded = false;
  let privacy: { policy: WorkspacePrivacyPolicy; canManagePrivacy: boolean } | undefined;
  let retentionDays = '';
  let purgeAfterDays = '';
  let legalHold = 'false';
  let plan: RetentionPlan | undefined;
  let editingHolds: EditingHold[] | undefined;
  let confirmation = '';
  let audit: AdministrationPage<AuditEntry> = { items: [], total: 0 };
  let auditOffset = 0;
  let directoryListed = false;
  let directory: DirectoryEntry[] = [];
  let shares: ShareSummary[] = [];
  let partnerId = '';
  let documentId = '';
  let forkPermission = 'false';
  let selectedTab = 'workspace-invitations';
  const managed = (attrs: WorkspaceToolsAttrs) => attrs.membership?.role === 'owner' || attrs.membership?.role === 'admin';
  const canManagePrivacy = (attrs: WorkspaceToolsAttrs) => managed(attrs) && privacy?.canManagePrivacy === true;
  const path = (attrs: WorkspaceToolsAttrs) => `/admin/workspaces/${encodeURIComponent(attrs.workspaceId)}`;
  const loadInvitations = async (attrs: WorkspaceToolsAttrs) => {
    invitations = await attrs.api(`${path(attrs)}/invitations?limit=${pageSize}&offset=${offset}`);
  };
  const loadPrivacy = async (attrs: WorkspaceToolsAttrs) => {
    privacy = await attrs.api(`${path(attrs)}/privacy`);
    retentionDays = privacy!.policy.retentionDays?.toString() ?? '';
    purgeAfterDays = privacy!.policy.purgeAfterDays?.toString() ?? '';
    legalHold = String(privacy!.policy.legalHold);
    plan = undefined; confirmation = '';
    editingHolds = undefined;
  };
  const loadAudit = async (attrs: WorkspaceToolsAttrs) => {
    audit = await attrs.api(`${path(attrs)}/audit?limit=${pageSize}&offset=${auditOffset}`);
  };
  const loadCollaboration = async (attrs: WorkspaceToolsAttrs) => {
    const policy = await attrs.api<{ listed: boolean }>(`${path(attrs)}/directory`);
    directoryListed = policy.listed;
    if (managed(attrs)) {
      [directory, shares] = await Promise.all([
        attrs.api<DirectoryEntry[]>(`/workspaces/${encodeURIComponent(attrs.workspaceId)}/directory`),
        attrs.api<ShareSummary[]>(`/workspaces/${encodeURIComponent(attrs.workspaceId)}/shares`),
      ]);
    }
  };
  const initialize = async (attrs: WorkspaceToolsAttrs) => {
    await Promise.all([loadInvitations(attrs), loadPrivacy(attrs), loadAudit(attrs), loadCollaboration(attrs)]);
    loaded = true;
  };
  const createShare = async (attrs: WorkspaceToolsAttrs, offer: boolean) => {
    const base = `/workspaces/${encodeURIComponent(attrs.workspaceId)}`;
    if (offer) await attrs.api(`${base}/shares`, 'POST', { targetWorkspaceId: partnerId, documentId, allowFork: forkPermission === 'true' });
    else await attrs.api(`${base}/share-requests`, 'POST', { sourceWorkspaceId: partnerId, documentId });
    documentId = '';
    await Promise.all([loadCollaboration(attrs), loadAudit(attrs)]);
    attrs.notify(offer ? t('Share offer created. The recipient must accept it.') : t('Share request created. The source owner must approve it.'));
  };
  const shareAction = async (attrs: WorkspaceToolsAttrs, share: ShareSummary, action: string) => {
    await attrs.api(`/workspaces/${encodeURIComponent(attrs.workspaceId)}/shares/${encodeURIComponent(share.id)}/${action}`, 'POST',
      action === 'approve' ? { allowFork: forkPermission === 'true' } : undefined);
    await Promise.all([loadCollaboration(attrs), loadAudit(attrs)]);
    attrs.notify(action === 'fork' ? t('Independent draft created. Source revocation will not remove your copy.') : t('Share action completed.'));
  };
  return {
    oninit: ({ attrs }) => { void attrs.run(() => initialize(attrs)); },
    view: ({ attrs }) => m('section.workspace-tools', [
      m('h3', t('Workspace settings')),
      !loaded ? attrs.busy ? m('p', t('Loading workspace settings...'))
        : m(Button, { label: t('Retry workspace settings'), onclick: () => void attrs.run(() => initialize(attrs)) }) : m(SettingsTabs, {
        selectedTabId: selectedTab, busy: attrs.busy,
        onTabChange: id => { selectedTab = id; if (id !== 'workspace-invitations') secret = undefined; },
        tabs: [{
          id: 'workspace-invitations', title: t('Invitations'),
          vnode: m('section', { 'aria-label': t('Invitations') }, [
          m('h4', t('Invitations')),
          m('p', t('Invite a verified email address. Tokens are shown once and must be sent privately.')),
          managed(attrs) ? m('form', { onsubmit: (event: Event) => {
            event.preventDefault();
            void attrs.run(async () => {
              secret = undefined;
              secret = await attrs.api(`/workspaces/${encodeURIComponent(attrs.workspaceId)}/invitations`, 'POST', { email, role });
              email = ''; offset = 0;
              await Promise.all([loadInvitations(attrs), loadAudit(attrs)]);
              attrs.notify(t('Invitation created. Send its ID and one-time token privately.'));
            });
          } }, [
            m('.row', m(EmailInput, { label: t('Invitation email'), value: email, isMandatory: true,
              disabled: attrs.busy, oninput: value => { email = value; } })),
            m('.row', m(RoleSelect, { label: t('Invitation role'), checkedId: role, disabled: attrs.busy,
              options: ['member', 'editor', 'admin'].map(id => ({ id, label: t(id) })),
              onchange: ([value]) => { if (value) role = value; } })),
            m(SubmitButton, { label: t('Create invitation'), disabled: attrs.busy || !email.trim() }),
          ]) : m('p', t('Creating or revoking invitations requires active workspace owner or admin membership.')),
          secret ? m('section.invitation-secret', [
            m('p', [t('Invitation ID'), ': ', m('code', secret.id)]),
            m('output', { 'aria-label': t('One-time invitation token') }, secret.token),
            m('p', t('This token is not saved in browser storage. Dismiss it before sharing your screen.')),
            m(FlatButton, { label: t('Dismiss invitation token'), onclick: () => { secret = undefined; } }),
          ]) : null,
          invitations.items.length ? m('ul', invitations.items.map(invitation => m('li', { key: invitation.id }, [
            m('code', invitation.id), ' / ', t(invitation.role), ' / ',
            invitation.acceptedAt ? t('Accepted') : Date.parse(invitation.expiresAt) <= Date.now() ? m('span', t('Expired / revoked')) : [
              t('Pending'), managed(attrs) ? m(FlatButton, { label: t('Revoke invitation'), disabled: attrs.busy,
                onclick: () => void attrs.run(async () => {
                  await attrs.api(`${path(attrs)}/invitations/${encodeURIComponent(invitation.id)}/revoke`, 'POST');
                  if (secret?.id === invitation.id) secret = undefined;
                  await Promise.all([loadInvitations(attrs), loadAudit(attrs)]);
                  attrs.notify(t('Invitation revoked.'));
                }) }) : null,
            ],
          ]))) : m('p', t('No invitations yet.')),
          m('.actions', [
            m(FlatButton, { label: t('Previous invitations'), disabled: attrs.busy || offset === 0,
              onclick: () => { offset = Math.max(0, offset - pageSize); void attrs.run(() => loadInvitations(attrs)); } }),
            m(FlatButton, { label: t('Next invitations'), disabled: attrs.busy || offset + pageSize >= invitations.total,
              onclick: () => { offset += pageSize; void attrs.run(() => loadInvitations(attrs)); } }),
          ]),
        ]),
        }, {
          id: 'workspace-sharing', title: t('Directory and sharing'),
          vnode: m('section', { 'aria-label': t('Directory and sharing') }, [
            m('h4', t('Directory and sharing')),
            m('p', directoryListed ? t('This workspace name and description are listed in the instance directory.')
              : t('This workspace is not listed in the instance directory.')),
            attrs.membership?.role === 'owner' ? m(Button, {
              label: directoryListed ? t('Withdraw directory listing') : t('List workspace in directory'), disabled: attrs.busy,
              onclick: () => void attrs.run(async () => {
                await attrs.api(`/workspaces/${encodeURIComponent(attrs.workspaceId)}/directory`, 'PUT', { listed: !directoryListed });
                await Promise.all([loadCollaboration(attrs), loadAudit(attrs)]);
                attrs.notify(t('Directory preference saved. No document access was granted.'));
              }),
            }) : m('p', t('Only the workspace owner can change directory visibility or approve outgoing shares.')),
            managed(attrs) ? [
              m('form', { onsubmit: (event: Event) => {
                event.preventDefault(); void attrs.run(() => createShare(attrs, attrs.membership?.role === 'owner'));
              } }, [
                m('p', t('Offer a published document from this workspace, or request a published document ID supplied by a source manager. Sharing never grants draft access.')),
                m('.row', m(PartnerSelect, { label: t('Partner workspace'), checkedId: partnerId, disabled: attrs.busy,
                  options: [{ id: '', label: t('Choose a listed workspace') }, ...directory.map(item => ({ id: item.id, label: item.name }))],
                  onchange: ([value]) => { partnerId = value ?? ''; } })),
                m('.row', m(TextInput, { label: t('Published document ID'), value: documentId,
                  disabled: attrs.busy, isMandatory: true, oninput: value => { documentId = value; } })),
                attrs.membership?.role === 'owner' ? m('.row', m(ForkSelect, { label: t('Fork permission'), checkedId: forkPermission,
                  disabled: attrs.busy, options: [{ id: 'false', label: t('Read only') }, { id: 'true', label: t('Allow fork') }],
                  onchange: ([value]) => { if (value) forkPermission = value; } })) : null,
                m(SubmitButton, { label: attrs.membership?.role === 'owner' ? t('Offer published document') : t('Request published document'),
                  disabled: attrs.busy || !partnerId || !documentId.trim() }),
                attrs.membership?.role === 'owner' ? m(Button, { label: t('Request published document'),
                  disabled: attrs.busy || !partnerId || !documentId.trim(), onclick: () => void attrs.run(() => createShare(attrs, false)) }) : null,
              ]),
              m(Button, { label: t('Refresh directory and shares'), disabled: attrs.busy,
                onclick: () => void attrs.run(() => loadCollaboration(attrs)) }),
              shares.length ? m('ul', shares.map(share => {
                const outgoing = share.sourceWorkspaceId === attrs.workspaceId;
                const peer = outgoing ? share.targetWorkspaceId : share.sourceWorkspaceId;
                const mayApprove = outgoing && attrs.membership?.role === 'owner' && share.status === 'requested';
                const mayAccept = !outgoing && share.status === 'offered';
                const mayRevoke = ['offered', 'accepted'].includes(share.status) && (!outgoing || attrs.membership?.role === 'owner');
                return m('li', { key: share.id }, [
                  m('strong', directory.find(item => item.id === peer)?.name ?? peer), ' / ', t(share.status),
                  m('p', [t('Document'), ': ', m('code', share.documentId), ' / ', share.allowFork ? t('Fork permitted') : t('Read only')]),
                  m('.actions', [
                    mayApprove ? m(Button, { label: forkPermission === 'true' ? t('Approve share with fork') : t('Approve read-only share'),
                      disabled: attrs.busy, onclick: () => void attrs.run(() => shareAction(attrs, share, 'approve')) }) : null,
                    mayAccept ? m(Button, { label: t('Accept share'), disabled: attrs.busy,
                      onclick: () => void attrs.run(() => shareAction(attrs, share, 'accept')) }) : null,
                    mayApprove || mayAccept ? m(FlatButton, { label: t('Deny share'), disabled: attrs.busy,
                      onclick: () => void attrs.run(() => shareAction(attrs, share, 'deny')) }) : null,
                    !outgoing && share.status === 'accepted' && share.allowFork && attrs.membership?.role === 'owner' ? m(Button, {
                      label: t('Fork received document'), disabled: attrs.busy,
                      onclick: () => void attrs.run(() => shareAction(attrs, share, 'fork')),
                    }) : null,
                    mayRevoke ? m(FlatButton, { label: t('Revoke share'), disabled: attrs.busy,
                      onclick: () => void attrs.run(() => shareAction(attrs, share, 'revoke')) }) : null,
                  ]),
                ]);
              })) : m('p', t('No share requests or offers.')),
            ] : m('p', t('Sharing requires active workspace membership. Platform administration alone does not grant content access.')),
          ]),
        }, {
          id: 'workspace-privacy', title: t('Privacy and retention'),
          vnode: privacy ? m('section', { 'aria-label': t('Privacy and retention') }, [
            m('h4', t('Privacy and retention')),
            m('p', t('Retention is disabled until an operator configures both durations. A legal hold blocks deletion and purge. Policy changes never run retention automatically.')),
            !canManagePrivacy(attrs) ? m('p', t('Changing privacy policy or running retention also requires separately configured privacy-operator authorization.')) : null,
            canManagePrivacy(attrs) ? m('section', [
              m('h5', t('Editing protection')),
              m('p', t('Editing sessions prevent retention until released. Clear an abandoned protection only after checking with its editor.')),
              m(Button, { label: t('Load editing protections'), disabled: attrs.busy,
                onclick: () => void attrs.run(async () => {
                  editingHolds = await attrs.api(`${path(attrs)}/privacy/editing-holds`);
                }) }),
              editingHolds ? editingHolds.length ? m('ul', editingHolds.map(hold => m('li', { key: hold.id }, [
                m('code', hold.documentId), ' / ', hold.actorName || t('Workspace member'), ' / ',
                m('time', { datetime: hold.createdAt }, new Date(hold.createdAt).toLocaleString(document.documentElement.lang)),
                m('details', [m('summary', t('Editor identity')), m('p', hold.actor.subject), m('p', hold.actor.issuer),
                  m('p', [t('Protection ID'), ': ', m('code', hold.id)])]),
                m(FlatButton, { label: t('Clear editing protection'), disabled: attrs.busy,
                  onclick: () => {
                    if (!window.confirm(t('Clear this editing protection? Retention may then delete the document even if the editor has unsaved work.'))) return;
                    void attrs.run(async () => {
                      await attrs.api(`${path(attrs)}/privacy/editing-holds/${encodeURIComponent(hold.id)}`, 'DELETE');
                      editingHolds = await attrs.api(`${path(attrs)}/privacy/editing-holds`);
                      await loadAudit(attrs);
                      attrs.notify(t('Editing protection cleared.'));
                    });
                  } }),
              ]))) : m('p', t('No editing protections.')) : null,
              editingHolds?.length === 100 ? m('p', t('Showing the first 100 protections. Reload after clearing any abandoned protections.')) : null,
            ]) : null,
            m('form', { onsubmit: (event: Event) => {
              event.preventDefault();
              void attrs.run(async () => {
                const days = [retentionDays, purgeAfterDays].map(value => value.trim() ? Number(value) : null);
                if (!days.every(value => value === null || (Number.isInteger(value) && value >= 1 && value <= 36500))
                  || (days[0] === null) !== (days[1] === null)) throw new Error(t('Enter both durations as whole days from 1 to 36500, or leave both empty to disable retention.'));
                await attrs.api(`${path(attrs)}/privacy`, 'PUT', {
                  version: privacy!.policy.version, retentionDays: days[0], purgeAfterDays: days[1], legalHold: legalHold === 'true',
                });
                await Promise.all([loadPrivacy(attrs), loadAudit(attrs)]);
                attrs.notify(t('Privacy policy saved. No retention operation has run.'));
              });
            } }, [
              m('.row', m(TextInput, { label: t('Retention period (days)'), value: retentionDays,
                disabled: attrs.busy || !canManagePrivacy(attrs), oninput: value => { retentionDays = value; } })),
              m('.row', m(TextInput, { label: t('Purge grace (days)'), value: purgeAfterDays,
                disabled: attrs.busy || !canManagePrivacy(attrs), oninput: value => { purgeAfterDays = value; } })),
              m('.row', m(HoldSelect, { label: t('Legal hold'), checkedId: legalHold,
                disabled: attrs.busy || !canManagePrivacy(attrs),
                options: [{ id: 'true', label: t('Enabled') }, { id: 'false', label: t('Disabled') }],
                onchange: ([value]) => { if (value) legalHold = value; } })),
              m(SubmitButton, { label: t('Save privacy policy'), disabled: attrs.busy || !canManagePrivacy(attrs) }),
            ]),
            managed(attrs) ? m(Button, { label: t('Preview retention batch'), disabled: attrs.busy,
              onclick: () => void attrs.run(async () => {
                confirmation = '';
                plan = await attrs.api(`${path(attrs)}/privacy/retention`);
              }) }) : null,
            plan ? m('div', [
              m('p', !plan.configured ? t('Retention is not configured.') : plan.legalHold ? t('A legal hold prevents retention.')
                : t('{count} eligible document(s) in this batch.', { count: plan.candidates.length })),
              m('ul', plan.candidates.map(item => m('li', { key: item.documentId }, [t(item.action), ': ', m('code', item.documentId)]))),
              plan.hasMore ? m('p', t('More eligible documents remain. Each batch requires a new preview and confirmation.')) : null,
              m('p', [t('To execute, confirm this workspace ID'), ': ', m('code', attrs.workspaceId)]),
              m('.row', m(TextInput, { label: t('Workspace ID confirmation'), value: confirmation,
                disabled: attrs.busy || !canManagePrivacy(attrs), oninput: value => { confirmation = value; } })),
              m(Button, { label: t('Run one retention batch'),
                disabled: attrs.busy || !canManagePrivacy(attrs) || !plan.configured || plan.legalHold
                  || !plan.candidates.length || confirmation !== attrs.workspaceId,
                onclick: () => void attrs.run(async () => {
                  await attrs.api(`${path(attrs)}/privacy/retention`, 'POST', {
                    policyVersion: plan!.policyVersion, confirmWorkspaceId: confirmation,
                  });
                  await Promise.all([loadPrivacy(attrs), loadAudit(attrs)]);
                  attrs.notify(t('Retention batch completed. Preview again before running another batch.'));
                }) }),
            ]) : null,
            m(FlatButton, { label: t('Reload privacy policy'), disabled: attrs.busy,
              onclick: () => void attrs.run(() => loadPrivacy(attrs)) }),
          ]) : undefined,
        }, {
          id: 'workspace-audit', title: t('Workspace audit'),
          vnode: m('section', { 'aria-label': t('Workspace audit') }, [
            m('h4', t('Workspace audit')),
            m('p', t('Audit entries contain action metadata, not document bodies, invitation tokens, or credentials.')),
            m(Button, { label: t('Refresh audit'), disabled: attrs.busy, onclick: () => void attrs.run(() => loadAudit(attrs)) }),
            audit.items.length ? m('ul', audit.items.map(entry => m('li', { key: entry.id }, [
              m('strong', t(entry.action)), ' / ', t(entry.outcome), ' / ', m('time', { datetime: entry.createdAt }, new Date(entry.createdAt).toLocaleString(document.documentElement.lang)),
              m('details', [m('summary', t('Audit attribution')), m('p', entry.actor.subject), m('p', entry.actor.issuer),
                m('p', [t('Entity'), ': ', entry.entityId])]),
            ]))) : m('p', t('No audit entries.')),
            m('.actions', [
              m(FlatButton, { label: t('Previous audit entries'), disabled: attrs.busy || auditOffset === 0,
                onclick: () => { auditOffset = Math.max(0, auditOffset - pageSize); void attrs.run(() => loadAudit(attrs)); } }),
              m(FlatButton, { label: t('Next audit entries'), disabled: attrs.busy || auditOffset + pageSize >= audit.total,
                onclick: () => { auditOffset += pageSize; void attrs.run(() => loadAudit(attrs)); } }),
            ]),
          ]),
        }],
      }),
    ]),
  };
};
