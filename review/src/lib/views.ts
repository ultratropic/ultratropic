import { talentGroupName, groupFromBoard, type TalentGroup } from '../../shared/names';
import { videosFor } from './videos';
import type { Env } from '../types';

/**
 * View-only links (/v/<token>): a client-facing, read-only copy of the
 * project's gallery — the whole pool, with whose selects are whose — opening
 * on one person's selects (or on everyone's). Live: it shows the picks as they
 * are now. The token reaches this project's photos and nothing else.
 */
export interface ViewLink {
  id: string;
  project_id: string;
  reviewer_id: string | null;
  project_name: string;
  kind: string;
  reviewer_name: string | null;
}

/** In place of a reviewer's id: the link shows the project's Final selects, and only those. */
export const FINALS_LINK = 'final';

export const VIEW_TOKEN = /^[A-Za-z0-9]{24,64}$/;

export async function findViewLink(env: Env, token: string | undefined): Promise<ViewLink | null> {
  if (!token || !VIEW_TOKEN.test(token)) return null;
  const row = await env.DB.prepare(
    `SELECT v.id, v.project_id, v.reviewer_id, p.name AS project_name, p.kind, p.status,
            r.display_name AS reviewer_name
       FROM view_links v
       JOIN projects p ON p.id = v.project_id
       LEFT JOIN reviewers r ON r.id = v.reviewer_id AND r.project_id = v.project_id
      WHERE v.token = ?`,
  )
    .bind(token)
    .first<ViewLink & { status: string }>();
  if (!row || row.status !== 'active') return null;
  if (row.reviewer_id === FINALS_LINK) return row;
  // A link to someone's selects ends when that person is removed.
  if (row.reviewer_id && row.reviewer_name === null) return null;
  return row;
}

/** What a Final selects link holds: a photo in a shoot, a person (any of their photos is final) in a casting. */
async function finalUnits(env: Env, link: ViewLink): Promise<(f: { id: string; talent_name: string | null; original_filename: string }) => boolean> {
  const { results } = await env.DB.prepare(
    `SELECT i.id, i.talent_name, i.original_filename FROM finals f JOIN images i ON i.id = f.image_id WHERE f.project_id = ?`,
  )
    .bind(link.project_id)
    .all<{ id: string; talent_name: string | null; original_filename: string }>();
  const unit = (f: { id: string; talent_name: string | null; original_filename: string }) =>
    (link.kind === 'casting' ? talentGroupName(f.talent_name, f.original_filename) : null) ?? `photo:${f.id}`;
  const units = new Set(results.map(unit));
  return (f) => units.has(unit(f));
}

/** May this view-only link load this photo? Most show the whole project; a Final selects link only the finals. */
export async function viewAllows(
  env: Env, link: ViewLink, frame: { id: string; project_id: string; talent_name: string | null; original_filename: string },
): Promise<boolean> {
  if (link.project_id !== frame.project_id) return false;
  if (link.reviewer_id !== FINALS_LINK) return true;
  if (link.kind !== 'casting') {
    return !!(await env.DB.prepare(`SELECT 1 FROM finals WHERE image_id = ? AND project_id = ?`).bind(frame.id, link.project_id).first());
  }
  return (await finalUnits(env, link))(frame);
}

/**
 * The view-only page is the normal gallery, read-only, so this answers in the
 * gallery's own shape (see lib/gallery.ts): every photo, and the selects of
 * everyone not hidden — but no notes, brief, emails, links or downloads.
 */
