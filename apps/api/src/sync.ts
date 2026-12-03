import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { AccessTokenPrincipal } from '@workspace-platform/identity';
import type { DocumentRecord, IdentityKey, WorkspaceStorage } from '@workspace-platform/storage-contract';
import { AuthorizationError } from '@workspace-platform/storage-contract';

interface CursorClaims {
  workspaceId: string;
  issuer: string;
  subject: string;
  after: number;
  through: number;
  expiresAt: number;
}

interface ChangeFeedOptions {
  now?: () => number;
  cursorLifetimeMs?: number;
}

export interface ChangeFeedPage {
  changes: Array<{ kind: 'published'; document: DocumentRecord }>;
  cursor: string | null;
  resetRequired: boolean;
  watermark: number;
}

export class InvalidChangeCursorError extends Error {
  constructor() {
    super('The change cursor is invalid.');
    this.name = 'InvalidChangeCursorError';
  }
}

export class ExpiredChangeCursorError extends Error {
  constructor() {
    super('The change cursor has expired.');
    this.name = 'ExpiredChangeCursorError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isCursorClaims(value: unknown): value is CursorClaims {
  return isRecord(value)
    && typeof value.workspaceId === 'string'
    && typeof value.issuer === 'string'
    && typeof value.subject === 'string'
    && typeof value.after === 'number'
    && Number.isInteger(value.after)
    && typeof value.through === 'number'
    && Number.isInteger(value.through)
    && typeof value.expiresAt === 'number';
}

export function createChangeFeed(
  storage: WorkspaceStorage,
  secret: string,
  options: ChangeFeedOptions = {},
) {
  if (new TextEncoder().encode(secret).byteLength < 32) {
    throw new Error('Change cursor secret must be at least 32 bytes.');
  }
  const now = options.now ?? Date.now;
  const lifetime = Math.min(Math.max(options.cursorLifetimeMs ?? 15 * 60 * 1000, 60_000), 24 * 60 * 60 * 1000);
  const key = createHash('sha256').update(secret, 'utf8').digest();

  function encode(claims: Omit<CursorClaims, 'expiresAt'>): string {
    const payload = new TextEncoder().encode(JSON.stringify({ ...claims, expiresAt: now() + lifetime }));
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(payload), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
  }

  function decode(cursor: string): CursorClaims {
    try {
      const bytes = Buffer.from(cursor, 'base64url');
      if (bytes.length < 29 || bytes.toString('base64url') !== cursor) throw new InvalidChangeCursorError();
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      const payload = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
      const decoded: unknown = JSON.parse(new TextDecoder().decode(payload));
      if (!isCursorClaims(decoded) || decoded.after < 0 || decoded.through < decoded.after) {
        throw new InvalidChangeCursorError();
      }
      if (decoded.expiresAt <= now()) throw new ExpiredChangeCursorError();
      return decoded;
    } catch (error) {
      if (error instanceof ExpiredChangeCursorError || error instanceof InvalidChangeCursorError) throw error;
      throw new InvalidChangeCursorError();
    }
  }

  function identity(principal: AccessTokenPrincipal): IdentityKey {
    return { issuer: principal.issuer, subject: principal.subject };
  }

  function encodeFor(workspaceId: string, principal: AccessTokenPrincipal, after: number, through: number) {
    return encode({ workspaceId, issuer: principal.issuer, subject: principal.subject, after, through });
  }

  return {
    async snapshot(workspaceId: string, principal: AccessTokenPrincipal) {
      const snapshot = (await storage.getPublishedSnapshot(workspaceId, identity(principal)));
      return {
        ...snapshot,
        cursor: encodeFor(workspaceId, principal, snapshot.watermark, snapshot.watermark),
      };
    },
    async readPage(workspaceId: string, principal: AccessTokenPrincipal, cursor: string, limit = 50): Promise<ChangeFeedPage> {
      const claims = decode(cursor);
      if (claims.workspaceId !== workspaceId || claims.issuer !== principal.issuer
        || claims.subject !== principal.subject) {
        throw new InvalidChangeCursorError();
      }
      if (!(await storage.getMembership(workspaceId, identity(principal)))?.active) throw new AuthorizationError();

      const currentWatermark = (await storage.changeWatermark(workspaceId));
      if (currentWatermark > claims.through
        && (await storage.hasVisibilityChangesAfter(workspaceId, claims.through, currentWatermark))) {
        return { changes: [], cursor: null, resetRequired: true, watermark: currentWatermark };
      }
      let through = claims.through;
      if (claims.after >= through) through = currentWatermark;
      const events = (await storage.listChanges(workspaceId, claims.after, through, limit));
      if (events.some(({ kind }) => kind === 'access' || kind === 'deleted')) {
        return { changes: [], cursor: null, resetRequired: true, watermark: currentWatermark };
      }

      const changes: ChangeFeedPage['changes'] = [];
      for (const event of events) {
        if (event.kind !== 'published' || event.documentId === null || event.revision === null) continue;
        const document = (await storage.getPublishedRevisionDocument(
          workspaceId,
          event.documentId,
          event.revision,
          identity(principal),
        ));
        if (document) changes.push({ kind: 'published', document });
      }

      const after = events.at(-1)?.changeId ?? claims.after;
      const nextWatermark = (await storage.changeWatermark(workspaceId));
      if (nextWatermark > through && (await storage.hasVisibilityChangesAfter(workspaceId, through, nextWatermark))) {
        return { changes: [], cursor: null, resetRequired: true, watermark: nextWatermark };
      }
      if (after >= through) through = nextWatermark;
      return {
        changes,
        cursor: encodeFor(workspaceId, principal, after, through),
        resetRequired: false,
        watermark: through,
      };
    },
  };
}
