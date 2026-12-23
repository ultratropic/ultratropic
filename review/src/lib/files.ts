import type { Env } from '../types';

type Leaving = { by: 'id' | 'album_id' | 'project_id'; id: string };

/**
 * Removes stored files (and the record of their upload), except any that a photo
 * or a casting video still uses. `leaving` is what's about to be deleted: its own
 * use of a file doesn't count. Files go before their rows, so if this fails the
 * rows still say what's left and deleting again finishes the job.
 */
export async function dropFiles(env: Env, keys: Array<string | null>, leaving?: Leaving): Promise<number> {
  const all = [...new Set(keys.filter((k): k is string => !!k))];
  const photosStay = leaving ? `AND i.${leaving.by} <> ?2` : '';
  const videosStay = leaving?.by === 'project_id' ? 'AND v.project_id <> ?2' : '';
  let dropped = 0;
  for (let i = 0; i < all.length; i += 900) {
    const chunk = all.slice(i, i + 900);
    const list = JSON.stringify(chunk);
    const { results } = await env.DB.prepare(
      `SELECT i.thumb_key AS key FROM images i WHERE i.thumb_key IN (SELECT value FROM json_each(?1)) ${photosStay}
       UNION SELECT i.preview_key FROM images i WHERE i.preview_key IN (SELECT value FROM json_each(?1)) ${photosStay}
       UNION SELECT v.key FROM videos v WHERE v.key IN (SELECT value FROM json_each(?1)) ${videosStay}
       UNION SELECT v.poster_key FROM videos v WHERE v.poster_key IN (SELECT value FROM json_each(?1)) ${videosStay}`,
    )
      .bind(...(leaving ? [list, leaving.id] : [list]))
      .all<{ key: string }>();
    const used = new Set(results.map((r) => r.key));
    const gone = chunk.filter((k) => !used.has(k));
    if (!gone.length) continue;
    await env.BUCKET.delete(gone);
    await env.DB.prepare(`DELETE FROM blobs WHERE key IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(gone)).run();
    dropped += gone.length;
  }
  return dropped;
}
