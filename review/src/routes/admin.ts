import { Hono } from 'hono';
import { ulid, token } from '../lib/ids';
import { albumNamed } from '../lib/albums';
import { hashPassword, timingSafeEqual } from '../lib/crypto';
import { issueOwnerCookie, clearAdminCookie, overLimit, visitor } from '../lib/auth';
import { owner } from '../lib/owner';
import { INTERNAL_OWNER, INTERNAL_WORKSPACE } from '../types';
import { FINALS_LINK } from '../lib/views';
import type { Env, Vars } from '../types';

const admin = new Hono<{ Bindings: Env; Variables: Vars }>();

/** The internal deployment's password sign-in. The public product signs in by email instead. */
admin.post('/login', async (c) => {
  if (c.env.MODE === 'public') return c.json({ error: 'not found' }, 404);
  if (await overLimit(c.env.LOGIN_LIMIT, `login:${visitor(c)}`)) {
    return c.json({ error: 'too many attempts' }, 429);
  }
  const { password } = await c.req.json<{ password?: string }>().catch(() => ({ password: undefined }));
  if (!password || !timingSafeEqual(password, c.env.ADMIN_PASSWORD)) {
    return c.json({ error: 'invalid password' }, 401);
  }
  await issueOwnerCookie(c, INTERNAL_OWNER, INTERNAL_WORKSPACE);
  return c.json({ ok: true });
});

admin.post('/logout', (c) => {
  clearAdminCookie(c);
  return c.json({ ok: true });
});

admin.get('/me', async (c) => {
  const { uid, wid } = owner(c);
  const row = await c.env.DB.prepare(
    `SELECT w.name AS workspace, u.name AS name FROM workspaces w, users u WHERE w.id = ? AND u.id = ?`,
  )
    .bind(wid, uid)
    .first<{ workspace: string; name: string | null }>();
  return c.json({ admin: true, mode: c.env.MODE ?? 'internal', workspace: row?.workspace ?? null, name: row?.name ?? null });
});

/** Dashboard: projects with album/image/reviewer/select counts in one round trip. */
admin.get('/projects', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.slug, p.name, p.description, p.status, p.preview_edge, p.created_at, p.archived_at,
            p.password_hash IS NOT NULL AS has_password,
            (SELECT COUNT(*) FROM albums    a WHERE a.project_id = p.id) AS album_count,
            (SELECT COUNT(*) FROM images    i WHERE i.project_id = p.id) AS image_count,
            (SELECT COUNT(*) FROM reviewers r WHERE r.project_id = p.id) AS reviewer_count,
            (SELECT COUNT(DISTINCT s.image_id) FROM selections s WHERE s.project_id = p.id) AS selected_count,
            (SELECT COUNT(*) FROM finals f WHERE f.project_id = p.id) AS final_count,
            -- The chosen cover if it still exists, else the first frame of the shoot.
            COALESCE(
              (SELECT ci.thumb_key FROM images ci WHERE ci.id = p.cover_image_id AND ci.project_id = p.id),
              (SELECT fi.thumb_key FROM images fi JOIN albums fa ON fa.id = fi.album_id
                WHERE fi.project_id = p.id ORDER BY fa.seq, fi.seq LIMIT 1)
            ) AS cover_thumb
       FROM projects p
      WHERE p.workspace_id = ?
      ORDER BY p.created_at DESC`,
  )
    .bind(owner(c).wid)
    .all();
  return c.json({ projects: results });
});

admin.post('/projects', async (c) => {
  const body = await c.req
    .json<{ name?: string; description?: string; password?: string; previewEdge?: number }>()
    .catch(() => ({}) as Record<string, never>);

  const name = body.name?.trim();
  if (!name) return c.json({ error: 'name is required' }, 400);
  if (name.length > 120) return c.json({ error: 'name too long' }, 400);

  const id = ulid();
  const slug = token(10);
  const previewEdge = Number.isInteger(body.previewEdge) ? body.previewEdge! : 2400;

  let hash: string | null = null;
  let salt: string | null = null;
  if (body.password?.trim()) {
    const derived = await hashPassword(body.password.trim());
    hash = derived.hash;
    salt = derived.salt;
  }

  await c.env.DB.prepare(
    `INSERT INTO projects (id, slug, name, description, password_hash, password_salt, preview_edge, status, created_at, workspace_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
  )
    .bind(id, slug, name, body.description?.trim() || null, hash, salt, previewEdge, Date.now(), owner(c).wid)
    .run();

  return c.json({ id, slug, name, url: `/p/${slug}` }, 201);
});

