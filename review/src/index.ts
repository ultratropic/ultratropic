import { Hono } from 'hono';
import adminRoutes from './routes/admin';
import uploadRoutes from './routes/upload';
import selectionRoutes from './routes/selections';
import { reviewerRoutes, byProjectSlug, byAlbumToken, byCuratedToken } from './routes/reviewer';
import { curatedLinksById, curatedAllows } from './lib/curated';
import viewRoutes from './routes/view';
import { findViewLink, viewAllows } from './lib/views';
import exportRoutes from './routes/export';
import authRoutes from './routes/auth';
import { landing, pricing, terms, privacy, refunds } from './site/pages';
import { readOwner, readReviewerFor, canSeeAlbum, hasAnyReviewerCookie, withoutRevoked } from './lib/auth';
import { ownerGate } from './lib/owner';
import type { Env, Vars } from './types';
import bulkRoutes from './routes/bulk';

const app = new Hono<{ Bindings: Env; Variables: Vars }>();

/**
 * Content Security Policy: the page may only run scripts, open workers and
 * make requests to this site itself — so even if something slipped past the
 * escaping (a note, a name, a link), no outside script could load or run.
 * Inline styles stay allowed: React sets them, and they can't run code.
 * The same policy is declared for static files in client/public/_headers.
 */
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/**
 * On every response: nobody may frame the app (a click-hijacking defence for
 * the owner's delete/reset buttons); the secret-bearing /p/ and /a/ URLs are
 * never sent as a referrer to another site; browsers must not guess content
 * types; and this host is HTTPS-only.
 */
app.use('*', async (c, next) => {
  await next();
  // Responses from the asset store or cache can have immutable headers.
  c.res = new Response(c.res.body, c.res);
  c.res.headers.set('X-Frame-Options', 'DENY');
  c.res.headers.set('Content-Security-Policy', CSP);
  c.res.headers.set('Referrer-Policy', 'same-origin');
  c.res.headers.set('X-Content-Type-Options', 'nosniff');
  c.res.headers.set('Strict-Transport-Security', 'max-age=31536000');
});

app.get('/api/health', async (c) => {
  // Touch both bindings so a misconfigured deploy fails loudly here, not mid-upload.
  // Public, so it says only whether each works: no counts, no error text.
  const db = await c.env.DB.prepare('SELECT 1').first().then(() => 'ok', () => 'error');
  const bucket = await c.env.BUCKET.head('__healthcheck__').then(() => 'ok', () => 'error');
  return c.json({ ok: db === 'ok' && bucket === 'ok', db, bucket });
});

/**
 * Cross-site request refusal. Cookies are SameSite=Lax, but "site" means the
 * whole of ultra-tropic.com: a page on any other subdomain counts as same-site
 * and would carry them. So anything that changes data must come from this exact
 * origin — the browser says where a request came from, and a page can't lie
 * about it. Requests with neither header (curl, scripts) carry no browser
 * cookies to abuse.
 */
app.use('/api/*', async (c, next) => {
  if (c.req.method === 'GET' || c.req.method === 'HEAD') return next();
  const fetchSite = c.req.header('sec-fetch-site');
  const origin = c.req.header('origin');
  if ((fetchSite && fetchSite !== 'same-origin') || (origin && origin !== new URL(c.req.url).origin)) {
    return c.json({ error: 'cross-site request refused' }, 403);
  }
  await next();
});

/**
 * Derivative serving. The bucket stays private; this is the only way out.
 * Keys are 32 random chars, so a leaked URL is still not a guessable one.
 * Immutable caching means a reviewer pays the request cost once, not per scroll.
 */
