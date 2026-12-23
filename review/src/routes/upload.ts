import { Hono } from 'hono';
import { ulid, storageKey, baseName } from '../lib/ids';
import { owner } from '../lib/owner';
import type { Env, Vars } from '../types';

const upload = new Hono<{ Bindings: Env; Variables: Vars }>();

const MAX_BLOB_BYTES = 12 * 1024 * 1024; // a 2400px WebP is ~300KB; 12MB is a generous ceiling
const ALLOWED_TYPES = new Set(['image/webp', 'image/jpeg']);

/**
 * Store one derivative. The server mints the key, so a client can never choose a
 * path — that rules out traversal and collisions by construction.
 */
upload.put('/blob', async (c) => {
  const contentType = c.req.header('content-type') ?? '';
  if (!ALLOWED_TYPES.has(contentType)) {
    return c.json({ error: `unsupported content-type: ${contentType}` }, 415);
  }
  const body = await c.req.arrayBuffer();
  if (body.byteLength === 0) return c.json({ error: 'empty body' }, 400);
  if (body.byteLength > MAX_BLOB_BYTES) return c.json({ error: 'blob too large' }, 413);

  const key = storageKey();
  await c.env.BUCKET.put(key, body, { httpMetadata: { contentType } });
  // Whose upload this is: a commit may only use its own workspace's keys, and
  // storage is counted per workspace.
  await c.env.DB.prepare(`INSERT INTO blobs (key, workspace_id, bytes, created_at) VALUES (?, ?, ?, ?)`)
    .bind(key, owner(c).wid, body.byteLength, Date.now())
    .run();
  return c.json({ key, bytes: body.byteLength }, 201);
});

interface ImageInput {
  albumId: string;
  filename: string;
  thumbKey: string;
  previewKey: string;
  width: number;
  height: number;
  captureTime?: number | null;
  checksum?: string | null;
}

/**
 * Commit a batch of already-uploaded derivatives. Idempotent per (album, filename),
 * so an interrupted upload can replay the entire batch without creating duplicates.
 */