/** Albums for a project, with per-album counts for the dashboard and album index. */
admin.get('/projects/:id/albums', async (c) => {
  const projectId = c.req.param('id');
  const { results } = await c.env.DB.prepare(
    `SELECT a.id, a.name, a.slug, a.seq, a.created_at,
            a.password_hash IS NOT NULL AS has_password,
            (SELECT COUNT(*) FROM images i WHERE i.album_id = a.id) AS image_count
       FROM albums a
      WHERE a.project_id = ?
      ORDER BY a.seq`,
  )
    .bind(projectId)
    .all();
  return c.json({ albums: results });
});

/** Called by the uploader before sending files: resolves a folder name to an album, idempotently. */
admin.post('/projects/:id/albums', async (c) => {
  const projectId = c.req.param('id');
  const { name } = await c.req.json<{ name?: string }>().catch(() => ({ name: undefined }));
  const albumName = (typeof name === 'string' && name.trim() ? name.trim() : 'Untitled').slice(0, 255);
  const project = await c.env.DB.prepare(`SELECT id FROM projects WHERE id = ?`).bind(projectId).first();
  if (!project) return c.json({ error: 'project not found' }, 404);
  const { album, created } = await albumNamed(c.env, projectId, albumName);
  return c.json({ album, created }, created ? 201 : 200);
});

/**
 * Delete a project and everything under it, including its R2 objects.
 * Rows are removed explicitly rather than relying on cascade, so this behaves the
 * same whether or not foreign keys are enforced.
 */
admin.delete('/projects/:id', async (c) => {
  const projectId = c.req.param('id');
  const project = await c.env.DB.prepare(`SELECT id, name FROM projects WHERE id = ?`)
    .bind(projectId)
    .first<{ id: string; name: string }>();
  if (!project) return c.json({ error: 'project not found' }, 404);

  // Drop the blobs first. A failure here leaves rows intact, so a retry still
  // knows which objects to clean up; the reverse would orphan them forever.
  const { results: keys } = await c.env.DB.prepare(
    `SELECT thumb_key, preview_key FROM images WHERE project_id = ?`,
  )
    .bind(projectId)
    .all<{ thumb_key: string; preview_key: string }>();

  const allKeys = keys.flatMap((k) => [k.thumb_key, k.preview_key]);
  for (let i = 0; i < allKeys.length; i += 900) {
    await c.env.BUCKET.delete(allKeys.slice(i, i + 900));
  }

  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM selections WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM finals     WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM notes      WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM images     WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM view_links WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM reviewers  WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM albums     WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM projects   WHERE id = ?`).bind(projectId),
  ]);

  return c.json({ deleted: project.name, images: keys.length, blobs: allKeys.length });
});

/**
 * Remove a reviewer and every selection they made. Their browser still holds a
 * signed session, so the reviewer routes re-check that the person exists and
 * send them back to the join screen; rejoining starts them from nothing.
 * The owner's own identity can't be removed this way.
 */
admin.delete('/reviewers/:id', async (c) => {
  const r = await c.env.DB.prepare(`SELECT id, display_name, user_id FROM reviewers WHERE id = ?`)
    .bind(c.req.param('id'))
    .first<{ id: string; display_name: string; user_id: string | null }>();
  if (!r) return c.json({ error: 'reviewer not found' }, 404);
  if (r.user_id) return c.json({ error: "can't remove the owner" }, 400);

  const removed = await c.env.DB.prepare(`SELECT COUNT(*) n FROM selections WHERE reviewer_id = ?`)
    .bind(r.id)
    .first<{ n: number }>();
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM selections WHERE reviewer_id = ?`).bind(r.id),
    // Finals are shared: what they added stays in the list.
    c.env.DB.prepare(`UPDATE finals SET added_by = NULL WHERE added_by = ?`).bind(r.id),
    // Their notes go, and so do replies others wrote under them.
    c.env.DB.prepare(`DELETE FROM notes WHERE parent_id IN (SELECT id FROM notes WHERE reviewer_id = ?)`).bind(r.id),
    c.env.DB.prepare(`DELETE FROM notes WHERE reviewer_id = ?`).bind(r.id),
    c.env.DB.prepare(`DELETE FROM view_links WHERE reviewer_id = ?`).bind(r.id),
    c.env.DB.prepare(`DELETE FROM reviewers WHERE id = ?`).bind(r.id),
  ]);
  return c.json({ removed: r.display_name, selections: removed?.n ?? 0 });
});

