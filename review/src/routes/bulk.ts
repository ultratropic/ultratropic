import { Hono } from 'hono';
import type { Env } from '../types';
import { timingSafeEqual } from '../lib/crypto';

/**
 * Bulk import from the studio's own machine (e.g. a whole shoot over slow hotel
 * wifi): one PUT per derivative over a kept-alive connection, instead of a CLI
 * process per file. Internal deployment only, and only with the BULK_TOKEN
 * secret as a bearer token. Rows are written separately (SQL), like the
 * casting imports; this only stores the bytes under the caller's 32-char key.
 */
const bulk = new Hono<{ Bindings: Env }>();
const MAX_BYTES = 15 * 1024 * 1024;
const TYPES = new Set(['image/webp', 'image/jpeg', 'video/mp4']);

bulk.use('*', async (c, next) => {
  const token = c.env.BULK_TOKEN;
  const got = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (c.env.MODE !== 'internal' || !token || token.length < 32 || !got || !timingSafeEqual(got, token)) {
    return c.json({ error: 'not found' }, 404);
  }
  await next();
});

bulk.put('/blob/:key', async (c) => {
  const key = c.req.param('key');
  if (!/^[A-Za-z0-9]{32}$/.test(key)) return c.json({ error: 'bad key' }, 400);
  const type = (c.req.header('content-type') ?? '').split(';')[0]!.trim();
  if (!TYPES.has(type)) return c.json({ error: 'bad type' }, 415);
  const body = await c.req.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX_BYTES) return c.json({ error: 'bad size' }, 413);
  await c.env.BUCKET.put(key, body, { httpMetadata: { contentType: type } });
  return c.json({ key, bytes: body.byteLength }, 201);
});

/** Which of these keys are already stored (so a resumed import skips them). */
bulk.post('/have', async (c) => {
  const keys = ((await c.req.json<{ keys?: unknown }>().catch(() => ({}))) as { keys?: unknown }).keys;
  if (!Array.isArray(keys) || keys.length > 1000) return c.json({ error: 'keys: up to 1000' }, 400);
  const ok = keys.filter((k): k is string => typeof k === 'string' && /^[A-Za-z0-9]{32}$/.test(k));
  const have: string[] = [];
  await Promise.all(ok.map(async (k) => { if (await c.env.BUCKET.head(k)) have.push(k); }));
  return c.json({ have });
});

export default bulk;