app.get('/i/:key', async (c) => {
  const key = c.req.param('key');
  if (!/^[A-Za-z0-9]{32}$/.test(key)) return c.text('not found', 404);

  // A signed-in owner sees every frame in their own workspace. Anyone else must
  // hold a session for the project this frame belongs to, covering its album —
  // so neither a reviewer of another shoot nor a client of another album, nor
  // another customer, can fetch it, even holding the key.
  // A view-only page (/v/<token>) carries its token on each image address
  // instead: it opens exactly the photos that page shows, and no others.
  const viewToken = c.req.query('v');
  const ownerSession = await readOwner(c);
  if (!ownerSession && !hasAnyReviewerCookie(c) && !viewToken) return c.text('unauthorized', 401);
  type Frame = { id: string; project_id: string; album_id: string; talent_name: string | null; original_filename: string; workspace_id: string | null; project_from: number | null; album_from: number | null };
  const FRAME = `SELECT i.id, i.project_id, i.album_id, i.talent_name, i.original_filename, p.workspace_id,
                        p.access_from AS project_from, a.access_from AS album_from
                   FROM images i JOIN projects p ON p.id = i.project_id JOIN albums a ON a.id = i.album_id`;
  let frames: Frame[] = [];
  let video: { content: string } | null = null;
  const frame = await c.env.DB.prepare(`${FRAME} WHERE i.thumb_key = ?1 OR i.preview_key = ?1 LIMIT 1`)
    .bind(key)
    .first<Frame>();
  if (frame) frames = [frame];
  else {
    // A casting video (or its poster): reachable by whoever may see a photo of that person.
    const v = await c.env.DB.prepare(`SELECT project_id, talent_name, key FROM videos WHERE key = ?1 OR poster_key = ?1 LIMIT 1`)
      .bind(key)
      .first<{ project_id: string; talent_name: string; key: string }>()
      .catch(() => null);
    if (!v) return c.text('not found', 404);
    video = { content: v.key === key ? 'video' : 'poster' };
    frames = (await c.env.DB.prepare(`${FRAME} WHERE i.project_id = ? AND lower(trim(i.talent_name)) = lower(trim(?))`)
      .bind(v.project_id, v.talent_name)
      .all<Frame>()).results;
    if (!frames.length) return c.text('not found', 404);
  }
  let ok = false;
  for (const f of frames) if (await mayFetch(f)) { ok = true; break; }
  if (!ok) return c.text('not found', 404);

  async function mayFetch(frame: Frame): Promise<boolean> {
    if (viewToken) {
      const link = await findViewLink(c.env, viewToken);
      return !!link && viewAllows(c.env, link, frame);
    }
    const ownsIt = !!ownerSession && frame.workspace_id === ownerSession.wid &&
      !!(await c.env.DB.prepare(`SELECT 1 FROM members WHERE workspace_id = ? AND user_id = ?`)
        .bind(ownerSession.wid, ownerSession.uid)
        .first());
    if (ownsIt) return true;
    const signed = await readReviewerFor(c, frame.project_id);
    if (!signed) return false;
    const session = withoutRevoked(signed, { project: frame.project_from, albums: new Map([[frame.album_id, frame.album_from]]) });
    // An album this device was let into, or a person on a curated link it opened.
    if (!canSeeAlbum(session, frame.album_id)) {
      let allowed = false;
      for (const l of await curatedLinksById(c.env, frame.project_id, session.links ?? [])) {
        if (await curatedAllows(c.env, l, frame.talent_name, frame.original_filename)) { allowed = true; break; }
      }
      if (!allowed) return false;
    }
    // A removed reviewer's cookie is still validly signed: check they still exist,
    // or they could keep loading photos whose addresses they'd already seen.
    // A guest (rid '') has no row to check: the link itself is their access.
    return session.rid === '' || !!(await c.env.DB.prepare(`SELECT 1 FROM reviewers WHERE id = ? AND project_id = ?`)
      .bind(session.rid, frame.project_id)
      .first());
  }

  // Videos stream straight from R2 in ranges (players seek, and Safari insists on it).
  if (video) {
    const range = c.req.header('range');
    const object = await c.env.BUCKET.get(key, range ? { range: c.req.raw.headers } : undefined);
    if (!object) return c.text('not found', 404);
    const h = new Headers({
      'content-type': object.httpMetadata?.contentType ?? (video.content === 'video' ? 'video/mp4' : 'image/jpeg'),
      etag: object.httpEtag,
      'accept-ranges': 'bytes',
      'cache-control': 'private, max-age=31536000, immutable',
    });
    const r = (object as R2ObjectBody).range as { offset?: number; length?: number; suffix?: number } | undefined;
    if (range && r) {
      const offset = r.suffix !== undefined ? object.size - r.suffix : r.offset ?? 0;
      const length = r.suffix !== undefined ? r.suffix : r.length ?? object.size - offset;
      h.set('content-range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
      h.set('content-length', String(length));
      return new Response((object as R2ObjectBody).body, { status: 206, headers: h });
    }
    h.set('content-length', String(object.size));
    return new Response((object as R2ObjectBody).body, { headers: h });
  }

  // Two cache policies for one image. The browser gets `private`: a shared
  // proxy must never keep a copy. Cloudflare's edge cache, though, won't store a
  // `private` response at all — so it gets its own `public` copy. That's safe
  // because the edge cache is only reachable through this Worker, and the access
  // check above has already run by the time it's consulted.
  const cache = (caches as unknown as { default: Cache }).default;
  const cacheKey = new Request(new URL(c.req.url).toString(), { method: 'GET' });
  const browserHeaders = (from: Headers) => {
    const h = new Headers(from);
    h.set('cache-control', 'private, max-age=31536000, immutable');
    return h;
  };

  const hit = await cache.match(cacheKey);
  if (hit) {
    const h = browserHeaders(hit.headers);
    h.set('x-review-cache', 'hit');
    return new Response(hit.body, { headers: h });
  }

  const object = await c.env.BUCKET.get(key);
  if (!object) return c.text('not found', 404);
  const bytes = await object.arrayBuffer();

  const base = new Headers({
    'content-type': object.httpMetadata?.contentType ?? 'application/octet-stream',
    etag: object.httpEtag,
  });
  const edge = new Headers(base);
  edge.set('cache-control', 'public, max-age=31536000, immutable');
  c.executionCtx.waitUntil(cache.put(cacheKey, new Response(bytes, { headers: edge })));

  const h = browserHeaders(base);
  h.set('x-review-cache', 'miss');
  return new Response(bytes, { headers: h });
});

/**
 * Every JSON request body this API takes is an object. Anything else that
 * parses (null, an array, a number) is refused here, once, rather than
 * tripping over a destructure in some handler and surfacing as a 500.
 */
app.use('/api/*', async (c, next) => {
  const type = c.req.header('content-type') ?? '';
  if (['POST', 'PUT', 'PATCH'].includes(c.req.method) && type.includes('application/json')) {
    const body = await c.req.json().catch(() => undefined); // unparseable: each handler already copes
    if (body !== undefined && (body === null || typeof body !== 'object' || Array.isArray(body))) {
      return c.json({ error: 'expected a JSON object' }, 400);
    }
  }
  await next();
});

/** Anything unexpected still answers in the API's own shape, and leaves a trace in the logs. */
app.onError((err, c) => {
  console.error('[review]', c.req.method, new URL(c.req.url).pathname, err);
  return c.json({ error: 'something went wrong' }, 500);
});

// Sign-in by email link (public product) and the pre-sign-in config.
app.route('/api', authRoutes);
// Every owner route, in every router below, sits behind this one check.
app.use('/api/admin/*', ownerGate);
app.route('/api/admin', adminRoutes);
app.route('/api/admin', uploadRoutes);
app.route('/api/admin', selectionRoutes);
app.route('/api/admin', exportRoutes);
app.route('/api/p', reviewerRoutes(byProjectSlug));
app.route('/api/a', reviewerRoutes(byAlbumToken));
app.route('/api/c', reviewerRoutes(byCuratedToken));
app.route('/api/v', viewRoutes);
app.route('/api/bulk', bulkRoutes);

app.all('/api/*', (c) => c.json({ error: 'not found' }, 404));

// The public product's own pages (run before the asset store, see wrangler
// run_worker_first). Signed out, / is the landing page; signed in, the app.
// The internal deployment has none of them: it's just the app.
const SITE: Record<string, (env: Env) => Response> = { '/pricing': pricing, '/terms': terms, '/privacy': privacy, '/refunds': refunds };
app.get('/', async (c) => {
  if (c.env.MODE !== 'public' || (await readOwner(c))) return c.env.ASSETS.fetch(c.req.raw);
  // The same address is the app once signed in: a kept copy of the landing page
  // would greet someone who just signed in, so the browser must always ask.
  const res = landing(c.env);
  res.headers.set('cache-control', 'no-cache');
  res.headers.set('vary', 'cookie');
  return res;
});
for (const [path, page] of Object.entries(SITE)) {
  app.get(path, (c) => (c.env.MODE === 'public' ? page(c.env) : c.env.ASSETS.fetch(c.req.raw)));
}

// Everything else is the SPA, served from Workers Assets.
app.get('*', (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