upload.post('/projects/:pid/images', async (c) => {
  const projectId = c.req.param('pid');
  const body = await c.req.json<{ images?: ImageInput[] }>().catch(() => ({}) as { images?: ImageInput[] });
  const images = body.images;
  if (!Array.isArray(images) || images.length === 0) {
    return c.json({ error: 'images[] required' }, 400);
  }
  if (images.length > 500) return c.json({ error: 'batch too large (max 500)' }, 400);
  const KEY = /^[A-Za-z0-9]{32}$/;
  const dim = (n: unknown) => Number.isInteger(n) && (n as number) > 0 && (n as number) <= 100000;
  const bad = images.findIndex((i) =>
    !i || typeof i !== 'object' || typeof i.albumId !== 'string' ||
    typeof i.filename !== 'string' || !i.filename.trim() || i.filename.length > 255 ||
    typeof i.thumbKey !== 'string' || !KEY.test(i.thumbKey) ||
    typeof i.previewKey !== 'string' || !KEY.test(i.previewKey) ||
    !dim(i.width) || !dim(i.height) ||
    (i.captureTime != null && !Number.isFinite(i.captureTime)));
  if (bad >= 0) return c.json({ error: `image ${bad + 1} is incomplete or malformed` }, 400);

  const project = await c.env.DB.prepare(`SELECT id FROM projects WHERE id = ?`).bind(projectId).first();
  if (!project) return c.json({ error: 'project not found' }, 404);

  // Every album must belong to this project — prevents writing across project boundaries.
  const albumIds = [...new Set(images.map((i) => i.albumId))];
  const placeholders = albumIds.map(() => '?').join(',');
  const { results: validAlbums } = await c.env.DB.prepare(
    `SELECT id FROM albums WHERE project_id = ? AND id IN (${placeholders})`,
  )
    .bind(projectId, ...albumIds)
    .all<{ id: string }>();
  const valid = new Set(validAlbums.map((a) => a.id));
  const invalid = albumIds.filter((id) => !valid.has(id));
  if (invalid.length) return c.json({ error: `album not in project: ${invalid.join(', ')}` }, 400);

  // Every key must be one this workspace uploaded — or, for a replayed batch,
  // already a frame of this project. A key from anyone else's upload is refused,
  // even if it leaked. Checked in chunks: D1 binds at most 100 values a query.
  const keys = [...new Set(images.flatMap((i) => [i.thumbKey, i.previewKey]))];
  const known = new Set<string>();
  for (let i = 0; i < keys.length; i += 90) {
    const chunk = keys.slice(i, i + 90);
    const marks = chunk.map(() => '?').join(',');
    const [own, here] = await c.env.DB.batch<{ key: string }>([
      c.env.DB.prepare(`SELECT key FROM blobs WHERE workspace_id = ? AND key IN (${marks})`).bind(owner(c).wid, ...chunk),
      c.env.DB.prepare(
        `SELECT thumb_key AS key FROM images WHERE project_id = ?1 AND thumb_key IN (${chunk.map((_, j) => `?${j + 2}`).join(',')})
         UNION SELECT preview_key FROM images WHERE project_id = ?1 AND preview_key IN (${chunk.map((_, j) => `?${j + 2}`).join(',')})`,
      ).bind(projectId, ...chunk),
    ]);
    for (const r of [...own!.results, ...here!.results]) known.add(r.key);
  }
  const foreign = images.findIndex((i) => !known.has(i.thumbKey) || !known.has(i.previewKey));
  if (foreign >= 0) return c.json({ error: `image ${foreign + 1}: unknown upload` }, 400);

  const now = Date.now();
  const stmt = c.env.DB.prepare(
    `INSERT OR IGNORE INTO images
       (id, project_id, album_id, original_filename, base_name, seq,
        thumb_key, preview_key, width, height, capture_time, checksum, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const batch = images.map((img) =>
    stmt.bind(
      ulid(),
      projectId,
      img.albumId,
      img.filename,
      baseName(img.filename),
      img.thumbKey,
      img.previewKey,
      img.width,
      img.height,
      img.captureTime ?? null,
      typeof img.checksum === 'string' && /^[0-9a-f]{64}$/.test(img.checksum) ? img.checksum : null,
      now,
    ),
  );
  const written = await c.env.DB.batch(batch);
  const inserted = written.reduce((n, r) => n + (r.meta.changes ?? 0), 0);
  const left = images.filter((_, i) => !written[i]!.meta.changes);
  const { same, conflicts } = await sortLeftOut(c.env, left);

  // Re-derive display order for each touched album: capture time first, filename as
  // the tiebreak. Filename order is reliable for shoot exports, which are sequential.
  for (const albumId of albumIds) {
    await c.env.DB.prepare(
      // Joined, not looked up per row: that took seconds on an album of thousands.
      `UPDATE images SET seq = t.rn
         FROM (
           SELECT id, ROW_NUMBER() OVER (
             ORDER BY COALESCE(capture_time, 0), original_filename
           ) - 1 AS rn
           FROM images WHERE album_id = ?1
         ) t
        WHERE t.id = images.id AND images.seq <> t.rn`,
    )
      .bind(albumId)
      .run();
  }

  return c.json({ received: images.length, inserted, skipped: images.length - inserted, same, conflicts }, 201);
});

/**
 * Photos not added because their album already has that filename, told apart so
 * nobody thinks a photo went up when it didn't. `same`: the very same file, there
 * already. `conflicts`: another photo has the name (or one too old to compare).
 * Neither: this same batch, sent twice after a lost answer.
 */
async function sortLeftOut(env: Env, left: ImageInput[]) {
  type Ref = { albumId: string; filename: string };
  const same: Ref[] = [];
  const conflicts: Ref[] = [];
  if (left.length) {
    const { results } = await env.DB.prepare(
      `SELECT i.album_id, i.original_filename, i.thumb_key, i.checksum
         FROM json_each(?1) j
         JOIN images i ON i.album_id = json_extract(j.value, '$.a') AND i.original_filename = json_extract(j.value, '$.f')`,
    )
      .bind(JSON.stringify(left.map((i) => ({ a: i.albumId, f: i.filename }))))
      .all<{ album_id: string; original_filename: string; thumb_key: string; checksum: string | null }>();
    const there = new Map(results.map((r) => [`${r.album_id}/${r.original_filename}`, r]));
    for (const i of left) {
      const r = there.get(`${i.albumId}/${i.filename}`);
      if (r?.thumb_key === i.thumbKey) continue;
      (r?.checksum && r.checksum === i.checksum ? same : conflicts).push({ albumId: i.albumId, filename: i.filename });
    }
  }
  return { same, conflicts };
}

/**
 * Image manifest for an album — the single fetch the gallery makes on open.
 *
 * Rows are positional rather than objects: repeating seven key names per row costs
 * more than the data at 5,000 images. `base_name` is omitted because only export
 * needs it. This keeps a 5,000-image album near 150KB gzipped instead of ~400KB.
 */
upload.get('/albums/:aid/manifest', async (c) => {
  const albumId = c.req.param('aid');
  const album = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.project_id FROM albums a WHERE a.id = ?`,
  )
    .bind(albumId)
    .first<{ id: string; name: string; project_id: string }>();
  if (!album) return c.json({ error: 'album not found' }, 404);

  const { results } = await c.env.DB.prepare(
    `SELECT id, original_filename, thumb_key, preview_key, width, height
       FROM images WHERE album_id = ? ORDER BY seq`,
  )
    .bind(albumId)
    .all<{
      id: string;
      original_filename: string;
      thumb_key: string;
      preview_key: string;
      width: number;
      height: number;
    }>();

  return c.json({
    album: { id: album.id, name: album.name },
    fields: ['id', 'filename', 'thumb', 'preview', 'w', 'h'],
    rows: results.map((r) => [
      r.id,
      r.original_filename,
      r.thumb_key,
      r.preview_key,
      r.width,
      r.height,
    ]),
  });
});

export default upload;