/**
 * Start a project's review over: every selection is cleared (the owner's too)
 * and every reviewer except the owner is removed. Photos, albums, client links,
 * passwords, cover and settings are untouched. Removed reviewers' sessions stop
 * working at once (reviewer routes re-check that the person exists).
 *
 * Irreversible, so the request must spell it out: { confirm: "RESET" }.
 */
admin.post('/projects/:pid/reset', async (c) => {
  const projectId = c.req.param('pid');
  const { confirm } = await c.req.json<{ confirm?: string }>().catch(() => ({ confirm: undefined }));
  if (confirm !== 'RESET') return c.json({ error: 'confirmation required' }, 400);

  const project = await c.env.DB.prepare(`SELECT id FROM projects WHERE id = ?`).bind(projectId).first();
  if (!project) return c.json({ error: 'project not found' }, 404);

  const [sel, rev] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) n FROM selections WHERE project_id = ?`).bind(projectId).first<{ n: number }>(),
    c.env.DB.prepare(`SELECT COUNT(*) n FROM reviewers WHERE project_id = ? AND user_id IS NULL`)
      .bind(projectId)
      .first<{ n: number }>(),
  ]);
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM selections WHERE project_id = ?`).bind(projectId),
    c.env.DB.prepare(`DELETE FROM finals WHERE project_id = ?`).bind(projectId),
    // Notes from the reviewers being removed go with them; the owner's stay.
    c.env.DB.prepare(
      `DELETE FROM notes WHERE project_id = ?1 AND (reviewer_id IN (SELECT id FROM reviewers WHERE project_id = ?1 AND user_id IS NULL)
         OR parent_id IN (SELECT id FROM notes WHERE reviewer_id IN (SELECT id FROM reviewers WHERE project_id = ?1 AND user_id IS NULL)))`,
    ).bind(projectId),
    c.env.DB.prepare(
      `DELETE FROM view_links WHERE reviewer_id IN (SELECT id FROM reviewers WHERE project_id = ? AND user_id IS NULL)`,
    ).bind(projectId),
    c.env.DB.prepare(`DELETE FROM reviewers WHERE project_id = ? AND user_id IS NULL`).bind(projectId),
  ]);
  return c.json({ selectionsCleared: sel?.n ?? 0, reviewersRemoved: rev?.n ?? 0 });
});

/**
 * The view-only link for one person's selects (reviewerId) or everyone's
 * (reviewerId null): the existing one, or a new one. rotate: true replaces it,
 * so the old address stops working.
 */
