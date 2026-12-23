import { Hono, type Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { ulid, normalizeEmail } from '../lib/ids';
import { verifyPassword, unsign } from '../lib/crypto';
import { listNotes, addNote, noteImage, resolveNote, deleteNote } from '../lib/notes';
import {
  issueReviewerCookie,
  readReviewerFor,
  clearReviewerCookie,
  canSeeAlbum,
  overLimit,
  visitor,
  cookieName,
  dropCookie,
  withoutRevoked,
} from '../lib/auth';
import { buildGallery } from '../lib/gallery';
import { listFinals, liveState, parseFinalsBody, setFinals } from '../lib/finals';
import { curatedByToken, inCurated, type CuratedLink } from '../lib/curated';
import type { Env, ReviewerSession, Vars } from '../types';

type Ctx = Context<{ Bindings: Env; Variables: Vars }>;

interface Target {
  project: {
    id: string;
    name: string;
    status: string;
    password_hash: string | null;
    password_salt: string | null;
  };
  /** Set when the link is a client album link rather than the project link. */
  album: {
    id: string;
    name: string;
    password_hash: string | null;
    password_salt: string | null;
  } | null;
  /** Set when the link is a curated link (/c/): chosen people in sections. */
  curated: CuratedLink | null;
}

type Resolve = (env: Env, key: string) => Promise<Target | null>;

/** /p/<slug>: the internal link — every album, guarded by the project password. */
export const byProjectSlug: Resolve = async (env, slug) => {
  const p = await env.DB.prepare(
    `SELECT id, name, status, password_hash, password_salt FROM projects WHERE slug = ?`,
  )
    .bind(slug)
    .first<Target['project']>();
  return p ? { project: p, album: null, curated: null } : null;
};

/** /a/<token>: a client link — one album, guarded by its own password if it has one. */
export const byAlbumToken: Resolve = async (env, token) => {
  const row = await env.DB.prepare(
    `SELECT a.id AS a_id, a.name AS a_name, a.password_hash AS a_hash, a.password_salt AS a_salt,
            p.id, p.name, p.status, p.password_hash, p.password_salt
       FROM albums a JOIN projects p ON p.id = a.project_id
      WHERE a.share_token = ?`,
  )
    .bind(token)
    .first<Target['project'] & { a_id: string; a_name: string; a_hash: string | null; a_salt: string | null }>();
  if (!row) return null;
  return {
    project: {
      id: row.id,
      name: row.name,
      status: row.status,
      password_hash: row.password_hash,
      password_salt: row.password_salt,
    },
    album: { id: row.a_id, name: row.a_name, password_hash: row.a_hash, password_salt: row.a_salt },
    curated: null,
  };
};

/** /c/<token>: a curated client link — chosen people in sections. The token is the key. */
export const byCuratedToken: Resolve = async (env, token) => {
  const found = await curatedByToken(env, token);
  return found ? { project: found.project, album: null, curated: found.link } : null;
};

// Before guests, a password let you in for 30 minutes to type a name. No longer
// issued; still honoured by /join and cleared there, for pages opened before.
const UNLOCK_COOKIE = 'rv_unlock';

const scopeOf = (t: Target) =>
  t.curated ? `curated:${t.curated.id}` : t.album ? `album:${t.album.id}` : `project:${t.project.id}`;

/**
 * Which password guards this link. An album's own password wins; an album without
 * one falls back to the project's, so sharing an album can never be LESS protected
 * than the project it came from.
 */
function passwordFor(t: Target): { hash: string; salt: string } | null {
  // A curated link is made for one client, like a view-only link: its token is the key.
  if (t.curated) return null;
  if (t.album?.password_hash && t.album.password_salt) {
    return { hash: t.album.password_hash, salt: t.album.password_salt };
  }
  if (t.project.password_hash && t.project.password_salt) {
    return { hash: t.project.password_hash, salt: t.project.password_salt };
  }
  return null;
}

/**
 * A session whose reviewer has been removed is no session: clear it. A session
 * with no reviewer (rid '') is a guest: someone who opened the link (and gave the
 * password, if there is one) and may look, but hasn't said who they are yet.
 */
async function liveSession(c: Ctx, t: Target): Promise<ReviewerSession | null> {
  const signed = await readReviewerFor(c, t.project.id);
  if (!signed) return null;
  const cuts = await c.env.DB.prepare(
    `SELECT id, access_from FROM projects WHERE id = ?1 AND access_from IS NOT NULL
     UNION ALL SELECT id, access_from FROM albums WHERE project_id = ?1 AND access_from IS NOT NULL`,
  )
    .bind(t.project.id)
    .all<{ id: string; access_from: number }>();
  const from = new Map(cuts.results.map((r) => [r.id, r.access_from]));
  const s = withoutRevoked(signed, { project: from.get(t.project.id) ?? null, albums: from });
  if (s.rid === '') return s;
  const exists = await c.env.DB.prepare(`SELECT 1 FROM reviewers WHERE id = ? AND project_id = ?`)
    .bind(s.rid, t.project.id)
    .first();
  if (exists) return s;
  clearReviewerCookie(c, t.project.id);
  return null;
}

const covers = (s: ReviewerSession, t: Target) =>
  t.curated ? s.all || (s.links ?? []).includes(t.curated.id) : t.album ? canSeeAlbum(s, t.album.id) : s.all;

function extend(s: Omit<ReviewerSession, 'exp'>, t: Target): Omit<ReviewerSession, 'exp'> {
  if (t.curated) return { ...s, links: [...new Set([...(s.links ?? []), t.curated.id])] };
  if (!t.album) return { ...s, all: true };
  return { ...s, albums: [...new Set([...s.albums, t.album.id])] };
}

/**
 * How many picks this reviewer is allowed to know a frame has: hidden people's
 * picks are left out, except their own. Returned after every toggle, so it must
 * agree with the gallery or the number would give a hidden reviewer away.
 */
async function visibleCount(c: Ctx, imageId: string, viewerId: string, onlyMine = false): Promise<{ n: number } | null> {
  // A curated link shows only your own picks (see buildGallery).
  if (onlyMine) {
    return c.env.DB.prepare(`SELECT COUNT(*) n FROM selections WHERE image_id = ? AND reviewer_id = ?`)
      .bind(imageId, viewerId)
      .first<{ n: number }>();
  }
  return c.env.DB.prepare(
    `SELECT COUNT(*) n FROM selections s JOIN reviewers r ON r.id = s.reviewer_id
      WHERE s.image_id = ? AND (r.hidden = 0 OR r.id = ?)`,
  )
    .bind(imageId, viewerId)
    .first<{ n: number }>();
}

export function reviewerRoutes(resolve: Resolve) {
  const r = new Hono<{ Bindings: Env; Variables: Vars }>();

  async function load(c: Ctx): Promise<Target | null> {
    const key = c.req.param('key');
    if (!key || !/^[A-Za-z0-9-]{6,64}$/.test(key)) return null;
    const t = await resolve(c.env, key);
    return t && t.project.status === 'active' ? t : null;
  }

  /**
   * Looking needs only access to the link. Changing anything (a heart, a note)
   * needs a name: guests are refused with `name needed`, which the page answers
   * by asking for one.
   */
  async function requireAccess(c: Ctx, need: 'look' | 'named' = 'look'): Promise<{ t: Target; s: ReviewerSession } | Response> {
    const t = await load(c);
    if (!t) return c.json({ error: 'not found' }, 404);
    const s = await liveSession(c, t);
    if (!s || !covers(s, t)) return c.json({ error: 'not joined' }, 401);
    if (need === 'named' && !s.rid) return c.json({ error: 'name needed' }, 403);
    return { t, s };
  }

  /** Public. Reveals only names and whether a password is needed. */
  r.get('/:key', async (c) => {
    const t = await load(c);
    if (!t) return c.json({ error: 'not found' }, 404);
    const s = await liveSession(c, t);
    let reviewerName: string | null = null;
    if (s) {
      const row = await c.env.DB.prepare(`SELECT display_name FROM reviewers WHERE id = ?`)
        .bind(s.rid)
        .first<{ display_name: string }>();
      reviewerName = row?.display_name ?? null;
    }
    return c.json({
      name: t.project.name,
      album: t.album?.name ?? t.curated?.title ?? null,
      hasPassword: !!passwordFor(t),
      joined: !!s && covers(s, t),
      known: !!s?.rid,
      reviewerName,
    });
  });

  r.post('/:key/unlock', async (c) => {
    const t = await load(c);
    if (!t) return c.json({ error: 'not found' }, 404);
    const pw = passwordFor(t);
    if (pw) {
      if (await overLimit(c.env.UNLOCK_LIMIT, `unlock:${visitor(c)}:${scopeOf(t)}`)) {
        return c.json({ error: 'too many attempts' }, 429);
      }
      const { password } = await c.req
        .json<{ password?: string }>()
        .catch(() => ({ password: undefined }));
      if (!password || !(await verifyPassword(password, pw.hash, pw.salt))) {
        return c.json({ error: 'incorrect password' }, 401);
      }
    }

    // Opening the link is enough to look. Someone already in this project
    // (named, or a guest from another album link) just gains this album; anyone
    // else becomes a guest, asked for a name only when they heart, note or download.
    const s = await liveSession(c, t);
    const base = s ?? { rid: '', pid: t.project.id, all: false, albums: [] as string[] };
    await issueReviewerCookie(c, extend(base, t));
    return c.json({ ok: true, joined: true });
  });

  /**
   * No account, no password, no verification email: the normalised address is the
   * identity within this project. Returning with the same address restores that
   * person's selections. The display name is kept from first entry so a later typo
   * cannot rename someone mid-shoot.
   */
  r.post('/:key/join', async (c) => {
    const t = await load(c);
    if (!t) return c.json({ error: 'not found' }, 404);
    // Each join can add a reviewer row: a link must not be a way to flood a project.
    if (await overLimit(c.env.UNLOCK_LIMIT, `join:${visitor(c)}`)) {
      return c.json({ error: 'too many attempts' }, 429);
    }

    // Behind a password, only someone who already got in (a guest of this link,
    // or a pre-guest unlock cookie) may name themselves.
    const prior = await liveSession(c, t);
    if (passwordFor(t) && !(prior && covers(prior, t))) {
      const unlock = await unsign<{ scope: string }>(getCookie(c, cookieName(c, UNLOCK_COOKIE)), c.env.COOKIE_SECRET);
      if (unlock?.scope !== scopeOf(t)) return c.json({ error: 'locked' }, 403);
    }

    const body = await c.req
      .json<{ name?: string; email?: string }>()
      .catch(() => ({}) as { name?: string; email?: string });
    const name = body.name?.trim();
    const email = normalizeEmail(body.email ?? '');
    if (!name) return c.json({ error: 'name required' }, 400);
    if (name.length > 80) return c.json({ error: 'name too long' }, 400);
    if (email.length > 254) return c.json({ error: 'valid email required' }, 400);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return c.json({ error: 'valid email required' }, 400);

    const now = Date.now();
    const existing = await c.env.DB.prepare(
      `SELECT id, display_name FROM reviewers WHERE project_id = ? AND email_norm = ?`,
    )
      .bind(t.project.id, email)
      .first<{ id: string; display_name: string }>();

    let reviewerId: string;
    if (existing) {
      reviewerId = existing.id;
      await c.env.DB.prepare(`UPDATE reviewers SET last_seen_at = ? WHERE id = ?`)
        .bind(now, reviewerId)
        .run();
    } else {
      reviewerId = ulid();
      await c.env.DB.prepare(
        `INSERT INTO reviewers (id, project_id, email_norm, display_name, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
        .bind(reviewerId, t.project.id, email, name, now, now)
        .run();
    }

    // Keep any access this device already had in the project (as this person, or
    // as a guest) — unless it belonged to someone else, in which case start clean.
    const base =
      prior && (prior.rid === reviewerId || prior.rid === '')
        ? { ...prior, rid: reviewerId }
        : { rid: reviewerId, pid: t.project.id, all: false, albums: [] as string[] };
    await issueReviewerCookie(c, extend(base, t));
    dropCookie(c, UNLOCK_COOKIE);

    return c.json({ name: existing?.display_name ?? name, returning: !!existing });
  });

  /** "Not you?" on a shared device. */
  r.post('/:key/leave', async (c) => {
    const t = await load(c);
    if (t) clearReviewerCookie(c, t.project.id);
    return c.json({ ok: true });
  });

  r.get('/:key/gallery', async (c) => {
    const gate = await requireAccess(c);
    if (gate instanceof Response) return gate;
    const { t, s } = gate;

    if (s.rid) {
      await c.env.DB.prepare(`UPDATE reviewers SET last_seen_at = ? WHERE id = ?`)
        .bind(Date.now(), s.rid)
        .run();
    }

    const payload = await buildGallery(c.env, {
      projectId: t.project.id,
      reviewerId: s.rid,
      albumIds: t.album ? [t.album.id] : null,
      admin: false,
      // A client on an album or curated link must never learn the project link.
      includeSlug: !t.album && !t.curated,
      curated: t.curated,
    });
    if (!payload) return c.json({ error: 'not found' }, 404);
    return c.json(payload);
  });

  async function imageInScope(c: Ctx, t: Target, imageId: string): Promise<boolean> {
    const img = await c.env.DB.prepare(
      `SELECT album_id, talent_name, original_filename FROM images WHERE id = ? AND project_id = ?`,
    )
      .bind(imageId, t.project.id)
      .first<{ album_id: string; talent_name: string | null; original_filename: string }>();
    if (!img) return false;
    if (t.curated) return inCurated(t.curated, img.talent_name, img.original_filename);
    return t.album ? img.album_id === t.album.id : true;
  }

  r.put('/:key/selections/:imageId', async (c) => {
    const gate = await requireAccess(c, 'named');
    if (gate instanceof Response) return gate;
    const imageId = c.req.param('imageId');
    if (!(await imageInScope(c, gate.t, imageId))) return c.json({ error: 'not found' }, 404);

    await c.env.DB.prepare(
      `INSERT OR IGNORE INTO selections (project_id, image_id, reviewer_id, created_at)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(gate.t.project.id, imageId, gate.s.rid, Date.now())
      .run();

    const count = await visibleCount(c, imageId, gate.s.rid, !!gate.t.curated);
    return c.json({ selected: true, count: count?.n ?? 1 });
  });

  r.delete('/:key/selections/:imageId', async (c) => {
    const gate = await requireAccess(c, 'named');
    if (gate instanceof Response) return gate;
    const imageId = c.req.param('imageId');
    if (!(await imageInScope(c, gate.t, imageId))) return c.json({ error: 'not found' }, 404);

    await c.env.DB.prepare(`DELETE FROM selections WHERE image_id = ? AND reviewer_id = ?`)
      .bind(imageId, gate.s.rid)
      .run();

    const count = await visibleCount(c, imageId, gate.s.rid, !!gate.t.curated);
    return c.json({ selected: false, count: count?.n ?? 0 });
  });

  // ---- final selects: one shared list per project. Any named reviewer adds;
  // a reviewer takes out only what they added (the owner, anything). ----

  /** What others may have changed (finals, picks, people); polled by the open page. */
  r.get('/:key/finals', async (c) => {
    const gate = await requireAccess(c);
    if (gate instanceof Response) return gate;
    if (gate.t.curated) return c.json({ error: 'not found' }, 404);
    return c.json(await liveState(c.env, {
      projectId: gate.t.project.id, viewerId: gate.s.rid, admin: false, albumId: gate.t.album?.id ?? null,
      since: c.req.query('since'),
    }));
  });

  /** { ids, final }: add or take out up to 5000 frames; answers with those ids' state now. */
  r.post('/:key/finals', async (c) => {
    const gate = await requireAccess(c, 'named');
    if (gate instanceof Response) return gate;
    if (gate.t.curated) return c.json({ error: 'not found' }, 404);
    const body = parseFinalsBody(await c.req.json().catch(() => null));
    if (!body) return c.json({ error: 'bad request' }, 400);
    const albumId = gate.t.album?.id ?? null;
    await setFinals(c.env, { projectId: gate.t.project.id, reviewerId: gate.s.rid, ids: body.ids, final: body.final, albumId, anyAdder: false });
    const finals = await listFinals(c.env, { projectId: gate.t.project.id, viewerId: gate.s.rid, admin: false, ids: body.ids, albumId });
    return c.json({ finals });
  });

  // ---- retouch notes (reviewers) ----

  /** Notes on a photo this reviewer may see. On a curated link: only their own (as with picks). */
  async function notesOn(t: Target, c: Ctx, imageId: string, rid: string) {
    const notes = await listNotes(c.env, imageId, rid, false);
    return t.curated ? notes.filter((n) => n.mine) : notes;
  }

  /** The note, if this reviewer may see it: its photo is in scope and its author isn't hidden from them. */
  async function visibleNote(c: Ctx, t: Target, rid: string, noteId: string) {
    const note = await noteImage(c.env, noteId, t.project.id);
    if (!note || !(await imageInScope(c, t, note.image_id))) return null;
    if (t.curated && note.reviewer_id !== rid) return null;
    if (note.reviewer_id !== rid) {
      const author = await c.env.DB.prepare(`SELECT hidden FROM reviewers WHERE id = ?`)
        .bind(note.reviewer_id)
        .first<{ hidden: number }>();
      if (!author || author.hidden) return null;
    }
    return note;
  }

  r.get('/:key/images/:imageId/notes', async (c) => {
    const gate = await requireAccess(c);
    if (gate instanceof Response) return gate;
    const imageId = c.req.param('imageId');
    if (!(await imageInScope(c, gate.t, imageId))) return c.json({ error: 'not found' }, 404);
    return c.json({ notes: await notesOn(gate.t, c, imageId, gate.s.rid) });
  });

  r.post('/:key/images/:imageId/notes', async (c) => {
    const gate = await requireAccess(c, 'named');
    if (gate instanceof Response) return gate;
    const imageId = c.req.param('imageId');
    if (!(await imageInScope(c, gate.t, imageId))) return c.json({ error: 'not found' }, 404);
    const res = await addNote(c.env, gate.t.project.id, imageId, gate.s.rid, await c.req.json().catch(() => ({})));
    if ('error' in res) return c.json(res, 400);
    return c.json({ id: res.id, notes: await notesOn(gate.t, c, imageId, gate.s.rid) }, 201);
  });

  r.post('/:key/notes/:noteId/resolve', async (c) => {
    const gate = await requireAccess(c, 'named');
    if (gate instanceof Response) return gate;
    const note = await visibleNote(c, gate.t, gate.s.rid, c.req.param('noteId'));
    if (!note) return c.json({ error: 'not found' }, 404);
    const { resolved } = await c.req.json<{ resolved?: boolean }>().catch(() => ({ resolved: undefined }));
    if (typeof resolved !== 'boolean') return c.json({ error: 'resolved: boolean required' }, 400);
    await resolveNote(c.env, c.req.param('noteId'), gate.s.rid, resolved);
    return c.json({ notes: await notesOn(gate.t, c, note.image_id, gate.s.rid) });
  });

  /** Reviewers can only remove their own notes. */
  r.delete('/:key/notes/:noteId', async (c) => {
    const gate = await requireAccess(c, 'named');
    if (gate instanceof Response) return gate;
    const note = await visibleNote(c, gate.t, gate.s.rid, c.req.param('noteId'));
    if (!note) return c.json({ error: 'not found' }, 404);
    if (note.reviewer_id !== gate.s.rid) return c.json({ error: 'only the author can delete a note' }, 403);
    await deleteNote(c.env, c.req.param('noteId'));
    return c.json({ notes: await notesOn(gate.t, c, note.image_id, gate.s.rid) });
  });

  return r;
}
