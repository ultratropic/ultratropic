import { afterAll, beforeAll, expect, test } from 'vitest';
import { startApp } from './app';

let a: Awaited<ReturnType<typeof startApp>>;
beforeAll(async () => { a = await startApp(); });
afterAll(() => a.stop());

test('similar names make separate albums, and the same name finds its album again', async () => {
  const { id } = await a.project();
  const long = '2026-09-16_EddieBauer_SP27_Womens_Outerwear_Look_0';
  const made = [];
  for (const n of ['Look 01', 'Look #01', `${long}1`, `${long}2`, '春夏', '秋冬']) made.push(await a.album(id, n));
  expect(new Set(made.map((m) => m.album.id)).size).toBe(6);
  expect(new Set(made.map((m) => m.album.slug)).size).toBe(6);
  for (const m of made) {
    const again = await a.album(id, m.album.name);
    expect(again).toMatchObject({ created: false, album: { id: m.album.id } });
  }
});

test('asking for one album twice at once makes one', async () => {
  const { id } = await a.project();
  const both = await Promise.all([a.album(id, 'Look 01'), a.album(id, 'Look 01'), a.album(id, 'Look 1'), a.album(id, 'Look-1')]);
  const { results } = await a.env.DB.prepare('SELECT name FROM albums WHERE project_id = ?').bind(id).all<{ name: string }>();
  expect(both.every((b) => b.album.id)).toBe(true);
  expect(new Set(results.map((r) => r.name))).toEqual(new Set(['Look 01', 'Look 1', 'Look-1']));
});

test('a photo whose name is taken is reported, never passed off as uploaded', async () => {
  const { id } = await a.project();
  const { album } = await a.album(id, 'Selects');
  const first = await a.photo(album.id, 'IMG_1.jpg', 'day one');
  expect(await a.commit(id, [first])).toMatchObject({ inserted: 1, same: [], conflicts: [] });
  // The answer was lost and the batch is sent again: still just uploaded.
  expect(await a.commit(id, [first])).toMatchObject({ inserted: 0, same: [], conflicts: [] });
  // The same file, from another run.
  expect(await a.commit(id, [await a.photo(album.id, 'IMG_1.jpg', 'day one')]))
    .toMatchObject({ inserted: 0, same: [{ filename: 'IMG_1.jpg' }], conflicts: [] });
  // Another photo of that name.
  expect(await a.commit(id, [await a.photo(album.id, 'IMG_1.jpg', 'day two'), await a.photo(album.id, 'IMG_2.jpg')]))
    .toMatchObject({ inserted: 1, same: [], conflicts: [{ albumId: album.id, filename: 'IMG_1.jpg' }] });
});
