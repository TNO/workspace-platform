import { randomBytes, randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AccessTokenVerifier, OidcProfileResolver } from '@workspace-platform/identity';
import type { JsonValue } from '@workspace-platform/contracts';
import {
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  PrivacyPolicyError,
  RevisionConflictError,
  type IdentityKey,
  type AdministrationQuery,
  type WorkspaceStorage,
} from '@workspace-platform/storage-contract';
import { requireAccessToken, type AuthenticatedEnvironment } from './auth.js';
import {
  createChangeFeed,
  ExpiredChangeCursorError,
  InvalidChangeCursorError,
} from './sync.js';

export interface WorkspaceApiOptions {
  storage: WorkspaceStorage;
  verifier: AccessTokenVerifier;
  cursorSecret: string;
  now?: () => string;
  platformAdministrators?: IdentityKey[];
  privacyOperators?: IdentityKey[];
  workspaceCreation?: 'authenticated' | 'platform-admin';
  resolveProfile?: OidcProfileResolver;
}

function isBoundedJsonValue(value: unknown): value is JsonValue {
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }];
  while (pending.length) {
    const item = pending.pop()!;
    if (item.depth > 64) return false;
    if (item.value === null || typeof item.value === 'string' || typeof item.value === 'boolean') continue;
    if (typeof item.value === 'number') {
      if (!Number.isFinite(item.value)) return false;
      continue;
    }
    if (Array.isArray(item.value)) {
      for (const child of item.value) pending.push({ value: child, depth: item.depth + 1 });
      continue;
    }
    if (!isRecord(item.value)) return false;
    for (const child of Object.values(item.value)) pending.push({ value: child, depth: item.depth + 1 });
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!isRecord(value)) return false;
  return Object.values(value).every(isJsonValue);
}

function identity(value: unknown): IdentityKey | null {
  if (!isRecord(value) || typeof value.issuer !== 'string' || typeof value.subject !== 'string'
    || !value.issuer || !value.subject) return null;
  return { issuer: value.issuer, subject: value.subject };
}

function jsonResponseError(
  context: Context<AuthenticatedEnvironment>,
  code: string,
  status: 400 | 403 | 404 | 409 | 410 | 429 | 500,
) {
  return context.json({ error: { code } }, status);
}

function isRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

