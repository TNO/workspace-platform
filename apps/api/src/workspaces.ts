import { randomBytes, randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AccessTokenVerifier } from '@workspace-platform/identity';
import type { JsonValue } from '@workspace-platform/contracts';
import {
  AuthorizationError,
  InvitationRejectedError,
  MutationReplayError,
  RevisionConflictError,
  type IdentityKey,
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
}: WorkspaceApiOptions) {
  const app = new Hono<AuthenticatedEnvironment>();
  const authenticate = requireAccessToken(verifier);
  const changeFeed = createChangeFeed(storage, cursorSecret);

  app.get('/api/v1/health', (context) => context.json({ status: 'ok' }));
  app.use('/api/v1/workspaces', authenticate);
  app.use('/api/v1/workspaces/*', authenticate);
  app.use('/api/v1/invitations/*', authenticate);
  app.use('/api/v1/me', authenticate);
  app.use('/api/v1/workspaces/:workspaceId/collections', bodyLimit({
    maxSize: 2_000_000,
    onError: (context) => context.json({ error: { code: 'payload_too_large' } }, 413),
  }));

  app.get('/api/v1/me', (context) => {
    const actor = context.get('principal');
    return context.json({ issuer: actor.issuer, subject: actor.subject, workspaces: storage.listWorkspaces(actor) });
  });

  function rateLimit(
    context: Context<AuthenticatedEnvironment>,
    workspaceId: string,
    action: string,
    limit: number,
  ) {
    const result = storage.consumeRateLimit({
      workspaceId,
      actor: context.get('principal'),
      action,
      limit,
      windowMs: 60_000,
      attemptedAt: now(),
    });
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
      if (!storage.getMembership(workspaceId, context.get('principal'))?.active) {
        return jsonResponseError(context, 'forbidden', 403);
      }
      const limited = rateLimit(context, workspaceId, 'federation', 120);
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
    const workspace = storage.createWorkspace({
      id: randomUUID(),
      name: body.name.trim(),
      description: typeof body.description === 'string' ? body.description : '',
      owner: { issuer: actor.issuer, subject: actor.subject },
      content: isJsonValue(body.content) ? body.content : {},
      createdAt: now(),
    });
    return context.json({
      id: workspace.id,
      name: workspace.name,
      description: workspace.description,
      version: workspace.version,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    }, 201);
  });

  app.get('/api/v1/workspaces/:workspaceId', (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    const membership = storage.getMembership(workspaceId, actor);
    if (!membership?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = rateLimit(context, workspaceId, 'workspace.read', 120);
    if (limited) return limited;
    const workspace = storage.getWorkspace(workspaceId);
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

  app.get('/api/v1/workspaces/:workspaceId/directory', (context) =>
    context.json(storage.listDirectory(context.req.param('workspaceId'), context.get('principal'))));

  app.put('/api/v1/workspaces/:workspaceId/directory', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.listed !== 'boolean') {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    storage.setDirectoryListed(context.req.param('workspaceId'), context.get('principal'), body.listed);
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.targetWorkspaceId !== 'string' || !body.targetWorkspaceId
      || typeof body.documentId !== 'string' || !body.documentId || typeof body.allowFork !== 'boolean') {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const id = randomUUID();
    storage.offerShare({
      id, sourceWorkspaceId: context.req.param('workspaceId'),
      targetWorkspaceId: body.targetWorkspaceId, documentId: body.documentId,
      actor: context.get('principal'), allowFork: body.allowFork,
    });
    return context.json({ id }, 201);
  });

  app.get('/api/v1/workspaces/:workspaceId/shares', (context) =>
    context.json(storage.listShares(context.req.param('workspaceId'), context.get('principal'))));

  app.post('/api/v1/workspaces/:workspaceId/share-requests', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.sourceWorkspaceId !== 'string' || !body.sourceWorkspaceId
      || typeof body.documentId !== 'string' || !body.documentId) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const id = randomUUID();
    storage.requestShare({
      id, sourceWorkspaceId: body.sourceWorkspaceId, targetWorkspaceId: context.req.param('workspaceId'),
      documentId: body.documentId, actor: context.get('principal'),
    });
    return context.json({ id }, 201);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/approve', async (context) => {
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.allowFork !== 'boolean') return jsonResponseError(context, 'invalid_request', 400);
    storage.approveShare(context.req.param('workspaceId'), context.req.param('shareId'),
      context.get('principal'), body.allowFork);
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/accept', (context) => {
    storage.acceptShare(context.req.param('workspaceId'), context.req.param('shareId'), context.get('principal'));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/revoke', (context) => {
    storage.revokeShare(context.req.param('workspaceId'), context.req.param('shareId'), context.get('principal'));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/deny', (context) => {
    storage.denyShare(context.req.param('workspaceId'), context.req.param('shareId'), context.get('principal'));
    return context.body(null, 204);
  });

  app.post('/api/v1/workspaces/:workspaceId/shares/:shareId/fork', (context) =>
    context.json(storage.forkReceivedDocument(context.req.param('workspaceId'),
      context.req.param('shareId'), context.get('principal'), randomUUID()), 201));

  app.get('/api/v1/workspaces/:workspaceId/received', (context) =>
    context.json(storage.listReceivedDocuments(context.req.param('workspaceId'), context.get('principal'))));

  app.get('/api/v1/workspaces/:workspaceId/documents', (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!storage.getMembership(workspaceId, actor)?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = rateLimit(context, workspaceId, 'document.list', 60);
    if (limited) return limited;
    return context.json(storage.listWorkspaceDocuments(workspaceId, actor));
  });

  app.post('/api/v1/workspaces/:workspaceId/collections', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!storage.getMembership(workspaceId, actor)?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = rateLimit(context, workspaceId, 'collection.import', 10);
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || !Array.isArray(body.documents) || body.documents.length < 1
      || body.documents.length > 100 || !body.documents.every(isJsonValue)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    return context.json(storage.importDocuments(workspaceId, actor, body.documents), 201);
  });

  app.put('/api/v1/workspaces/:workspaceId/documents/:documentId/grants', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!storage.getMembership(workspaceId, actor)?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = rateLimit(context, workspaceId, 'document.grant', 30);
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    const grantee = identity(body);
    if (!isRecord(body) || !grantee || !(body.permission === 'read' || body.permission === 'edit')
      || typeof body.granted !== 'boolean') return jsonResponseError(context, 'invalid_request', 400);
    storage.grantDocumentAccess({
      workspaceId, documentId: context.req.param('documentId'), actor,
      grantee, permission: body.permission, granted: body.granted,
    });
    return context.body(null, 204);
  });

  app.on(['GET', 'POST'], '/api/v1/workspaces/:workspaceId/documents/:documentId/presence', (context) => {
    const workspaceId = context.req.param('workspaceId');
    const documentId = context.req.param('documentId');
    const actor = context.get('principal');
    if (!storage.getReadableDocument(workspaceId, documentId, actor, 'draft')) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = rateLimit(context, workspaceId, 'document.presence', 120);
    if (limited) return limited;
    if (context.req.method === 'POST') {
      storage.updatePresence(workspaceId, documentId, actor, now());
      return context.body(null, 204);
    }
    return context.json(storage.listPresence(workspaceId, documentId, actor, now()));
  });

  app.get('/api/v1/workspaces/:workspaceId/documents/:documentId', (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    const membership = storage.getMembership(workspaceId, actor);
    if (!membership?.active) return jsonResponseError(context, 'not_found', 404);
    const limited = rateLimit(context, workspaceId, 'document.read', 120);
    if (limited) return limited;
    const visibility = context.req.query('visibility') === 'draft' ? 'draft' : 'published';
    const document = storage.getReadableDocument(
      workspaceId,
      context.req.param('documentId'),
      actor,
      visibility,
    );
    if (!document) return jsonResponseError(context, 'not_found', 404);
    return context.json(document);
  });

  app.get('/api/v1/workspaces/:workspaceId/sync', (context) => {
    const workspaceId = context.req.param('workspaceId');
    const actor = context.get('principal');
    if (!storage.getMembership(workspaceId, actor)?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = rateLimit(context, workspaceId, 'sync.read', 60);
    if (limited) return limited;
    const cursor = context.req.query('cursor');
    if (!cursor) return context.json(changeFeed.snapshot(workspaceId, actor));
    const rawLimit = context.req.query('limit');
    const limit = rawLimit === undefined ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    return context.json(changeFeed.readPage(workspaceId, actor, cursor, limit));
  });

  app.put('/api/v1/workspaces/:workspaceId/documents/:documentId', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!storage.getMembership(workspaceId, context.get('principal'))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = rateLimit(context, workspaceId, 'document.save', 60);
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mutationId !== 'string' || !body.mutationId
      || !(body.expectedRevision === null || isRevision(body.expectedRevision))
      || !isJsonValue(body.content)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const document = storage.saveDocument({
      workspaceId,
      documentId: context.req.param('documentId'),
      actor: context.get('principal'),
      mutationId: body.mutationId,
      expectedRevision: body.expectedRevision,
      content: body.content,
      updatedAt: now(),
    });
    return context.json(document, body.expectedRevision === null ? 201 : 200);
  });

  app.delete('/api/v1/workspaces/:workspaceId/documents/:documentId', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!storage.getMembership(workspaceId, context.get('principal'))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = rateLimit(context, workspaceId, 'document.delete', 30);
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.mutationId !== 'string' || !body.mutationId
      || !isRevision(body.expectedRevision)) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    storage.deleteDocument({
      workspaceId,
      documentId: context.req.param('documentId'),
      actor: context.get('principal'),
      mutationId: body.mutationId,
      expectedRevision: body.expectedRevision,
      deletedAt: now(),
    });
    return context.body(null, 204);
  });

  app.put('/api/v1/workspaces/:workspaceId/documents/:documentId/publication', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!storage.getMembership(workspaceId, context.get('principal'))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = rateLimit(context, workspaceId, 'document.publish', 30);
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body)
      || !(body.revision === null || isRevision(body.revision))) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    storage.publishDocument({
      workspaceId,
      documentId: context.req.param('documentId'),
      actor: context.get('principal'),
      revision: body.revision,
      updatedAt: now(),
    });
    return context.json({ status: body.revision === null ? 'withdrawn' : 'published' });
  });

  app.put('/api/v1/workspaces/:workspaceId/members/:subject', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!storage.getMembership(workspaceId, context.get('principal'))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = rateLimit(context, workspaceId, 'membership.update', 30);
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    const target = isRecord(body) ? identity({ issuer: body.issuer, subject: context.req.param('subject') }) : null;
    const role = isRecord(body) ? body.role : undefined;
    if (!target || !(role === null || role === 'admin' || role === 'editor' || role === 'member')) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const result = storage.setMembership({
      workspaceId,
      actor: context.get('principal'),
      member: target,
      role,
    });
    return context.json(result);
  });

  app.post('/api/v1/workspaces/:workspaceId/invitations', async (context) => {
    const workspaceId = context.req.param('workspaceId');
    if (!storage.getMembership(workspaceId, context.get('principal'))?.active) {
      return jsonResponseError(context, 'not_found', 404);
    }
    const limited = rateLimit(context, workspaceId, 'invitation.create', 5);
    if (limited) return limited;
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.email !== 'string'
      || !(body.role === 'admin' || body.role === 'editor' || body.role === 'member')) {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const token = randomBytes(32).toString('base64url');
    const invitation = storage.createInvitation({
      id: randomUUID(),
      workspaceId,
      actor: context.get('principal'),
      email: body.email,
      role: body.role,
      token,
      createdAt: now(),
    });
    return context.json({ ...invitation, token }, 201);
  });

  app.post('/api/v1/invitations/:invitationId/accept', async (context) => {
    const invitationId = context.req.param('invitationId');
    const invitation = storage.getInvitation(invitationId);
    if (!invitation) return jsonResponseError(context, 'invitation_rejected', 400);
    const limited = rateLimit(context, invitation.workspaceId, 'invitation.accept', 10);
    if (limited) return limited;
    const verifiedEmail = context.get('principal').verifiedEmail;
    if (!verifiedEmail) return jsonResponseError(context, 'invitation_rejected', 400);
    const body: unknown = await context.req.json().catch(() => null);
    if (!isRecord(body) || typeof body.token !== 'string') {
      return jsonResponseError(context, 'invalid_request', 400);
    }
    const membership = storage.acceptInvitation({
      invitationId,
      actor: context.get('principal'),
      verifiedEmail,
      token: body.token,
      acceptedAt: now(),
    });
    return context.json(membership);
  });

  app.onError((error, context) => {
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
