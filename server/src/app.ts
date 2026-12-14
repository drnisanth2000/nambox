import { Hono } from 'hono';
import { health } from './health.js';

// The NamBox server's web layer. Later tickets add the §11.7 API (A4) and the
// sections (mail, AI, rules, records) behind it; A1 only proves the shape.
export function createApp(): Hono {
  const app = new Hono();
  app.get('/health', (c) => c.json(health()));
  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  return app;
}