export function createWorkspaceApi({
  storage,
  verifier,
  cursorSecret,
  now = () => new Date().toISOString(),
  platformAdministrators = [],
  privacyOperators = [],
  workspaceCreation = 'authenticated',
  resolveProfile,
}: WorkspaceApiOptions) {
  const app = new Hono<AuthenticatedEnvironment>();
  const authenticate = requireAccessToken(verifier);
  const changeFeed = createChangeFeed(storage, cursorSecret);
  const preventStorage = async (context: Context<AuthenticatedEnvironment>, next: () => Promise<void>) => {
    context.header('cache-control', 'no-store');
    await next();
  };
  const isPlatformAdministrator = (actor: IdentityKey) => platformAdministrators.some(
    admin => admin.issuer === actor.issuer && admin.subject === actor.subject);
  const isPrivacyOperator = (actor: IdentityKey) => privacyOperators.some(
    operator => operator.issuer === actor.issuer && operator.subject === actor.subject);
  const canAdminister = async (actor: IdentityKey) => isPlatformAdministrator(actor)
    || (await storage.listWorkspaces(actor)).some(workspace => workspace.role === 'owner' || workspace.role === 'admin');
  const scope = (context: Context<AuthenticatedEnvironment>) => ({
    actor: context.get('principal'), platformAdministrator: isPlatformAdministrator(context.get('principal')),
  });
  function administrationQuery(context: Context<AuthenticatedEnvironment>): AdministrationQuery | null {
    const limit = Number(context.req.query('limit') ?? 50);
    const offset = Number(context.req.query('offset') ?? 0);
    const search = context.req.query('search') ?? '';
    const memberIssuer = context.req.query('memberIssuer');
    const memberSubject = context.req.query('memberSubject');
    const workspaceId = context.req.query('workspaceId');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset)
      || offset < 0 || offset > 1_000_000 || search.length > 200
      || (memberIssuer !== undefined && memberIssuer.length > 2048) || (memberSubject !== undefined && memberSubject.length > 2048)
      || (workspaceId !== undefined && (!workspaceId || workspaceId.length > 256))
      || ((memberIssuer !== undefined || memberSubject !== undefined) && (!memberIssuer || !memberSubject))) return null;
    return { limit, offset, search,
      ...(memberIssuer && memberSubject ? { member: { issuer: memberIssuer, subject: memberSubject } } : {}),
      ...(workspaceId ? { workspaceId } : {}) };
  }

  app.get('/api/v1/health', (context) => context.json({ status: 'ok' }));
  for (const path of [
    '/api/v1/me',
    '/api/v1/me/*',
    '/api/v1/workspaces/:workspaceId/directory',
    '/api/v1/workspaces/:workspaceId/shares',
    '/api/v1/workspaces/:workspaceId/shares/*',
    '/api/v1/workspaces/:workspaceId/share-requests',
    '/api/v1/workspaces/:workspaceId/documents',
    '/api/v1/workspaces/:workspaceId/documents/*',
    '/api/v1/workspaces/:workspaceId/documents/:documentId/grants',
    '/api/v1/workspaces/:workspaceId/sync',
    '/api/v1/workspaces/:workspaceId/received',
  ]) app.use(path, preventStorage);
  app.use('/api/v1/workspaces', authenticate);
  app.use('/api/v1/workspaces/*', authenticate);
  app.use('/api/v1/invitations/*', authenticate);
  app.use('/api/v1/me', authenticate);
  app.use('/api/v1/me/*', authenticate);
  app.use('/api/v1/instance/catalogue', async (context, next) => {
    context.header('cache-control', 'no-store');
    await next();
  });
  app.use('/api/v1/instance/catalogue', authenticate);
  app.use('/api/v1/admin/*', authenticate);
  app.use('/api/v1/admin/*', async (context, next) => {
    if (!(await canAdminister(context.get('principal')))) return jsonResponseError(context, 'forbidden', 403);
    await next();
  });
  for (const path of ['/api/v1/me/profile', '/api/v1/admin/workspaces/:workspaceId/members',
    '/api/v1/admin/workspaces/:workspaceId/privacy', '/api/v1/admin/workspaces/:workspaceId/privacy/*']) {
    app.use(path, bodyLimit({ maxSize: 4096, onError: context => context.json({ error: { code: 'payload_too_large' } }, 413) }));
  }
  app.use('/api/v1/workspaces/:workspaceId/collections', bodyLimit({
    maxSize: 2_000_000,
    onError: (context) => context.json({ error: { code: 'payload_too_large' } }, 413),
  }));
  app.use('/api/v1/instance/catalogue', bodyLimit({
    maxSize: 2_000_000,
    onError: context => context.json({ error: { code: 'payload_too_large' } }, 413),
  }));
  app.use('/api/v1/workspaces/:workspaceId/documents/:documentId/comments', bodyLimit({
    maxSize: 16_384,
    onError: context => context.json({ error: { code: 'payload_too_large' } }, 413),
  }));

  app.get('/api/v1/instance/catalogue', async context => {
    const version = context.req.query('version');
    if (version !== undefined && (!version || version.length > 200)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const catalogue = await storage.getInstanceCatalogue(context.get('principal'), version);
    if (!catalogue) return jsonResponseError(context, 'not_found', 404);
    return context.json(catalogue);
  });
  app.put('/api/v1/instance/catalogue', async context => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || !(body.expectedVersion === null
      || (typeof body.expectedVersion === 'string' && !!body.expectedVersion && body.expectedVersion.length <= 200))
      || typeof body.catalogueVersion !== 'string' || !body.catalogueVersion || body.catalogueVersion.length > 200
      || !isBoundedJsonValue(body.content)
      || new TextEncoder().encode(JSON.stringify(body.content)).length > 1_900_000) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const catalogue = await storage.saveInstanceCatalogue({
      actor: context.get('principal'),
      expectedVersion: body.expectedVersion,
      catalogueVersion: body.catalogueVersion,
      content: body.content,
      createdAt: now(),
    });
    return context.json(catalogue, 201);
  });

  app.get('/api/v1/me', async (context) => {
    const actor = context.get('principal');
    return context.json({ issuer: actor.issuer, subject: actor.subject,
      profile: (await storage.registerUser(actor, now(), actor.verifiedEmail)),
      workspaces: (await storage.listWorkspaces(actor)),
      platformAdministrator: isPlatformAdministrator(actor), canAdminister: (await canAdminister(actor)),
      privacyOperator: isPrivacyOperator(actor),
      canCreateWorkspace: workspaceCreation === 'authenticated' || isPlatformAdministrator(actor) });
  });
  app.get('/api/v1/me/privacy-export', async context => {
    context.header('cache-control', 'no-store');
    context.header('content-disposition', 'attachment; filename="workspace-account.json"');
    return context.json(await storage.exportPersonalData(context.get('principal'), now()));
  });
  app.put('/api/v1/me/profile', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.displayName !== 'string' || body.displayName.trim().length > 120) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    return context.json((await storage.updateDisplayName(context.get('principal'), body.displayName.trim(), now())));
  });
  app.post('/api/v1/me/profile/sync', async (context) => {
    if (!resolveProfile) return jsonResponseError(context, 'profile_sync_unavailable', 404);
    const actor = context.get('principal');
    const profile = await resolveProfile(context.req.header('authorization')!.slice(7), actor);
    return context.json((await storage.registerUser(actor, now(), profile.verifiedEmail ?? actor.verifiedEmail, profile.displayName)));
  });
  app.get('/api/v1/admin/workspaces', async (context) => {
    const query = administrationQuery(context);
    if (!query) return jsonResponseError(context, 'invalid_request', 400);
    return context.json((await storage.listAdministrativeWorkspaces(scope(context), query)));
  });
  app.get('/api/v1/admin/users', async (context) => {
    const query = administrationQuery(context);
    if (!query) return jsonResponseError(context, 'invalid_request', 400);
    return context.json((await storage.listAdministrativeUsers(scope(context), query)));
  });
  app.get('/api/v1/admin/workspaces/:workspaceId/members', async (context) => {
    const query = administrationQuery(context);
    if (!query) return jsonResponseError(context, 'invalid_request', 400);
    return context.json((await storage.listAdministrativeMembers(context.req.param('workspaceId'), scope(context), query)));
  });
  app.get('/api/v1/admin/workspaces/:workspaceId/invitations', async context => {
    const query = administrationQuery(context);
    if (!query) return jsonResponseError(context, 'invalid_request', 400);
    return context.json(await storage.listInvitations(context.req.param('workspaceId'), scope(context), query));
  });
  app.post('/api/v1/admin/workspaces/:workspaceId/invitations/:invitationId/revoke', async context => {
    await storage.revokeInvitation(context.req.param('workspaceId'), context.req.param('invitationId'), context.get('principal'), now());
    return context.body(null, 204);
  });
  app.get('/api/v1/admin/workspaces/:workspaceId/audit', async context => {
    const query = administrationQuery(context);
    if (!query) return jsonResponseError(context, 'invalid_request', 400);
    return context.json(await storage.listWorkspaceAudit(context.req.param('workspaceId'), scope(context), query));
  });
  app.get('/api/v1/admin/workspaces/:workspaceId/directory', async context =>
    context.json({ listed: await storage.getDirectoryListed(context.req.param('workspaceId'), scope(context)) }));
  async function canManagePrivacy(context: Context<AuthenticatedEnvironment>): Promise<boolean> {
    const actor = context.get('principal');
    if (!isPrivacyOperator(actor)) return false;
    const member = await storage.getMembership(context.req.param('workspaceId')!, actor);
    return !!member?.active && (member.role === 'owner' || member.role === 'admin');
  }
  app.get('/api/v1/admin/workspaces/:workspaceId/privacy', async context => context.json({
    policy: await storage.getPrivacyPolicy(context.req.param('workspaceId'), scope(context)),
    canManagePrivacy: await canManagePrivacy(context),
  }));
  app.put('/api/v1/admin/workspaces/:workspaceId/privacy', async context => {
    if (!await canManagePrivacy(context)) return jsonResponseError(context, 'forbidden', 403);
    const body: unknown = await context.req.json().catch(() => null);
    const validDays = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 36500);
    if (!isRecord(body) || typeof body.version !== 'number' || !Number.isInteger(body.version) || body.version < 0
      || !validDays(body.retentionDays) || !validDays(body.purgeAfterDays)
      || (body.retentionDays === null) !== (body.purgeAfterDays === null) || typeof body.legalHold !== 'boolean') {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    return context.json(await storage.setPrivacyPolicy({
      workspaceId: context.req.param('workspaceId'), actor: context.get('principal'), version: body.version,
      retentionDays: body.retentionDays, purgeAfterDays: body.purgeAfterDays,
      legalHold: body.legalHold, updatedAt: now(),
    }));
  });
  app.post('/api/v1/admin/workspaces/:workspaceId/privacy/retention', async context => {
    if (!await canManagePrivacy(context)) return jsonResponseError(context, 'forbidden', 403);
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.policyVersion !== 'number' || !Number.isInteger(body.policyVersion) || body.policyVersion < 0
      || body.confirmWorkspaceId !== context.req.param('workspaceId')) return jsonResponseError(context, 'invalid_request', 400);
    return context.json(await storage.runRetention(context.req.param('workspaceId'), context.get('principal'), body.policyVersion, now(), 25));
  });
  app.get('/api/v1/admin/workspaces/:workspaceId/privacy/retention', async context =>
    context.json(await storage.planRetention(context.req.param('workspaceId'), context.get('principal'), now(), 25)));
  app.get('/api/v1/admin/workspaces/:workspaceId/privacy/editing-holds', async context => {
    if (!await canManagePrivacy(context)) return jsonResponseError(context, 'forbidden', 403);
    return context.json(await storage.listEditingHolds(context.req.param('workspaceId'), context.get('principal')));
  });
  app.delete('/api/v1/admin/workspaces/:workspaceId/privacy/editing-holds/:holdId', async context => {
    if (!await canManagePrivacy(context)) return jsonResponseError(context, 'forbidden', 403);
    await storage.releaseEditingHold(context.req.param('workspaceId'), context.req.param('holdId'), context.get('principal'), true);
    return context.body(null, 204);
  });
  app.put('/api/v1/admin/workspaces/:workspaceId/members', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    const member = identity(body);
    const role = isRecord(body) && (body.role === null || body.role === 'admin' || body.role === 'editor' || body.role === 'member')
      ? body.role : undefined;
    if (!member || role === undefined) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    if (!(await storage.getUser(member))) return jsonResponseError(context, 'invalid_member', 400);
    return context.json((await storage.setMembership({
      workspaceId: context.req.param('workspaceId'), actor: context.get('principal'), member,
      role,
      platformAdministrator: isPlatformAdministrator(context.get('principal')),
    })));
  });

  async function rateLimit(
    context: Context<AuthenticatedEnvironment>,
    workspaceId: string,
    action: string,
    limit: number,
  ) {
    const result = (await storage.consumeRateLimit({
      workspaceId,
      actor: context.get('principal'),
      action,
      limit,
      windowMs: 60_000,
      attemptedAt: now(),
    }));
    if (!result.allowed) {
      return context.json({ error: { code: 'rate_limited' } }, 429, {
        'retry-after': String(Math.max(1, Math.ceil((Date.parse(result.resetsAt) - Date.parse(now())) / 1000))),
      });
    }
    return null;
  }

  for (const path of [
    '/api/v1/workspaces/:workspaceId/directory',
    '/api/v1/workspaces/:workspaceId/shares',
    '/api/v1/workspaces/:workspaceId/shares/*',
    '/api/v1/workspaces/:workspaceId/share-requests',
    '/api/v1/workspaces/:workspaceId/received',
  ]) {
    app.use(path, async (context, next) => {
      const workspaceId = context.req.param('workspaceId');
      if (!workspaceId) return jsonResponseError(context, 'invalid_request', 400);
      if (!(await storage.getMembership(workspaceId, context.get('principal')))?.active) {
        return jsonResponseError(context, 'forbidden', 403);
      }
      const limited = (await rateLimit(context, workspaceId, 'federation', 120));
      if (limited) return limited;
      await next();
    });
  }

  app.post('/api/v1/workspaces', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.name !== 'string' || !body.name.trim()
      || (body.description !== undefined && typeof body.description !== 'string')
      || (body.content !== undefined && !isJsonValue(body.content))) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const actor = context.get('principal');
    const platformAdministrator = isPlatformAdministrator(actor);
    if (workspaceCreation === 'platform-admin' && !platformAdministrator) return jsonResponseError(context, 'forbidden', 403);
    const owner = body.owner === undefined ? actor : identity(body.owner);
    if (!owner || (body.owner !== undefined && (!platformAdministrator || !(await storage.getUser(owner))))) {
      return jsonResponseError(context, 'forbidden', 403);
    }
    const workspace = (await storage.createWorkspace({
      id: randomUUID(),
      name: body.name.trim(),
      description: typeof body.description === 'string' ? body.description : '',
      owner: { issuer: owner.issuer, subject: owner.subject },
      actor,
      content: isJsonValue(body.content) ? body.content : {},
      createdAt: now(),
    }));
    return context.json({
      id: workspace.id,
      name: workspace.name,
      description: workspace.description,
      version: workspace.version,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    }, 201);
  });

  app.get('/api/v1/workspaces/:workspaceId', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    const membership = (await storage.getMembership(workspaceId, actor));
    if (!membership?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = (await rateLimit(context, workspaceId, 'workspace.read', 120));
    if (limited) return limited;
    const workspace = (await storage.getWorkspace(workspaceId));
    if (!workspace) return jsonResponseError(context, 'not_found', 404);
    return context.json({
      id: workspace.id,
      name: workspace.name,
      description: workspace.description,
      version: workspace.version,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    });
  });

  app.get('/api/v1/workspaces/:workspaceId/directory', async (context) =>
    context.json((await storage.listDirectory(context.req.param('workspaceId'), context.get('principal')))));

  app.put('/api/v1/workspaces/:workspaceId/directory', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.listed !== 'boolean') {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    (await storage.setDirectoryListed(context.req.param('workspaceId'), context.get('principal'), body.listed));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.targetWorkspaceId !== 'string' || !body.targetWorkspaceId
      || typeof body.documentId !== 'string' || !body.documentId || typeof body.allowFork !== 'boolean') {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const id = randomUUID();
    (await storage.offerShare({
      id, sourceWorkspaceId: context.req.param('workspaceId'),
      targetWorkspaceId: body.targetWorkspaceId, documentId: body.documentId,
      actor: context.get('principal'), allowFork: body.allowFork,
    }));
    return context.json({ id }, 201);
  });

  app.get('/api/v1/workspaces/:workspaceId/shares', async (context) =>
    context.json((await storage.listShares(context.req.param('workspaceId'), context.get('principal')))));

  app.post('/api/v1/workspaces/:workspaceId/share-requests', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.sourceWorkspaceId !== 'string' || !body.sourceWorkspaceId
      || typeof body.documentId !== 'string' || !body.documentId) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const id = randomUUID();
    (await storage.requestShare({
      id, sourceWorkspaceId: body.sourceWorkspaceId, targetWorkspaceId: context.req.param('workspaceId'),
      documentId: body.documentId, actor: context.get('principal'),
    }));
    return context.json({ id }, 201);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/approve', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.allowFork !== 'boolean') return jsonResponseError(context, 'invalid_request', 400);
    (await storage.approveShare(context.req.param('workspaceId'), context.req.param('shareId'),
      context.get('principal'), body.allowFork));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/accept', async (context) => {
    (await storage.acceptShare(context.req.param('workspaceId'), context.req.param('shareId'), context.get('principal')));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/revoke', async (context) => {
    (await storage.revokeShare(context.req.param('workspaceId'), context.req.param('shareId'), context.get('principal')));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/deny', async (context) => {
    (await storage.denyShare(context.req.param('workspaceId'), context.req.param('shareId'), context.get('principal')));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/fork', async (context) =>
    context.json((await storage.forkReceivedDocument(context.req.param('workspaceId'),
      context.req.param('shareId'), context.get('principal'), randomUUID())), 201));

  app.get('/api/v1/workspaces/:workspaceId/received', async (context) =>
    context.json((await storage.listReceivedDocuments(context.req.param('workspaceId'), context.get('principal')))));

  app.get('/api/v1/workspaces/:workspaceId/documents', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!(await storage.getMembership(workspaceId, actor))?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = (await rateLimit(context, workspaceId, 'document.list', 60));
    if (limited) return limited;
    return context.json((await storage.listWorkspaceDocuments(workspaceId, actor)));
  });

  app.post('/api/v1/workspaces/:workspaceId/collections', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!(await storage.getMembership(workspaceId, actor))?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = (await rateLimit(context, workspaceId, 'collection.import', 10));
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || !Array.isArray(body.documents) || body.documents.length < 1
      || body.documents.length > 100 || !body.documents.every(isJsonValue)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    return context.json((await storage.importDocuments(workspaceId, actor, body.documents)), 201);
  });

  app.put('/api/v1/workspaces/:workspaceId/documents/:documentId/grants', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!(await storage.getMembership(workspaceId, actor))?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = (await rateLimit(context, workspaceId, 'document.grant', 30));
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    const grantee = identity(body);
    if (!isRecord(body) || !grantee || !(body.permission === 'read' || body.permission === 'edit')
      || typeof body.granted !== 'boolean') return jsonResponseError(context, 'invalid_request', 400);
    (await storage.grantDocumentAccess({
      workspaceId, documentId: context.req.param('documentId'), actor,
      grantee, permission: body.permission, granted: body.granted,
    }));
    return context.body(null, 204);
  });

  app.on(['GET', 'POST'], '/api/v1/workspaces/:workspaceId/documents/:documentId/editing-holds', async context => {
    const workspaceId = context.req.param('workspaceId');
    const documentId = context.req.param('documentId');
    const actor = context.get('principal');
    if (!(await storage.getMembership(workspaceId, actor))?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = await rateLimit(context, workspaceId, 'document.editing-hold', 120);
    if (limited) return limited;
    if (context.req.method === 'GET') {
      const id = context.req.query('id');
      if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(id)) {
        return jsonResponseError(context, 'invalid_request', 400);
      }
      return context.json(await storage.listEditingHolds(workspaceId, actor, documentId, id));
    }
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.id !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(body.id)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    await storage.createEditingHold(workspaceId, documentId, actor, body.id, now());
    return context.body(null, 204);
  });
  app.delete('/api/v1/workspaces/:workspaceId/documents/:documentId/editing-holds/:holdId', async context => {
    const workspaceId = context.req.param('workspaceId');
    if (!(await storage.getMembership(workspaceId, context.get('principal')))?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = await rateLimit(context, workspaceId, 'document.editing-hold', 120);
    if (limited) return limited;
    await storage.releaseEditingHold(workspaceId, context.req.param('holdId'),
      context.get('principal'), false, context.req.param('documentId'));
    return context.body(null, 204);
  });

  app.on(['GET', 'POST'], '/api/v1/workspaces/:workspaceId/documents/:documentId/presence', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const documentId = context.req.param('documentId');
    const actor = context.get('principal');
    if (!(await storage.getReadableDocument(workspaceId, documentId, actor, 'draft'))) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = (await rateLimit(context, workspaceId, 'document.presence', 120));
    if (limited) return limited;
    if (context.req.method === 'POST') {
      (await storage.updatePresence(workspaceId, documentId, actor, now()));
      return context.body(null, 204);
    }
    return context.json((await storage.listPresence(workspaceId, documentId, actor, now())));
  });

  app.on(['GET', 'POST'], '/api/v1/workspaces/:workspaceId/documents/:documentId/comments', async context => {
    const workspaceId = context.req.param('workspaceId');
    const documentId = context.req.param('documentId');
    const actor = context.get('principal');
    const revision = Number(context.req.query('revision'));
    const offset = Number(context.req.query('offset') ?? 0);
    if (!isRevision(revision) || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    if (!(await storage.getMembership(workspaceId, actor))?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = await rateLimit(context, workspaceId, 'document.comment', 60);
    if (limited) return limited;
    if (context.req.method === 'GET') {
      const comments = await storage.listDocumentComments(workspaceId, documentId, revision, actor, offset);
      return comments === null ? jsonResponseError(context, 'not_found', 404) : context.json(comments);
    }
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.text !== 'string' || !body.text.trim() || body.text.length > 4000
      || !(body.itemReference === undefined || body.itemReference === null
        || typeof body.itemReference === 'string' && body.itemReference.length > 0 && body.itemReference.length <= 512)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const comment = await storage.addDocumentComment({
      workspaceId, documentId, revision, actor, text: body.text, itemReference: body.itemReference ?? null, createdAt: now(),
    });
    return comment === null ? jsonResponseError(context, 'not_found', 404) : context.json(comment, 201);
  });

  app.get('/api/v1/workspaces/:workspaceId/documents/:documentId', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    const membership = (await storage.getMembership(workspaceId, actor));
    if (!membership?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = (await rateLimit(context, workspaceId, 'document.read', 120));
    if (limited) return limited;
    const visibility = context.req.query('visibility') === 'draft' ? 'draft' : 'published';
    const document = (await storage.getReadableDocument(
      workspaceId,
      context.req.param('documentId'),
      actor,
      visibility,
    ));
    if (!document) return jsonResponseError(context, 'not_found', 404);
    return context.json(document);
  });

  app.get('/api/v1/workspaces/:workspaceId/sync', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!(await storage.getMembership(workspaceId, actor))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = (await rateLimit(context, workspaceId, 'sync.read', 60));
    if (limited) return limited;
    const cursor = context.req.query('cursor');
    if (!cursor) return context.json((await changeFeed.snapshot(workspaceId, actor)));
    const rawLimit = context.req.query('limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    return context.json((await changeFeed.readPage(workspaceId, actor, cursor, limit)));
  });

  app.put('/api/v1/workspaces/:workspaceId/documents/:documentId', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!(await storage.getMembership(workspaceId, context.get('principal')))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = (await rateLimit(context, workspaceId, 'document.save', 60));
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mutationId !== 'string' || !body.mutationId
      || !(body.expectedRevision === null || isRevision(body.expectedRevision))
      || !isJsonValue(body.content)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const document = (await storage.saveDocument({
      workspaceId,
      documentId: context.req.param('documentId'),
      actor: context.get('principal'),
      mutationId: body.mutationId,
      expectedRevision: body.expectedRevision,
      content: body.content,
      updatedAt: now(),
    }));
    return context.json(document, body.expectedRevision === null ? 201 : 200);
  });

  app.delete('/api/v1/workspaces/:workspaceId/documents/:documentId', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!(await storage.getMembership(workspaceId, context.get('principal')))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = (await rateLimit(context, workspaceId, 'document.delete', 30));
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mutationId !== 'string' || !body.mutationId
      || !isRevision(body.expectedRevision)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    (await storage.deleteDocument({
      workspaceId,
      documentId: context.req.param('documentId'),
      actor: context.get('principal'),
      mutationId: body.mutationId,
      expectedRevision: body.expectedRevision,
      deletedAt: now(),
    }));
    return context.body(null, 204);
  });

  app.put('/api/v1/workspaces/:workspaceId/documents/:documentId/publication', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!(await storage.getMembership(workspaceId, context.get('principal')))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = (await rateLimit(context, workspaceId, 'document.publish', 30));
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body)
      || !(body.revision === null || isRevision(body.revision))) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    (await storage.publishDocument({
      workspaceId,
      documentId: context.req.param('documentId'),
      actor: context.get('principal'),
      revision: body.revision,
      updatedAt: now(),
    }));
    return context.json({ status: body.revision === null ? 'withdrawn' : 'published' });
  });

  app.put('/api/v1/workspaces/:workspaceId/members/:subject', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!(await storage.getMembership(workspaceId, context.get('principal')))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = (await rateLimit(context, workspaceId, 'membership.update', 30));
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    const target = isRecord(body) ? identity({ issuer: body.issuer, subject: context.req.param('subject') }) : null;
    const role = isRecord(body) ? body.role : undefined;
    if (!target || !(role === null || role === 'admin' || role === 'editor' || role === 'member')) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const result = (await storage.setMembership({
      workspaceId,
      actor: context.get('principal'),
      member: target,
      role,
    }));
    return context.json(result);
  });

  app.post('/api/v1/workspaces/:workspaceId/invitations', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!(await storage.getMembership(workspaceId, context.get('principal')))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = (await rateLimit(context, workspaceId, 'invitation.create', 5));
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.email !== 'string'
      || !(body.role === 'admin' || body.role === 'editor' || body.role === 'member')) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const token = randomBytes(32).toString('base64url');
    const invitation = (await storage.createInvitation({
      id: randomUUID(),
      workspaceId,
      actor: context.get('principal'),
      email: body.email,
      role: body.role,
      token,
      createdAt: now(),
    }));
    return context.json({ ...invitation, token }, 201);
  });

  app.post('/api/v1/invitations/:invitationId/accept', async (context) => {
    const invitationId = context.req.param('invitationId');
    const invitation = (await storage.getInvitation(invitationId));
    if (!invitation) return jsonResponseError(context, 'invitation_rejected', 400);
    const limited = (await rateLimit(context, invitation.workspaceId, 'invitation.accept', 10));
    if (limited) return limited;
    const verifiedEmail = context.get('principal').verifiedEmail;
    if (!verifiedEmail) return jsonResponseError(context, 'invitation_rejected', 400);
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.token !== 'string') {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const membership = (await storage.acceptInvitation({
      invitationId,
      actor: context.get('principal'),
      verifiedEmail,
      token: body.token,
      acceptedAt: now(),
    }));
    return context.json(membership);
  });

  app.onError((error, context) => {
    if (error instanceof PrivacyPolicyError) return jsonResponseError(context, error.code, 409);
    if (error instanceof ExpiredChangeCursorError) return jsonResponseError(context, 'cursor_expired', 410);
    if (error instanceof InvalidChangeCursorError) return jsonResponseError(context, 'invalid_cursor', 400);
    if (error instanceof AuthorizationError) return jsonResponseError(context, 'forbidden', 403);
    if (error instanceof InvitationRejectedError) return jsonResponseError(context, 'invitation_rejected', 400);
    if (error instanceof MutationReplayError || error instanceof RevisionConflictError) {
      return jsonResponseError(context, 'conflict', 409);
    }
    return jsonResponseError(context, 'internal_error', 500);
  });
  app.notFound((context) => jsonResponseError(context, 'not_found', 404));
  return app;
}
