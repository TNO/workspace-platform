import { createHash } from 'node:crypto';
import type { IdentityKey, MigrationRow, MigrationState, UserRecord } from '../packages/storage-contract/src/index.js';
import { canonicalJson, stateChecksum, validateMigrationState } from '../packages/migration/src/manifest.js';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function identity(value: unknown): IdentityKey {
  if (!record(value) || Object.keys(value).length !== 2 || typeof value.issuer !== 'string'
    || typeof value.subject !== 'string' || !value.issuer || !value.subject
    || value.issuer.length > 2048 || value.subject.length > 2048) throw new Error('Invalid identity mapping.');
  return { issuer: value.issuer, subject: value.subject };
}
const key = (value: IdentityKey) => JSON.stringify([value.issuer, value.subject]);

export async function planMigration(
  original: MigrationState,
  mapping: unknown,
  trustedIssuers: string[],
  allowGrantRemapping: boolean,
  getUser: (actor: IdentityKey) => Promise<UserRecord | null>,
) {
  if (!record(mapping) || !Array.isArray(mapping.workspaces) || !Array.isArray(mapping.identities)
    || typeof mapping.approveGrantRemapping !== 'boolean'
    || Object.keys(mapping).some(name => !['workspaces', 'identities', 'approveGrantRemapping'].includes(name))) {
    throw new Error('Supply explicit workspace and issuer/subject identity mappings.');
  }
  const state = structuredClone(original);
  const workspaces = new Map<string, string>();
  const identities = new Map<string, IdentityKey>();
  const sourceKeys = new Set(state.tables.identities.map(row => key({ issuer: String(row.issuer), subject: String(row.subject) })));
  const targets = new Set<string>();
  let remappedWorkspaces = 0;
  let remappedIdentities = 0;
  for (const entry of mapping.workspaces) {
    if (!record(entry) || Object.keys(entry).length !== 2 || typeof entry.source !== 'string'
      || typeof entry.target !== 'string' || !entry.target || entry.target.length > 256
      || workspaces.has(entry.source) || [...workspaces.values()].includes(entry.target)
      || !state.tables.workspaces.some(row => row.id === entry.source)) throw new Error('Invalid or duplicate workspace mapping.');
    workspaces.set(entry.source, entry.target);
    if (entry.source !== entry.target) remappedWorkspaces++;
  }
  for (const entry of mapping.identities) {
    if (!record(entry) || Object.keys(entry).length !== 2) throw new Error('Invalid identity mapping.');
    const source = identity(entry.source);
    const target = identity(entry.target);
    if (!sourceKeys.has(key(source)) || identities.has(key(source)) || targets.has(key(target))
      || !trustedIssuers.includes(source.issuer) || !trustedIssuers.includes(target.issuer)) {
      throw new Error('Identity mappings must be unique and use explicitly trusted issuers.');
    }
    identities.set(key(source), target); targets.add(key(target));
    if (key(source) !== key(target)) {
      if (sourceKeys.has(key(target))) throw new Error('Do not merge or recycle source identities when remapping historical ownership.');
      const verified = await getUser(target);
      if (!verified?.registeredAt) throw new Error('Remapped identities must be authenticated, registered target accounts.');
      state.tables.identities.push({
        issuer: target.issuer, subject: target.subject, created_at: verified.addedAt,
        display_name: '', verified_email: null, registered_at: null, last_seen_at: null,
      });
      remappedIdentities++;
    }
  }
  if (workspaces.size !== original.tables.workspaces.length || identities.size !== original.tables.identities.length) {
    throw new Error('Every workspace and identity needs an explicit mapping, including preserved identities.');
  }
  if ((remappedWorkspaces || remappedIdentities) && (!allowGrantRemapping || !mapping.approveGrantRemapping)) {
    throw new Error('Grant remapping requires both operator policy and explicit mapping approval.');
  }
  const mappedIdentity = (row: MigrationRow, prefix = '') => {
    const target = identities.get(key({ issuer: String(row[`${prefix}issuer`]), subject: String(row[`${prefix}subject`]) }))!;
    row[`${prefix}issuer`] = target.issuer; row[`${prefix}subject`] = target.subject;
  };
  for (const row of state.tables.workspaces) {
    row.id = workspaces.get(String(row.id))!;
    mappedIdentity(row, 'owner_');
  }
  for (const rows of Object.values(state.tables)) for (const row of rows) {
    if ('workspace_id' in row) row.workspace_id = workspaces.get(String(row.workspace_id))!;
    if ('source_workspace_id' in row) row.source_workspace_id = workspaces.get(String(row.source_workspace_id))!;
    if ('target_workspace_id' in row) row.target_workspace_id = workspaces.get(String(row.target_workspace_id))!;
  }
  for (const row of [...state.tables.memberships, ...state.tables.document_grants, ...(state.tables.document_editing_holds ?? [])]) mappedIdentity(row);
  for (const row of state.tables.documents) {
    const source = { issuer: String(row.created_by_issuer), subject: String(row.created_by_subject) };
    const target = identities.get(key(source))!;
    if (key(source) === key(target) || !state.tables.memberships.some(member =>
      member.workspace_id === row.workspace_id && member.issuer === target.issuer && member.subject === target.subject)) continue;
    const grant = state.tables.document_grants.find(item => item.document_id === row.id
      && item.issuer === target.issuer && item.subject === target.subject);
    if (grant) grant.permission = 'edit';
    else state.tables.document_grants.push({ workspace_id: row.workspace_id, document_id: row.id,
      issuer: target.issuer, subject: target.subject, permission: 'edit' });
  }
  for (const rows of Object.values(state.tables)) rows.sort((a, b) => canonicalJson(a) < canonicalJson(b) ? -1 : canonicalJson(a) > canonicalJson(b) ? 1 : 0);
  validateMigrationState(state);
  return {
    state, checksum: stateChecksum(state), remappedWorkspaces, remappedIdentities,
    mappingChecksum: createHash('sha256').update(canonicalJson(mapping)).digest('hex'),
  };
}
