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
 * a reviewer only what they added themselves.
 */
export async function setFinals(
  env: Env,
  o: { projectId: string; reviewerId: string; ids: string[]; final: boolean; albumId?: string | null; anyAdder: boolean },
): Promise<void> {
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
  } else {
    await env.DB.prepare(
      `DELETE FROM finals
        WHERE project_id = ?1 AND image_id IN (SELECT value FROM json_each(?2))
          AND (?3 = 1 OR added_by = ?4)
          AND (?5 IS NULL OR image_id IN (SELECT id FROM images WHERE album_id = ?5))`,
    )
      .bind(o.projectId, ids, o.anyAdder ? 1 : 0, o.reviewerId, o.albumId ?? null)
      .run();
  }
}
