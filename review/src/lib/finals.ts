import type { Env } from '../types';

/** One frame in Final selects, as a viewer may see it. */
export interface FinalRow {
  id: string;
  /** Who added it; null if they were removed, or are hidden from this viewer. */
  by: string | null;
  /** This viewer added it (so a reviewer may take it out). */
  mine: boolean;
}

/** The most frames one request may add or take out. */
export const MAX_FINALS_BATCH = 5000;

/**
 * The project's Final selects, optionally only some frames (ids) or one album.
 * Hidden reviewers' names stay hidden from everyone but the owner and themselves.
 */
export async function listFinals(
  env: Env,
  o: { projectId: string; viewerId: string; admin: boolean; ids?: string[]; albumId?: string | null },
): Promise<FinalRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT f.image_id, f.added_by, r.display_name, r.hidden
       FROM finals f
       JOIN images i ON i.id = f.image_id
       LEFT JOIN reviewers r ON r.id = f.added_by
      WHERE f.project_id = ?1
        AND (?2 IS NULL OR f.image_id IN (SELECT value FROM json_each(?2)))
        AND (?3 IS NULL OR i.album_id = ?3)
      ORDER BY f.created_at`,
  )
    .bind(o.projectId, o.ids ? JSON.stringify(o.ids) : null, o.albumId ?? null)
    .all<{ image_id: string; added_by: string | null; display_name: string | null; hidden: number | null }>();
  return results.map((f) => {
    const mine = f.added_by === o.viewerId;
    const visible = o.admin || mine || !f.hidden;
    return { id: f.image_id, by: visible ? f.display_name : null, mine };
  });
}

/** A frame taken out of Final selects, as it was: enough to put it back unchanged. */
export interface RemovedFinal { id: string; by: string | null; at: number }

/** Undoing a removal: put frames back under whoever had added them. Owner only. */
export async function restoreFinals(env: Env, projectId: string, rows: RemovedFinal[]): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO finals (image_id, project_id, added_by, created_at)
     SELECT i.id, i.project_id, r.id, json_extract(j.value, '$.at')
       FROM json_each(?1) j
       JOIN images i ON i.id = json_extract(j.value, '$.id') AND i.project_id = ?2
       LEFT JOIN reviewers r ON r.id = json_extract(j.value, '$.by') AND r.project_id = ?2`,
  )
    .bind(JSON.stringify(rows), projectId)
    .run();
}

export function parseRestoreBody(body: unknown): RemovedFinal[] | null {
  const rows = (body as { restore?: unknown } | null)?.restore;
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > MAX_FINALS_BATCH) return null;
  const isId = (v: unknown) => typeof v === 'string' && /^[0-9A-Za-z]{10,40}$/.test(v);
  const ok = rows.every((r: Partial<RemovedFinal> | null) =>
    !!r && isId(r.id) && (r.by === null || isId(r.by)) && Number.isSafeInteger(r.at));
  return ok ? (rows as RemovedFinal[]).map(({ id, by, at }) => ({ id, by, at })) : null;
}

/** Everything others can change while a gallery is open: its finals, picks, people and notes. */
export interface LiveState {
  finals: FinalRow[];
  selectionsByReviewer: Record<string, string[]>;
  reviewers: Array<{ id: string; name: string; isMe: boolean; count: number; lastSeen?: number; hidden?: boolean }>;
  /** Notes per frame, as [image id, all, still open]; frames without any are left out. */
  notes: Array<[string, number, number]>;
}

/**
 * Polled by open galleries. Follows the same visibility rules as buildGallery:
 * hidden people are left out for everyone but the owner and themselves, and an
 * album link sees only its album. `since` is the stamp of the last answer: if
 * nothing changed, only the stamp comes back.
 */