admin.post('/projects/:pid/view-link', async (c) => {
  const pid = c.req.param('pid');
  const body = await c.req.json<{ reviewerId?: string | null; rotate?: boolean }>().catch(() => ({}) as { reviewerId?: string | null; rotate?: boolean });
  const rid = body.reviewerId ?? null;
  if (rid !== null && rid !== FINALS_LINK) {
    if (typeof rid !== 'string') return c.json({ error: 'reviewerId: string or null' }, 400);
    const r = await c.env.DB.prepare(`SELECT 1 FROM reviewers WHERE id = ? AND project_id = ?`).bind(rid, pid).first();
    if (!r) return c.json({ error: 'reviewer not found' }, 404);
  }
  const existing = await c.env.DB.prepare(
    `SELECT id, token FROM view_links WHERE project_id = ?1 AND reviewer_id IS ?2`,
  )
    .bind(pid, rid)
    .first<{ id: string; token: string }>();
  if (existing && body.rotate !== true) return c.json({ token: existing.token });
  const fresh = token(24);
  await c.env.DB.batch([
    ...(existing ? [c.env.DB.prepare(`DELETE FROM view_links WHERE id = ?`).bind(existing.id)] : []),
    c.env.DB.prepare(`INSERT INTO view_links (id, project_id, token, reviewer_id, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(ulid(), pid, fresh, rid, Date.now()),
  ]);
  return c.json({ token: fresh });
});

/**
 * Who can get in by the project link. password: a string sets it, null removes
 * it. rotate: true gives the project a new address, so the old one is dead.
 * Setting a password or replacing the link also signs out everyone already in,
 * and an album without a password of its own is guarded by the project's, so
 * its people have to give the new one too.
 */
admin.post('/projects/:pid/share', async (c) => {
  const pid = c.req.param('pid');
  const body = await c.req.json<{ password?: string | null; rotate?: boolean }>().catch(() => ({}) as { password?: string | null; rotate?: boolean });
  const password = typeof body.password === 'string' ? body.password.trim() : body.password;
  const rotate = body.rotate === true;
  if (password === '' || (password !== null && password !== undefined && password.length > 200)) return c.json({ error: 'password: 1 to 200 characters, or null' }, 400);
  if (password === undefined && !rotate) return c.json({ error: 'nothing to change' }, 400);
  const project = await c.env.DB.prepare(`SELECT slug, password_hash, password_salt FROM projects WHERE id = ?`)
    .bind(pid)
    .first<{ slug: string; password_hash: string | null; password_salt: string | null }>();
  if (!project) return c.json({ error: 'project not found' }, 404);

  const slug = rotate ? token(10) : project.slug;
  const pw = password === undefined ? { hash: project.password_hash, salt: project.password_salt }
    : password === null ? { hash: null, salt: null } : await hashPassword(password);
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE projects SET slug = ?, password_hash = ?, password_salt = ?, access_from = CASE WHEN ? THEN ? ELSE access_from END WHERE id = ?`)
      .bind(slug, pw.hash, pw.salt, rotate || password ? 1 : 0, now, pid),
    ...(password ? [c.env.DB.prepare(`UPDATE albums SET access_from = ? WHERE project_id = ? AND password_hash IS NULL`).bind(now, pid)] : []),
  ]);
  return c.json({ slug, hasPassword: !!pw.hash });
});

