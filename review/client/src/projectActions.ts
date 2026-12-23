import { api } from './api';
import { attempt, num } from './ui';

/** Archiving and deleting a project, the same from the project list and from inside it. */

export const confirmArchive = (name: string, archived: boolean) => window.confirm(archived
  ? `Archive "${name}"?\n\nIt moves off your project list into Archive. Its links keep working, and nothing in it changes. You can restore it any time.`
  : `Restore "${name}" to your project list?`);

export const saveArchived = (p: { id: string; name: string }, archived: boolean) =>
  attempt(`${archived ? 'archive' : 'restore'} "${p.name}"`, () =>
    api(`/api/admin/projects/${p.id}/settings`, { method: 'POST', body: JSON.stringify({ archived }) }));

/** Says exactly what goes, asks for DELETE to be typed, then deletes for good. True if it's gone. */
export async function deleteProject(p: { id: string; name: string; albums: number; photos: number; archived: boolean }): Promise<boolean> {
  const ok = window.confirm(
    `Delete "${p.name}"?\n\n${p.albums} ${p.albums === 1 ? 'album' : 'albums'} and ${num(p.photos)} ${p.photos === 1 ? 'photo' : 'photos'} will be permanently removed, ` +
    'along with every select, note and reviewer, and its links stop working. This cannot be undone.' +
    (p.archived ? '' : '\n\nTo keep it out of the way instead, choose Archive.'),
  );
  if (!ok || window.prompt(`To delete "${p.name}", type DELETE`)?.trim().toUpperCase() !== 'DELETE') return false;
  return attempt(`delete "${p.name}"`, () => api(`/api/admin/projects/${p.id}`, { method: 'DELETE' }));
}
