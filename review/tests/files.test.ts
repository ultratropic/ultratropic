import { afterAll, beforeAll, expect, test } from 'vitest';
import { startApp } from './app';

let a: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { a = await startApp(); });
afterAll(() => a.stop());

/** Every stored file, and every upload on record. They should always agree. */
const stored = async () => {
  const files = (await a.env.BUCKET.list()).objects.map((o) => o.key).sort();
  const { results } = await a.env.DB.prepare('SELECT key FROM blobs ORDER BY key').all<{ key: string }>();
  return { files, onRecord: results.map((r) => r.key).sort() };
};
const keysOf = (photos: Array<{ thumbKey: string; previewKey: string }>) => photos.flatMap((p) => [p.thumbKey, p.previewKey]).sort();
const upload = async (pid: string, albumId: string, names: string[]) => {
  const photos = [];
  for (const n of names) photos.push(await a.photo(albumId, n));
  await a.commit(pid, photos);
  return photos;
};
const count = async (table: string, pid: string) =>
  (await a.env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE project_id = ?`).bind(pid).first<{ n: number }>())!.n;

test('deleting a photo, an album or a project takes its files, and no others', async () => {
  const keep = await a.project();
  const kept = await upload(keep.id, (await a.album(keep.id, 'Look 1')).album.id, ['K1.jpg', 'K2.jpg']);

  const { id } = await a.project();
  const one = (await a.album(id, 'Look 1')).album.id;
  const two = (await a.album(id, 'Look 2')).album.id;
  const first = await upload(id, one, ['A1.jpg', 'A2.jpg']);
  const second = await upload(id, two, ['B1.jpg', 'B2.jpg']);
  expect(await stored()).toEqual({ files: keysOf([...kept, ...first, ...second]), onRecord: keysOf([...kept, ...first, ...second]) });

  const row = await a.env.DB.prepare('SELECT id FROM images WHERE thumb_key = ?').bind(first[0]!.thumbKey).first<{ id: string }>();
  expect((await a.owner('DELETE', `/api/admin/images/${row!.id}`)).status).toBe(200);
  expect(await stored()).toEqual({ files: keysOf([...kept, first[1]!, ...second]), onRecord: keysOf([...kept, first[1]!, ...second]) });

  expect((await a.owner('DELETE', `/api/admin/albums/${two}`)).status).toBe(200);
  expect(await stored()).toEqual({ files: keysOf([...kept, first[1]!]), onRecord: keysOf([...kept, first[1]!]) });

  // A casting video, its poster and a client page go with the project too.
  const clip = 'v'.repeat(32), poster = 'p'.repeat(32);
  for (const k of [clip, poster]) await a.env.BUCKET.put(k, 'x');
  await a.env.DB.prepare(
    `INSERT INTO videos (id, project_id, talent_name, key, poster_key, width, height, original_filename, created_at) VALUES ('v1', ?, 'Ann Lee', ?, ?, 1, 1, 'a.mp4', 0)`,
  ).bind(id, clip, poster).run();
  await a.env.DB.prepare(`INSERT INTO curated_links (id, project_id, token, layout, created_at) VALUES ('c1', ?, 'tok', '[]', 0)`).bind(id).run();
  expect((await a.owner('DELETE', `/api/admin/projects/${id}`)).status).toBe(200);
  expect(await stored()).toEqual({ files: keysOf(kept), onRecord: keysOf(kept) });
  for (const t of ['images', 'albums', 'videos', 'curated_links']) expect(await count(t, id)).toBe(0);
  expect(await count('images', keep.id)).toBe(2);
});

test('a file another project still shows is kept', async () => {
  const from = await a.project();
  const [photo] = await upload(from.id, (await a.album(from.id, 'Look 1')).album.id, ['S1.jpg']);
  const to = await a.project();
  const album = (await a.album(to.id, 'Look 1')).album.id;
  // Same stored files under a second project, as an import by hand can leave them.
  await a.env.DB.prepare(
    `INSERT INTO images (id, project_id, album_id, original_filename, base_name, seq, thumb_key, preview_key, width, height, created_at)
     VALUES ('copy', ?, ?, 'S1.jpg', 'S1', 0, ?, ?, 1, 1, 0)`,
  ).bind(to.id, album, photo!.thumbKey, photo!.previewKey).run();
  await a.owner('DELETE', `/api/admin/projects/${from.id}`);
  expect((await stored()).files).toEqual(expect.arrayContaining(keysOf([photo!])));
  await a.owner('DELETE', `/api/admin/projects/${to.id}`);
  expect((await stored()).files).not.toContain(photo!.thumbKey);
});

test('a photo left out because its name is taken leaves no files, and the batch can be sent again', async () => {
  const { id } = await a.project();
  const album = (await a.album(id, 'Selects')).album.id;
  const [first] = await upload(id, album, ['IMG_1.jpg']);
  const before = await stored();
  const batch = [await a.photo(album, 'IMG_1.jpg', 'another day'), await a.photo(album, 'IMG_2.jpg')];
  const answer = { inserted: 1, conflicts: [{ albumId: album, filename: 'IMG_1.jpg' }] };
  expect(await a.commit(id, batch)).toMatchObject(answer);
  const after = await stored();
  expect(after.files).toEqual([...before.files, batch[1]!.thumbKey, batch[1]!.previewKey].sort());
  expect(after.onRecord).toEqual(after.files);
  // The answer was lost: the same batch again changes nothing and says the same about the conflict.
  expect(await a.commit(id, batch)).toMatchObject({ ...answer, inserted: 0 });
  expect(await stored()).toEqual(after);
  // Using a photo's own files under a taken name must not delete them.
  await a.commit(id, [{ ...batch[1]!, filename: 'IMG_1.jpg' }]);
  expect(await stored()).toEqual(after);
  expect(first!.thumbKey).not.toBe(batch[0]!.thumbKey);
  // Files that were never uploaded are still refused.
  expect(await a.commit(id, [{ ...batch[1]!, filename: 'IMG_3.jpg', thumbKey: 'z'.repeat(32) }])).toMatchObject({ error: expect.stringContaining('unknown upload') });
});
