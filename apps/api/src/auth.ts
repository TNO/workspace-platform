import { createMiddleware } from 'hono/factory';
import type { AccessTokenPrincipal, AccessTokenVerifier } from '@workspace-platform/identity';
import { InvalidAccessTokenError } from '@workspace-platform/identity';

export interface AuthenticatedVariables {
  principal: AccessTokenPrincipal;
}

export type AuthenticatedEnvironment = {
  Variables: AuthenticatedVariables;
};

export function requireAccessToken(verifier: AccessTokenVerifier) {
  return createMiddleware<AuthenticatedEnvironment>(async (context, next) => {
    context.header('cache-control', 'no-store');
    const match = /^Bearer ([^\s]+)$/iu.exec(context.req.header('authorization') ?? '');
    if (!match) return context.json({ error: { code: 'unauthorized' } }, 401);

    try {
      context.set('principal', await verifier.verify(match[1]));
    } catch (error) {
      if (error instanceof InvalidAccessTokenError) {
        return context.json({ error: { code: 'unauthorized' } }, 401);
      }
      throw error;
    }

    await next();
  });
}