export async function liveState(
  env: Env,
  o: { projectId: string; viewerId: string; admin: boolean; albumId?: string | null; since?: string },
): Promise<{ stamp: string; same: true } | ({ stamp: string } & LiveState)> {
  const [finals, selections, people, noted] = await Promise.all([
    listFinals(env, o),
    env.DB.prepare(
      `SELECT s.reviewer_id, s.image_id FROM selections s JOIN images i ON i.id = s.image_id
        WHERE s.project_id = ?1 AND (?2 IS NULL OR i.album_id = ?2)
        ORDER BY s.created_at, s.image_id`,
    )
      .bind(o.projectId, o.albumId ?? null)
      .all<{ reviewer_id: string; image_id: string }>(),
    env.DB.prepare(`SELECT id, display_name, last_seen_at, hidden FROM reviewers WHERE project_id = ? ORDER BY created_at`)
      .bind(o.projectId)
      .all<{ id: string; display_name: string; last_seen_at: number; hidden: number }>(),
    // Top-level notes only: replies don't add a pin.
    env.DB.prepare(
      `SELECT n.image_id AS id, COUNT(*) AS n, SUM(n.resolved_at IS NULL) AS open
         FROM notes n JOIN images i ON i.id = n.image_id JOIN reviewers r ON r.id = n.reviewer_id
        WHERE n.project_id = ?1 AND n.parent_id IS NULL AND (?2 IS NULL OR i.album_id = ?2)
          AND (?3 OR r.hidden = 0 OR r.id = ?4)
        GROUP BY n.image_id ORDER BY n.image_id`,
    )
      .bind(o.projectId, o.albumId ?? null, o.admin ? 1 : 0, o.viewerId)
      .all<{ id: string; n: number; open: number }>(),
  ]);
  const notes = noted.results.map((x): [string, number, number] => [x.id, x.n, x.open]);
  const seen = people.results.filter((r) => o.admin || !r.hidden || r.id === o.viewerId);
  const allowed = new Set(seen.map((r) => r.id));
  const selectionsByReviewer: Record<string, string[]> = {};
  for (const s of selections.results) {
    if (allowed.has(s.reviewer_id)) (selectionsByReviewer[s.reviewer_id] ??= []).push(s.image_id);
  }
  const reviewers = seen
    .map((r) => ({
      id: r.id, name: r.display_name, isMe: r.id === o.viewerId, count: selectionsByReviewer[r.id]?.length ?? 0,
      ...(o.admin ? { lastSeen: r.last_seen_at, hidden: r.hidden === 1 } : {}),
    }))
    .filter((r) => r.isMe || r.count > 0 || o.admin);
  // "Last active" moves all the time and isn't a change worth sending.
  const content = JSON.stringify([finals, selectionsByReviewer, reviewers.map((r) => ({ ...r, lastSeen: 0 })), notes]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  const stamp = [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return stamp === o.since ? { stamp, same: true } : { stamp, finals, selectionsByReviewer, reviewers, notes };
}

/** Reads { ids, final } from a request body; null if it isn't one. */
export function parseFinalsBody(body: unknown): { ids: string[]; final: boolean } | null {
  if (!body || typeof body !== 'object') return null;
  const { ids, final } = body as { ids?: unknown; final?: unknown };
  if (!Array.isArray(ids) || typeof final !== 'boolean') return null;
  if (ids.length === 0 || ids.length > MAX_FINALS_BATCH) return null;
  if (!ids.every((id) => typeof id === 'string' && /^[0-9A-Za-z]{10,40}$/.test(id))) return null;
  return { ids: [...new Set(ids as string[])], final };
}

/**
 * Add or take out frames in one statement. Adds only frames of this project
 * (and album, on an album link). Removing: the owner may take out anything;
 * a reviewer only what they added themselves. Answers with what was taken out.
 */
export async function setFinals(
  env: Env,
  o: { projectId: string; reviewerId: string; ids: string[]; final: boolean; albumId?: string | null; anyAdder: boolean },
): Promise<RemovedFinal[]> {
  const ids = JSON.stringify(o.ids);
  if (o.final) {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO finals (image_id, project_id, added_by, created_at)
       SELECT i.id, i.project_id, ?1, ?2 FROM images i
        WHERE i.project_id = ?3 AND i.id IN (SELECT value FROM json_each(?4))
          AND (?5 IS NULL OR i.album_id = ?5)`,
    )
      .bind(o.reviewerId, Date.now(), o.projectId, ids, o.albumId ?? null)
      .run();
    return [];
  } else {
    const gone = await env.DB.prepare(
      `DELETE FROM finals
        WHERE project_id = ?1 AND image_id IN (SELECT value FROM json_each(?2))
          AND (?3 = 1 OR added_by = ?4)
          AND (?5 IS NULL OR image_id IN (SELECT id FROM images WHERE album_id = ?5))
        RETURNING image_id AS id, added_by AS "by", created_at AS "at"`,
    )
      .bind(o.projectId, ids, o.anyAdder ? 1 : 0, o.reviewerId, o.albumId ?? null)
      .all<RemovedFinal>();
    return gone.results;
  }
}
