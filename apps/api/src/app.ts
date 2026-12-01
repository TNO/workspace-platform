import { Hono } from 'hono';

export const app = new Hono()
  .get('/api/v1/health', (context) => context.json({ status: 'ok' }))
  .notFound((context) => context.json({ error: { code: 'not_found' } }, 404));