export async function viewPayload(env: Env, link: ViewLink, token: string) {
  const finalsOnly = link.reviewer_id === FINALS_LINK;
  const [albumsRes, imagesRes, picksRes, inFinals] = await Promise.all([
    env.DB.prepare(`SELECT id, name FROM albums WHERE project_id = ? ORDER BY seq`)
      .bind(link.project_id)
      .all<{ id: string; name: string }>(),
    env.DB.prepare(
      `SELECT i.id, i.original_filename, i.thumb_key, i.preview_key, i.width, i.height, i.album_id,
              i.talent_name, i.link, i.info, i.talent_group
         FROM images i JOIN albums a ON a.id = i.album_id
        WHERE i.project_id = ?
        ORDER BY a.seq, i.seq`,
    )
      .bind(link.project_id)
      .all<{
        id: string; original_filename: string; thumb_key: string; preview_key: string;
        width: number; height: number; album_id: string;
        talent_name: string | null; link: string | null; info: string | null; talent_group: string | null;
      }>(),
    // Whose selects these are, by name, for the sidebar's People list (as in the app).
    env.DB.prepare(
      `SELECT r.id AS rid, r.display_name, s.image_id
         FROM selections s JOIN reviewers r ON r.id = s.reviewer_id
        WHERE s.project_id = ?1 AND (r.hidden = 0 OR r.id = ?2)
        ORDER BY r.created_at`,
    )
      .bind(link.project_id, link.reviewer_id)
      .all<{ rid: string; display_name: string; image_id: string }>(),
    finalsOnly ? finalUnits(env, link) : null,
  ]);
  const shown = inFinals ? imagesRes.results.filter(inFinals) : imagesRes.results;
  const casting = link.kind === 'casting';

  // The boards that hold something, in their usual order.
  const used = new Set(shown.map((i) => i.album_id));
  const albums = albumsRes.results.filter((a) => used.has(a.id));
  const albumIndex = new Map(albums.map((a, n) => [a.id, n]));
  const albumName = new Map(albums.map((a) => [a.id, a.name]));

  // A person's group: one set on any of their photos, else what a board's name says.
  const groupOf = new Map<string, TalentGroup | null>();
  if (casting) {
    for (const i of shown) {
      const k = talentGroupName(i.talent_name, i.original_filename) ?? `photo:${i.id}`;
      const set = i.talent_group === 'men' || i.talent_group === 'women' || i.talent_group === 'kids' ? i.talent_group : null;
      if (set) groupOf.set(k, set);
      else if (!groupOf.get(k)) groupOf.set(k, groupFromBoard(albumName.get(i.album_id)));
    }
  }

  // Reviewers go out under stand-in ids (p1, p2…), never their real ones.
  const shownIds = new Set(shown.map((i) => i.id));
  const alias = new Map<string, string>();
  const reviewers: Array<{ id: string; name: string; isMe: false; count: number }> = [];
  const selectionsByReviewer: Record<string, string[]> = {};
  // The final list is the answer; who voted for what along the way isn't the client's business.
  for (const p of finalsOnly ? [] : picksRes.results) {
    if (!shownIds.has(p.image_id)) continue;
    // The link's own person always shows, even if hidden from reviewers in the app.
    let a = alias.get(p.rid);
    if (!a) {
      a = `p${alias.size + 1}`;
      alias.set(p.rid, a);
      reviewers.push({ id: a, name: p.display_name, isMe: false, count: 0 });
      selectionsByReviewer[a] = [];
    }
    selectionsByReviewer[a]!.push(p.image_id);
  }

  // The token rides on each image address: it's what lets this page load them.
  const q = `?v=${token}`;
  const videos = casting
    ? await videosFor(env, link.project_id, new Set(shown.map((i) => talentGroupName(i.talent_name, i.original_filename)).filter((k): k is string => !!k)), q)
    : [];
  return {
    project: {
      id: '', name: link.project_name, slug: null, previewEdge: 0,
      allowDownloads: false, kind: casting ? 'casting' : 'shoot', brief: null,
    },
    me: { id: '', name: '' },
    // Where the page opens: this person's selects, or (null) everyone's.
    view: { person: link.reviewer_id ? alias.get(link.reviewer_id) ?? null : null, ...(finalsOnly ? { finals: true } : {}) },
    albums: albums.map((a) => ({ id: a.id, name: a.name, slug: '' })),
    reviewers,
    selectionsByReviewer,
    videos,
    fields: ['id', 'filename', 'thumb', 'preview', 'w', 'h', 'album', 'selects', 'mine', 'dup', 'name', 'link', 'info', 'notes', 'notesOpen', 'group'],
    rows: shown.map((i) => {
      const person = casting ? talentGroupName(i.talent_name, i.original_filename) ?? `photo:${i.id}` : null;
      return [
        i.id, i.original_filename, i.thumb_key + q, i.preview_key + q, i.width, i.height,
        albumIndex.get(i.album_id) ?? 0, 0, 0, 0,
        casting ? i.talent_name : null,
        casting ? i.link : null,
        casting ? i.info : null,
        0, 0,
        casting ? groupOf.get(person!) ?? null : null,
      ];
    }),
  };
}
