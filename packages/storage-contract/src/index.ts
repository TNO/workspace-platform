import type { JsonValue } from '@workspace-platform/contracts';

export interface IdentityKey {
  issuer: string;
  subject: string;
}

export interface DocumentPresence extends IdentityKey {
  expiresAt: string;
}

export type WorkspaceRole = 'owner' | 'admin' | 'editor' | 'member';

export interface WorkspaceMembership {
  workspaceId: string;
  identity: IdentityKey;
  role: WorkspaceRole;
  active: boolean;
}

export interface SetWorkspaceMembership {
  workspaceId: string;
  actor: IdentityKey;
  member: IdentityKey;
  role: WorkspaceRole | null;
  /** Trusted runtime capability, never supplied by a client request. */
  platformAdministrator?: boolean;
}

export interface UserRecord extends IdentityKey {
  displayName: string;
  verifiedEmail: string | null;
  addedAt: string;
  registeredAt: string | null;
  lastSeenAt: string | null;
}

export interface AdministrationScope {
  actor: IdentityKey;
  platformAdministrator: boolean;
}

export interface AdministrationQuery {
  limit: number;
  offset: number;
  search: string;
  member?: IdentityKey;
  workspaceId?: string;
}

export interface AdministrationPage<T> {
  items: T[];
  total: number;
}

export interface AdministrativeWorkspace {
  id: string;
  name: string;
  description: string;
  owner: IdentityKey;
  createdAt: string;
  memberCount: number;
}

export interface AdministrativeUser extends UserRecord {
  workspaceCount: number;
}

export interface AdministrativeMember extends UserRecord {
  role: WorkspaceRole;
  active: boolean;
  membershipRecordedAt: string;
}

export interface CreateInvitation {
  id: string;
  workspaceId: string;
  actor: IdentityKey;
  email: string;
  role: Exclude<WorkspaceRole, 'owner'>;
  token: string;
  expiresAt?: string;
  createdAt?: string;
}

export interface InvitationRecord {
  id: string;
  workspaceId: string;
  role: Exclude<WorkspaceRole, 'owner'>;
  expiresAt: string;
  acceptedAt: string | null;
}

export interface RateLimitRequest {
  workspaceId: string;
  actor: IdentityKey;
  action: string;
  limit: number;
  windowMs: number;
  attemptedAt?: string;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetsAt: string;
}

export interface AcceptInvitation {
  invitationId: string;
  actor: IdentityKey;
  verifiedEmail: string;
  token: string;
  acceptedAt?: string;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  description: string;
  owner: IdentityKey;
  version: number;
  content: JsonValue;
  createdAt: string;
  updatedAt: string;
}

export interface ManagedWorkspace {
  id: string;
  name: string;
  description: string;
  role: WorkspaceRole;
}

export interface DirectoryEntry {
  id: string;
  name: string;
  description: string;
}

export interface CreateShare {
  id: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  documentId: string;
  actor: IdentityKey;
  allowFork: boolean;
}

export interface ShareSummary {
  id: string;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  documentId: string;
  status: 'requested' | 'offered' | 'accepted' | 'denied' | 'revoked';
  allowFork: boolean;
}

export interface CreateWorkspace {
  id: string;
  name: string;
  description?: string;
  owner: IdentityKey;
  actor?: IdentityKey;
  content?: JsonValue;
  createdAt?: string;
}

export interface SaveWorkspaceContent {
  id: string;
  actor: IdentityKey;
  expectedVersion: number;
  content: JsonValue;
  updatedAt?: string;
}

