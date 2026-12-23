import { expect, test } from 'vitest';
import { albumNames } from '../client/src/folders';
import { findAlbum, freeSlug } from '../src/lib/albums';

const names = (paths: string[], loose = 'Project', roots?: number[]) =>
  albumNames(paths.map((p, i) => ({ dirs: p.split('/').filter(Boolean), root: roots?.[i] ?? 1 })), loose);

test('a photo goes in the album named after its folder', () => {
  expect(names(['Shoot/Look 01', 'Shoot/Look 01', 'Shoot/Look 02', ''])).toEqual(['Look 01', 'Look 01', 'Look 02', 'Project']);
});

test('folders with the same name stay apart', () => {
  expect(names(['Day 1/Selects', 'Day 2/Selects', 'Day 2/Outs'])).toEqual(['Day 1 · Selects', 'Day 2 · Selects', 'Outs']);
  expect(names(['A/Look/Selects', 'B/Look/Selects'])).toEqual(['A · Look · Selects', 'B · Look · Selects']);
  expect(names(['Selects', 'Day 2/Selects'])).toEqual(['Selects', 'Day 2 · Selects']);
  expect(names(['Day 1/selects', 'Day 2/Selects'])).toEqual(['Day 1 · selects', 'Day 2 · Selects']);
});

test('two dropped folders of one name are numbered', () => {
  expect(names(['Selects', 'Selects', 'Selects'], 'P', [1, 2, 1])).toEqual(['Selects', 'Selects (2)', 'Selects']);
});

test('loose photos and a folder named like the project stay apart', () => {
  expect(new Set(names(['', 'Project'])).size).toBe(2);
});

test('a ZIP holding a folder of its own name is not said twice', () => {
  expect(names(['Day 1/Day 1/Selects', 'Day 2/Day 2/Selects'])).toEqual(['Day 1 · Selects', 'Day 2 · Selects']);
});

test('an album is found by its exact name, however its accents are written', () => {
  const albums = [{ id: '1', name: 'Look 01', slug: 'look-01', seq: 0 }, { id: '2', name: 'Été', slug: 'ete', seq: 1 }];
  expect(findAlbum(albums, 'Look #01')).toBeUndefined();
  expect(findAlbum(albums, 'Été'.normalize('NFD'))?.id).toBe('2');
  expect(freeSlug(albums, 'Look #01')).toBe('look-01-2');
  expect(freeSlug(albums, 'Look 02')).toBe('look-02');
});