/** Per-project settings the owner can change after creating it. */
admin.post('/projects/:pid/settings', async (c) => {
  type Body = { allowDownloads?: boolean; kind?: string; brief?: string | null; archived?: boolean };
  const body = await c.req.json<Body>().catch(() => ({}) as Body);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (body.allowDownloads !== undefined) {
    if (typeof body.allowDownloads !== 'boolean') return c.json({ error: 'allowDownloads: boolean' }, 400);
    sets.push('allow_downloads = ?'); values.push(body.allowDownloads ? 1 : 0);
  }
  if (body.kind !== undefined) {
    if (body.kind !== 'shoot' && body.kind !== 'casting') return c.json({ error: "kind: 'shoot' or 'casting'" }, 400);
    sets.push('kind = ?'); values.push(body.kind);
  }
  if (body.brief !== undefined) {
    if (body.brief !== null && typeof body.brief !== 'string') return c.json({ error: 'brief: string or null' }, 400);
    const brief = body.brief?.trim().slice(0, 4000) || null;
    sets.push('description = ?'); values.push(brief);
  }
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') return c.json({ error: 'archived: boolean' }, 400);
    // Off the project list, into Archive. Links keep working.
    sets.push('archived_at = ?'); values.push(body.archived ? Date.now() : null);
  }
  if (!sets.length) return c.json({ error: 'nothing to change' }, 400);
  const res = await c.env.DB.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`)
    .bind(...values, c.req.param('pid'))
    .run();
  if (!res.meta.changes) return c.json({ error: 'project not found' }, 404);
  return c.json({ ok: true });
});

/** Choose the project's cover image, or pass null to go back to the first frame. */
admin.post('/projects/:pid/cover', async (c) => {
  const projectId = c.req.param('pid');
  const { imageId } = await c.req
    .json<{ imageId?: string | null }>()
    .catch(() => ({ imageId: undefined }));
  if (imageId !== null && typeof imageId !== 'string') return c.json({ error: 'imageId required' }, 400);
  if (imageId) {
    const img = await c.env.DB.prepare(`SELECT id FROM images WHERE id = ? AND project_id = ?`)
      .bind(imageId, projectId)
      .first();
    if (!img) return c.json({ error: 'image not in project' }, 404);
  }
  const res = await c.env.DB.prepare(`UPDATE projects SET cover_image_id = ? WHERE id = ?`)
    .bind(imageId, projectId)
    .run();
  if (!res.meta.changes) return c.json({ error: 'project not found' }, 404);
  return c.json({ coverImageId: imageId });
});

/** Hide a reviewer's name and picks from other reviewers, or show them again. */
admin.post('/reviewers/:id/hidden', async (c) => {
  const { hidden } = await c.req.json<{ hidden?: boolean }>().catch(() => ({ hidden: undefined }));
  if (typeof hidden !== 'boolean') return c.json({ error: 'hidden: boolean required' }, 400);
  const res = await c.env.DB.prepare(`UPDATE reviewers SET hidden = ? WHERE id = ?`)
    .bind(hidden ? 1 : 0, c.req.param('id'))
    .run();
  if (!res.meta.changes) return c.json({ error: 'reviewer not found' }, 404);
  return c.json({ hidden });
});

/**
 * Casting details for one photo: who it is, where their portfolio lives, and a
 * status line (option, hold, availability). Empty strings clear a field.
 */
admin.post('/images/:id/details', async (c) => {
  type Body = { name?: string; link?: string; info?: string; group?: string | null };
  const body = await c.req.json<Body>().catch(() => ({}) as Body);
  const clean = (v: unknown, max: number) =>
    v === undefined ? undefined : typeof v === 'string' ? v.trim().slice(0, max) || null : false;
  const name = clean(body.name, 120);
  const link = clean(body.link, 1000);
  const info = clean(body.info, 300);
  if (name === false || link === false || info === false) return c.json({ error: 'strings only' }, 400);
  // Only web links: this is rendered as an href for every reviewer.
  if (link && !/^https?:\/\//i.test(link)) return c.json({ error: 'link must start with http:// or https://' }, 400);
  const res = await c.env.DB.prepare(
    `UPDATE images SET
       talent_name = CASE WHEN ?1 THEN ?2 ELSE talent_name END,
       link        = CASE WHEN ?3 THEN ?4 ELSE link END,
       info        = CASE WHEN ?5 THEN ?6 ELSE info END
     WHERE id = ?7`,
  )
    .bind(name !== undefined ? 1 : 0, name ?? null, link !== undefined ? 1 : 0, link ?? null,
      info !== undefined ? 1 : 0, info ?? null, c.req.param('id'))
    .run();
  if (!res.meta.changes) return c.json({ error: 'image not found' }, 404);

  // Men / Women / Kids belongs to the person, so it goes on every photo of them
  // in the project (same name, any board), or just this photo if it has no name.
  if (body.group !== undefined) {
    const group = body.group === null || body.group === '' ? null : body.group;
    if (group !== null && group !== 'men' && group !== 'women' && group !== 'kids') {
      return c.json({ error: "group: 'men', 'women', 'kids' or null" }, 400);
    }
    await c.env.DB.prepare(
      `UPDATE images SET talent_group = ?1
        WHERE id = ?2
           OR (project_id = (SELECT project_id FROM images WHERE id = ?2)
               AND talent_name IS NOT NULL
               AND lower(trim(talent_name)) = (SELECT lower(trim(talent_name)) FROM images WHERE id = ?2))`,
    ).bind(group, c.req.param('id')).run();
  }
  return c.json({ ok: true });
});

/** Remove one frame: its derivatives, its selections, its row. */
admin.delete('/images/:id', async (c) => {
  const img = await c.env.DB.prepare(`SELECT id, thumb_key, preview_key FROM images WHERE id = ?`)
    .bind(c.req.param('id'))
    .first<{ id: string; thumb_key: string; preview_key: string }>();
  if (!img) return c.json({ error: 'image not found' }, 404);

  await c.env.BUCKET.delete([img.thumb_key, img.preview_key]);
  await c.env.DB.batch([
    c.env.DB.prepare(`DELETE FROM selections WHERE image_id = ?`).bind(img.id),
    c.env.DB.prepare(`DELETE FROM finals WHERE image_id = ?`).bind(img.id),
    c.env.DB.prepare(`DELETE FROM notes WHERE image_id = ?`).bind(img.id),
    c.env.DB.prepare(`DELETE FROM images WHERE id = ?`).bind(img.id),
    c.env.DB.prepare(`UPDATE projects SET cover_image_id = NULL WHERE cover_image_id = ?`).bind(img.id),
  ]);
  return c.json({ deleted: img.id });
});

/** Remove an album and everything in it — the way to redo a botched upload. */
admin.delete('/albums/:id', async (c) => {
  const albumId = c.req.param('id');
  const album = await c.env.DB.prepare(`SELECT id, name FROM albums WHERE id = ?`)
    .bind(albumId)
    .first<{ id: string; name: string }>();
  if (!album) return c.json({ error: 'album not found' }, 404);

  const { results: keys } = await c.env.DB.prepare(
    `SELECT thumb_key, preview_key FROM images WHERE album_id = ?`,
  )
    .bind(albumId)
    .all<{ thumb_key: string; preview_key: string }>();
  const allKeys = keys.flatMap((k) => [k.thumb_key, k.preview_key]);
  for (let i = 0; i < allKeys.length; i += 900) {
    await c.env.BUCKET.delete(allKeys.slice(i, i + 900));
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      `DELETE FROM selections WHERE image_id IN (SELECT id FROM images WHERE album_id = ?)`,
    ).bind(albumId),
    c.env.DB.prepare(`DELETE FROM finals WHERE image_id IN (SELECT id FROM images WHERE album_id = ?)`).bind(albumId),
    c.env.DB.prepare(
      `UPDATE projects SET cover_image_id = NULL
        WHERE cover_image_id IN (SELECT id FROM images WHERE album_id = ?)`,
    ).bind(albumId),
    c.env.DB.prepare(`DELETE FROM notes WHERE image_id IN (SELECT id FROM images WHERE album_id = ?)`).bind(albumId),
    c.env.DB.prepare(`DELETE FROM images WHERE album_id = ?`).bind(albumId),
    c.env.DB.prepare(`DELETE FROM albums WHERE id = ?`).bind(albumId),
  ]);
  return c.json({ deleted: album.name, images: keys.length });
});

/**
 * Create or update an album's client link. The token is minted on first share
 * and then kept, so a link already sent keeps working when the password changes.
 * password: string sets it, null removes it, omitted leaves it alone.
 * rotate: true replaces the token — for a link that went somewhere it shouldn't.
 * Every reviewer route resolves the token, so the old link stops working for
 * everyone at once, including people who already joined through it.
 */
admin.post('/albums/:id/share', async (c) => {
  const albumId = c.req.param('id');
  const body = await c.req
    .json<{ password?: string | null; rotate?: boolean }>()
    .catch(() => ({}) as { password?: string | null; rotate?: boolean });

  const album = await c.env.DB.prepare(
    `SELECT id, share_token, password_hash, password_salt FROM albums WHERE id = ?`,
  )
    .bind(albumId)
    .first<{ id: string; share_token: string | null; password_hash: string | null; password_salt: string | null }>();
  if (!album) return c.json({ error: 'album not found' }, 404);

  const shareToken = body.rotate === true || !album.share_token ? token(16) : album.share_token;
  let hash = album.password_hash;
  let salt = album.password_salt;
  // Setting a password or replacing the link signs out everyone already in.
  const cut = body.rotate === true || (typeof body.password === 'string' && !!body.password.trim());
  if (body.password === null) {
    hash = null;
    salt = null;
  } else if (typeof body.password === 'string' && body.password.trim()) {
    const derived = await hashPassword(body.password.trim());
    hash = derived.hash;
    salt = derived.salt;
  }

  await c.env.DB.prepare(
    `UPDATE albums SET share_token = ?, password_hash = ?, password_salt = ?, access_from = CASE WHEN ? THEN ? ELSE access_from END WHERE id = ?`,
  )
    .bind(shareToken, hash, salt, cut ? 1 : 0, Date.now(), albumId)
    .run();
  return c.json({ shareToken, hasPassword: !!hash });
});

/**
 * Which of these filenames are already in the project, and where. Lets the
 * uploader warn before re-uploading a folder rather than after.
 */
admin.post('/projects/:pid/existing', async (c) => {
  const { names } = await c.req
    .json<{ names?: string[] }>()
    .catch(() => ({ names: undefined }));
  if (!Array.isArray(names) || names.length > 20000) return c.json({ error: 'names[] required' }, 400);

  const { results } = await c.env.DB.prepare(
    `SELECT i.original_filename, a.name AS album
       FROM images i JOIN albums a ON a.id = i.album_id
      WHERE i.project_id = ?`,
  )
    .bind(c.req.param('pid'))
    .all<{ original_filename: string; album: string }>();

  const wanted = new Set(names);
  const existing: Record<string, string> = {};
  for (const r of results) if (wanted.has(r.original_filename)) existing[r.original_filename] = r.album;
  return c.json({ existing });
});

export default admin;