export interface DocumentRecord {
  id: string;
  workspaceId: string;
  revision: number;
  content: JsonValue;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceDocument extends DocumentRecord {
  permission: 'read' | 'edit';
}

export interface DocumentComment {
  id: string;
  documentId: string;
  revision: number;
  authorName: string;
  text: string;
  itemReference: string | null;
  createdAt: string;
}

export interface AddDocumentComment {
  workspaceId: string;
  documentId: string;
  revision: number;
  actor: IdentityKey;
  text: string;
  itemReference: string | null;
  createdAt: string;
}

export interface SaveDocument {
  workspaceId: string;
  documentId: string;
  actor: IdentityKey;
  mutationId: string;
  expectedRevision: number | null;
  content: JsonValue;
  updatedAt?: string;
}

export interface GrantDocumentAccess {
  workspaceId: string;
  documentId: string;
  actor: IdentityKey;
  grantee: IdentityKey;
  permission: 'read' | 'edit';
  granted: boolean;
}

export interface PublishDocument {
  workspaceId: string;
  documentId: string;
  actor: IdentityKey;
  revision: number | null;
  updatedAt?: string;
}

export interface DeleteDocument {
  workspaceId: string;
  documentId: string;
  actor: IdentityKey;
  mutationId: string;
  expectedRevision: number;
  deletedAt?: string;
}

export interface WorkspaceChange {
  changeId: number;
  workspaceId: string;
  documentId: string | null;
  revision: number | null;
  kind: 'document' | 'published' | 'access' | 'deleted';
  createdAt: string;
}

export interface WorkspaceSnapshot {
  watermark: number;
  documents: DocumentRecord[];
}

export interface AuditEntry {
  id: string;
  workspaceId: string;
  actor: IdentityKey;
  action: string;
  entityId: string;
  outcome: string;
  createdAt: string;
}

export interface WorkspacePrivacyPolicy {
  workspaceId: string;
  version: number;
  retentionDays: number | null;
  purgeAfterDays: number | null;
  legalHold: boolean;
}

export interface SetWorkspacePrivacyPolicy extends WorkspacePrivacyPolicy {
  actor: IdentityKey;
  updatedAt: string;
}

export interface RetentionPlan {
  workspaceId: string;
  policyVersion: number;
  evaluatedAt: string;
  legalHold: boolean;
  configured: boolean;
  candidates: Array<{ documentId: string; revision: number; action: 'delete' | 'purge' }>;
  hasMore: boolean;
}

export interface EditingHold {
  id: string;
  documentId: string;
  actor: IdentityKey;
  actorName: string;
  createdAt: string;
}

export interface InstanceCatalogueVersion {
  catalogueVersion: string;
  content: JsonValue;
  createdAt: string;
}

export interface SaveInstanceCatalogue {
  actor: IdentityKey;
  expectedVersion: string | null;
  catalogueVersion: string;
  content: JsonValue;
  createdAt: string;
}

export interface PersonalDataExport {
  formatVersion: 1;
  exportedAt: string;
  account: UserRecord;
  workspaces: ManagedWorkspace[];
}

export type MigrationTable = 'identities' | 'workspaces' | 'memberships' | 'documents'
  | 'document_revisions' | 'document_comments' | 'document_editing_holds' | 'document_grants' | 'shares' | 'audit_log' | 'workspace_privacy';
export type MigrationRow = Record<string, string | number | null>;

export interface MigrationState {
  schemaVersion: number;
  tables: Record<MigrationTable, MigrationRow[]>;
}

export interface MigrationReceipt {
  id: string;
  checksum: string;
  status: 'staged' | 'committed' | 'rolled-back';
}

export interface StageMigration {
  id: string;
  checksum: string;
  state: MigrationState;
  operator: string;
  recordedAt: string;
}

interface WorkspaceStorageOperations {
  migrate(targetVersion?: number): void;
  schemaVersion(): number;
  registerUser(actor: IdentityKey, seenAt: string, verifiedEmail?: string, displayName?: string): UserRecord;
  getUser(actor: IdentityKey): UserRecord | null;
  updateDisplayName(actor: IdentityKey, displayName: string, updatedAt: string): UserRecord;
  recordAdministrationConfiguration(administrators: IdentityKey[], workspaceCreation: 'authenticated' | 'platform-admin', recordedAt: string, operator?: string): void;
  listAdministrativeWorkspaces(scope: AdministrationScope, query: AdministrationQuery): AdministrationPage<AdministrativeWorkspace>;
  listAdministrativeUsers(scope: AdministrationScope, query: AdministrationQuery): AdministrationPage<AdministrativeUser>;
  listAdministrativeMembers(workspaceId: string, scope: AdministrationScope, query: AdministrationQuery): AdministrationPage<AdministrativeMember>;
  createWorkspace(input: CreateWorkspace): WorkspaceRecord;
  getWorkspace(id: string): WorkspaceRecord | null;
  getMembership(workspaceId: string, identity: IdentityKey): WorkspaceMembership | null;
  listWorkspaces(actor: IdentityKey): ManagedWorkspace[];
  listWorkspaceDocuments(workspaceId: string, actor: IdentityKey): WorkspaceDocument[];
  importDocuments(workspaceId: string, actor: IdentityKey, documents: JsonValue[]): DocumentRecord[];
  setDirectoryListed(workspaceId: string, actor: IdentityKey, listed: boolean): void;
  getDirectoryListed(workspaceId: string, scope: AdministrationScope): boolean;
  listDirectory(workspaceId: string, actor: IdentityKey): DirectoryEntry[];
  offerShare(input: CreateShare): void;
  requestShare(input: Omit<CreateShare, 'allowFork'>): void;
  approveShare(workspaceId: string, shareId: string, actor: IdentityKey, allowFork: boolean): void;
  acceptShare(workspaceId: string, shareId: string, actor: IdentityKey): void;
  denyShare(workspaceId: string, shareId: string, actor: IdentityKey): void;
  revokeShare(workspaceId: string, shareId: string, actor: IdentityKey): void;
  listShares(workspaceId: string, actor: IdentityKey): ShareSummary[];
  listReceivedDocuments(workspaceId: string, actor: IdentityKey): DocumentRecord[];
  forkReceivedDocument(workspaceId: string, shareId: string, actor: IdentityKey, documentId: string): DocumentRecord;
  updatePresence(workspaceId: string, documentId: string, actor: IdentityKey, now: string): void;
  listPresence(workspaceId: string, documentId: string, actor: IdentityKey, now: string): DocumentPresence[];
  createEditingHold(workspaceId: string, documentId: string, actor: IdentityKey, id: string, createdAt: string): void;
  listEditingHolds(workspaceId: string, actor: IdentityKey, documentId?: string, holdId?: string): EditingHold[];
  releaseEditingHold(workspaceId: string, id: string, actor: IdentityKey, operator: boolean, documentId?: string): void;
  getInstanceCatalogue(actor: IdentityKey, catalogueVersion?: string): InstanceCatalogueVersion | null;
  saveInstanceCatalogue(input: SaveInstanceCatalogue): InstanceCatalogueVersion;
  setMembership(input: SetWorkspaceMembership): WorkspaceMembership | null;
  createInvitation(input: CreateInvitation): InvitationRecord;
  getInvitation(id: string): InvitationRecord | null;
  acceptInvitation(input: AcceptInvitation): WorkspaceMembership;
  consumeRateLimit(input: RateLimitRequest): RateLimitResult;
  saveWorkspaceContent(input: SaveWorkspaceContent): WorkspaceRecord;
  saveDocument(input: SaveDocument): DocumentRecord;
  getDocument(workspaceId: string, documentId: string): DocumentRecord | null;
  getReadableDocument(
    workspaceId: string,
    documentId: string,
    actor: IdentityKey,
    visibility: 'draft' | 'published',
  ): DocumentRecord | null;
  getPublishedRevisionDocument(
    workspaceId: string,
    documentId: string,
    revision: number,
    actor: IdentityKey,
  ): DocumentRecord | null;
  listDocumentComments(workspaceId: string, documentId: string, revision: number, actor: IdentityKey, offset: number): DocumentComment[] | null;
  addDocumentComment(input: AddDocumentComment): DocumentComment | null;
  grantDocumentAccess(input: GrantDocumentAccess): void;
  publishDocument(input: PublishDocument): void;
  deleteDocument(input: DeleteDocument): void;
  changeWatermark(workspaceId: string): number;
  getPublishedSnapshot(workspaceId: string, actor: IdentityKey): WorkspaceSnapshot;
  hasVisibilityChangesAfter(workspaceId: string, after: number, through: number): boolean;
  listChanges(workspaceId: string, after: number, through: number, limit: number): WorkspaceChange[];
  listAudit(workspaceId: string): AuditEntry[];
  getPublishedRevision(documentId: string): number | null;
  listInvitations(workspaceId: string, scope: AdministrationScope, query: AdministrationQuery): AdministrationPage<InvitationRecord>;
  revokeInvitation(workspaceId: string, invitationId: string, actor: IdentityKey, revokedAt: string): void;
  listWorkspaceAudit(workspaceId: string, scope: AdministrationScope, query: AdministrationQuery): AdministrationPage<AuditEntry>;
  getPrivacyPolicy(workspaceId: string, scope: AdministrationScope): WorkspacePrivacyPolicy;
  setPrivacyPolicy(input: SetWorkspacePrivacyPolicy): WorkspacePrivacyPolicy;
  planRetention(workspaceId: string, actor: IdentityKey, evaluatedAt: string, limit: number): RetentionPlan;
  runRetention(workspaceId: string, actor: IdentityKey, policyVersion: number, evaluatedAt: string, limit: number): RetentionPlan;
  exportPersonalData(actor: IdentityKey, exportedAt: string): PersonalDataExport;
  exportMigration(workspaceIds: string[], operator: string): MigrationState;
  validateMigration(state: MigrationState, operator: string): void;
  stageMigration(input: StageMigration): MigrationReceipt;
  commitMigration(id: string, operator: string, recordedAt: string): MigrationReceipt;
  rollbackMigration(id: string, operator: string, recordedAt: string): MigrationReceipt;
  close(): void;
}

export type WorkspaceStorage = {
  [Operation in keyof WorkspaceStorageOperations]:
    (...parameters: Parameters<WorkspaceStorageOperations[Operation]>) =>
      Promise<ReturnType<WorkspaceStorageOperations[Operation]>>;
};

export class RevisionConflictError extends Error {
  constructor(message = 'The resource has changed since it was read.') {
    super(message);
    this.name = 'RevisionConflictError';
  }
}

export class AdministrationConfigurationError extends Error {
  constructor() {
    super('Administration configuration requires an audited operator command. See the deployment documentation.');
    this.name = 'AdministrationConfigurationError';
  }
}

export class MutationReplayError extends Error {
  constructor() {
    super('A mutation ID cannot be reused with a different payload.');
    this.name = 'MutationReplayError';
  }
}

export class AuthorizationError extends Error {
  constructor() {
    super('The actor is not authorized to perform this operation.');
    this.name = 'AuthorizationError';
  }
}

export class InvitationRejectedError extends Error {
  constructor() {
    super('The invitation is invalid, expired, or already used.');
    this.name = 'InvitationRejectedError';
  }
}

export class PrivacyPolicyError extends Error {
  constructor(readonly code: 'privacy_policy_required' | 'legal_hold') {
    super(code === 'legal_hold' ? 'A legal hold prevents this operation.' : 'An explicit retention policy is required.');
    this.name = 'PrivacyPolicyError';
  }
}

export class MigrationValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationValidationError';
  }
}
