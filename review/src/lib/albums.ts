import { slugify, token, ulid } from './ids';
import type { Env } from '../types';

export interface AlbumRow { id: string; name: string; slug: string; seq: number }

/** macOS hands over the same folder name in either of two encodings of an accent. */
const exact = (name: string) => name.normalize('NFC');

/** The album with exactly this name: "Look #01" is not "Look 01". */
export const findAlbum = (albums: AlbumRow[], name: string) => albums.find((a) => exact(a.name) === exact(name));

/** An address for a new album. Different names can shorten to the same one, so a taken one gets a number. */
export function freeSlug(albums: Array<{ slug: string }>, name: string): string {
  const taken = new Set(albums.map((a) => a.slug));
  const base = slugify(name);
  if (!taken.has(base)) return base;
  for (let n = 2; n < 1000; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${token(6)}`;
}

/** The project's album of this name, made if there isn't one. Safe to ask twice at once. */
export async function albumNamed(env: Env, projectId: string, name: string): Promise<{ album: AlbumRow; created: boolean }> {
  for (let tries = 0; tries < 5; tries++) {
    const { results } = await env.DB.prepare(`SELECT id, name, slug, seq FROM albums WHERE project_id = ? ORDER BY seq`)
      .bind(projectId)
      .all<AlbumRow>();
    const existing = findAlbum(results, name);
    if (existing) return { album: existing, created: false };
    const album = {
      id: ulid(),
      name: exact(name),
      slug: freeSlug(results, name),
      seq: results.reduce((max, a) => Math.max(max, a.seq), -1) + 1,
    };
    // Someone else may have taken the slug since the read: then nothing is written, and we look again.
    const res = await env.DB.prepare(
      `INSERT INTO albums (id, project_id, name, slug, seq, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (project_id, slug) DO NOTHING`,
    )
      .bind(album.id, projectId, album.name, album.slug, album.seq, Date.now())
      .run();
    if (res.meta.changes) return { album, created: true };
  }
  throw new Error(`could not make album ${name}`);
}
