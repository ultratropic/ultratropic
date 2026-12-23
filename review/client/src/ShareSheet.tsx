import { useState, type ReactNode } from 'react';
import { api } from './api';
import CopyLink from './CopyLink';
import { save } from './download';
import LinkAccess from './LinkAccess';
import { confirmArchive, deleteProject, saveArchived } from './projectActions';
import Sheet from './Sheet';
import type { Mode } from './Sidebar';
import type { GalleryData, GalleryImg, Reviewer } from './useGalleryData';
import { attempt, num } from './ui';
import { filterName, type Filter } from './view';

/**
 * Owner: the Share & export window. Links and downloads for whatever is on screen,
 * and the project's settings. It stays mounted while closed, so it remembers links
 * already fetched and what was folded open.
 */
export default function ShareSheet({
  open, onClose, data, setData, images, casting, mode, filter, setFilter, viewLabel, reviewers, nameOf, selectedBy,
  narrowed, exportPool, countUnits, pickedBy, isFinal,
  hasNotes, sheetCount, sheetResolved, setSheetResolved, startSheet, busy, downloadButton, loadGallery, onBack,
}: {
  open: boolean;
  onClose: () => void;
  data: GalleryData;
  setData: React.Dispatch<React.SetStateAction<GalleryData | null>>;
  images: GalleryImg[];
  casting: boolean;
  mode: Mode;
  filter: Filter;
  setFilter: (f: Filter) => void;
  viewLabel: string;
  reviewers: Reviewer[];
  nameOf: (id: string) => string | undefined;
  selectedBy: Record<string, string[]>;
  /** A casting narrowed to an agency, a group or a name: the shortlist holds just those people. */
  narrowed: boolean;
  exportPool: GalleryImg[];
  countUnits: (list: GalleryImg[]) => number;
  /** Whether it's anyone's select ('all'), or this person's. */
  pickedBy: (img: GalleryImg, who: string) => boolean;
  isFinal: (img: GalleryImg) => boolean;
  /** The retouch sheet, for the photos with notes in the current view. */
  hasNotes: boolean;
  sheetCount: number;
  sheetResolved: boolean;
  setSheetResolved: (on: boolean) => void;
  startSheet: (format: 'pdf' | 'zip') => void;
  /** A download is under way. */
  busy: boolean;
  downloadButton: ReactNode;
  loadGallery: () => Promise<void>;
  onBack?: () => void;
}) {
  /** View-only links already fetched this visit, by reviewer id ('all' = everyone's selects). */
  const [viewTokens, setViewTokens] = useState<Record<string, string>>({});
  const [c1Help, setC1Help] = useState(false);
  /** Rarely used project settings (downloads, casting, reset, delete), folded at the foot. */
  const [settingsOpen, setSettingsOpen] = useState(false);
  if (!open) return null;

  // Export follows the current filter: filtered to Alice, you export Alice's.
  const exportWho = filter.kind === 'mine' ? data.me.id : filter.kind === 'reviewer' ? filter.id : 'all';
  const exportFinal = filter.kind === 'final';
  const exportLabel = filterName(exportFinal ? { kind: 'final' } : exportWho === 'all' ? { kind: 'any' }
    : exportWho === data.me.id ? { kind: 'mine' } : { kind: 'reviewer', id: exportWho }, nameOf, true);
  const exportCount = countUnits(exportPool.filter((i) => (exportFinal ? isFinal(i) : pickedBy(i, exportWho))));
  const exportHref = (format: 'csv' | 'txt') =>
    `/api/admin/projects/${data.project.id}/export?format=${format}&reviewer=${exportWho}${exportFinal ? '&finals=1' : ''}`;
  /** Narrowed, the list of people is too long for a link: ask for the file, then save it. */
  const exportNarrowed = (format: 'csv' | 'txt') => attempt('download the shortlist', async () => {
    const res = await fetch(exportHref(format), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: exportPool.map((i) => i.id) }),
    });
    if (!res.ok) throw new Error(`the server answered ${res.status}`);
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? `shortlist.${format}`;
    save(await res.blob(), name);
  });
  const exportClick = (format: 'csv' | 'txt') => (e: React.MouseEvent) => {
    if (!narrowed) return; // a plain link does it
    e.preventDefault();
    void exportNarrowed(format);
  };

  const shareBase = data.project.slug ? `${location.origin}/p/${data.project.slug}` : null;
  /** The reviewer link for the current view: where a client lands when they open it. */
  const shareTarget: { url: string; label: string; hiddenPerson?: boolean } | null = (() => {
    if (!shareBase) return null;
    /** The recipient sees a name, whoever's selects they are: never "my". */
    const personLink = (id: string) => ({
      url: `${shareBase}?person=${id}&shared=1`, label: filterName({ kind: 'reviewer', id }, nameOf),
      hiddenPerson: !!reviewers.find((r) => r.id === id)?.hidden,
    });
    const everything = { url: shareBase, label: filterName({ kind: 'all' }, nameOf) };
    if (mode !== 'browse') return everything;
    switch (filter.kind) {
      case 'mine': return personLink(data.me.id);
      case 'reviewer': return personLink(filter.id);
      case 'any': return { url: `${shareBase}?show=all&shared=1`, label: filterName(filter, nameOf) };
      case 'final': return { url: `${shareBase}?show=final&shared=1`, label: filterName(filter, nameOf) };
      default: return everything;
    }
  })();

  /** Owner: whose selects a view-only link would show for the current view, if any ('final' = Final selects). */
  const viewKey: string | null = mode !== 'browse' ? null
    : filter.kind === 'mine' ? data.me.id
      : filter.kind === 'reviewer' ? filter.id
        : filter.kind === 'any' ? 'all' : filter.kind === 'final' ? 'final' : null;

  /** Shows a project setting at once and saves it; if that fails, says so and puts it back. */
  const saveSetting = async (to: Partial<GalleryData['project']>, before: Partial<GalleryData['project']>) => {
    const show = (x: Partial<GalleryData['project']>) => setData((d) => d && { ...d, project: { ...d.project, ...x } });
    show(to);
    const ok = await attempt('save that setting', () => api(`/api/admin/projects/${data.project.id}/settings`, {
      method: 'POST', body: JSON.stringify(to),
    }));
    if (!ok) show(before);
    return ok;
  };
  /** The view-only link for these selects: the one there is, or a new one in its place. */
  const getViewLink = (key: string, rotate = false) => attempt('make the link', async () => {
    const r = await api<{ token: string }>(`/api/admin/projects/${data.project.id}/view-link`, {
      method: 'POST', body: JSON.stringify({ reviewerId: key === 'all' ? null : key, rotate }),
    });
    setViewTokens((t) => ({ ...t, [key]: r.token }));
  });

  return (
    <Sheet title="Share & export"
      sub={mode === 'browse' ? <>For what you're viewing now: <strong>{viewLabel}</strong></> : null}
      onClose={onClose}>
      <div className="sheet-body">
        {data.project.slug && (
          <>
            <h3>Reviewer link · opens on {shareTarget?.label}</h3>
            <p className="meta">They can look, heart, leave notes and build Final selects.</p>
            <CopyLink url={shareTarget?.url ?? `${location.origin}/p/${data.project.slug}`} />
            {shareTarget?.hiddenPerson && (
              <p className="meta export-note">
                This person is hidden from reviewers, so the link opens on all photos.
              </p>
            )}
          </>
        )}
        {viewKey && (
          <>
            <h3>View-only link · {shareTarget?.label}</h3>
            <p className="meta">{viewKey === 'final'
              ? 'For a client: only the photos in Final selects, as they are whenever it\'s opened. They can\'t see who selected what, or anything else in the project.'
              : 'Opens on these, but the whole project and everyone\'s selects can be browsed too. Nothing can be changed.'}</p>
            {viewTokens[viewKey] ? (
              <>
                <CopyLink url={`${location.origin}/v/${viewTokens[viewKey]}`} />
                <p className="meta export-note">
                  <button className="text-btn" onClick={() => {
                    if (window.confirm('Replace this view-only link? The current one stops working for everyone who has it.')) void getViewLink(viewKey, true);
                  }}>Replace link</button>
                </p>
              </>
            ) : (
              <button className="ghost"
                onClick={() => void getViewLink(viewKey)}>
                Get view-only link
              </button>
            )}
          </>
        )}
        {images.length > 0 && casting && (
          <>
            <h3>Shortlist · {exportLabel} ({num(exportCount)})</h3>
            <div className="export-row">
              <a href={exportHref('csv')} download onClick={exportClick('csv')} aria-disabled={exportCount === 0}>
                Download shortlist
              </a>
            </div>
            <p className="meta export-more">
              <a href={exportHref('txt')} download onClick={exportClick('txt')} aria-disabled={exportCount === 0}>Names only</a>
            </p>
            <p className="meta export-note">Opens in Numbers or Excel: name, agency, portfolio, status and who selected them.</p>
          </>
        )}
        {images.length > 0 && !casting && (
          <>
            <h3>Capture One · {exportLabel} ({num(exportCount)})</h3>
            <div className="export-row">
              <a href={exportHref('csv')} download aria-disabled={exportCount === 0}>
                Send to Capture One
              </a>
            </div>
            <p className="meta export-more">
              <a href={exportHref('txt')} download aria-disabled={exportCount === 0}>Filenames only</a>
              {' · '}
              <button className="text-btn" aria-expanded={c1Help} onClick={() => setC1Help((v) => !v)}>
                {c1Help ? 'Hide script setup' : 'Get the script'}
              </button>
            </p>
            {!c1Help && <p className="meta export-note">Downloads a file. Open it in Capture One with Scripts → Import Review Selects.</p>}
            {c1Help && (
              <div className="meta c1-help">
                <p>Once per computer:</p>
                <ol>
                  <li>
                    <a href="/capture-one/import-review-selects.scpt" download="Import Review Selects.scpt">
                      Download the script
                    </a>
                  </li>
                  <li>In Capture One, choose Scripts → Open Scripts Folder and drag it in</li>
                  <li>Choose Scripts → Update Scripts Menu</li>
                </ol>
                <p>Then each time: Send to Capture One here, and in Capture One choose
                  Scripts → Import Review Selects and pick the file you just downloaded.</p>
              </div>
            )}
          </>
        )}

        {hasNotes && (
          <>
            <h3>
              Retouch sheet · {sheetCount} {sheetCount === 1 ? 'photo' : 'photos'}
            </h3>
            <div className="export-row">
              <button className="export-btn" disabled={sheetCount === 0 || busy}
                onClick={() => { onClose(); startSheet('pdf'); }}>PDF</button>
              <button className="export-btn" disabled={sheetCount === 0 || busy}
                onClick={() => { onClose(); startSheet('zip'); }}>Marked JPEGs</button>
            </div>
            <p className="meta export-note">PDF: a page per photo, its notes beside it. Marked JPEGs: marks drawn on, notes in a text file.</p>
            <label className="radio setting">
              <input type="checkbox" checked={sheetResolved} onChange={(e) => setSheetResolved(e.target.checked)} />
              <span>Include resolved notes</span>
            </label>
          </>
        )}

        {downloadButton && (
          <>
            <h3>Photos</h3>
            {downloadButton}
          </>
        )}
        <button className="ghost settings-toggle" aria-expanded={settingsOpen}
          onClick={() => setSettingsOpen((v) => !v)}>
          {settingsOpen ? 'Hide project settings' : 'Project settings'}
        </button>
        {settingsOpen && <div className="settings-panel">
          {data.project.slug && (
            <LinkAccess<{ slug: string; hasPassword: boolean }>
              path={`/api/admin/projects/${data.project.id}/share`}
              hasPassword={!!data.project.hasPassword}
              note={data.project.hasPassword ? 'The reviewer link asks for a password.' : 'The reviewer link has no password: anyone with it can view.'}
              onSaved={(s) => setData((d) => d && { ...d, project: { ...d.project, ...s } })}
            />
          )}
          <label className="radio setting">
            <input
              type="checkbox"
              checked={data.project.allowDownloads}
              onChange={(e) => void saveSetting({ allowDownloads: e.target.checked }, { allowDownloads: !e.target.checked })}
            />
            <span>Reviewers can download</span>
          </label>
          <label className="radio setting">
            <input
              type="checkbox"
              checked={casting}
              onChange={async (e) => {
                if (await saveSetting({ kind: e.target.checked ? 'casting' : 'shoot' }, { kind: data.project.kind })) void loadGallery();
              }}
            />
            <span>Casting project<small>Names under photos, portfolio links, a brief and a shortlist to download</small></span>
          </label>

          <button
            className="ghost"
            onClick={async () => {
              const archived = !data.project.archived;
              if (!confirmArchive(data.project.name, archived) || !(await saveArchived(data.project, archived))) return;
              if (archived) onBack?.();
              else setData((d) => d && { ...d, project: { ...d.project, archived } });
            }}
          >
            {data.project.archived ? 'Move back to Projects' : 'Archive project'}
          </button>
          {!data.project.archived && <p className="meta setting-note">Takes it off your project list. Its links keep working.</p>}

          <button
            className="ghost danger"
            onClick={async () => {
              const others = reviewers.filter((r) => !r.isMe).length;
              const emptied = [...new Set(Object.values(data.followed ?? {}).flat())];
              const picks = Object.values(selectedBy).reduce((n, ids) => n + ids.length, 0);
              // Two steps: say exactly what goes, then make them type it.
              const first = window.confirm(
                `Reset "${data.project.name}"?\n\n` +
                `• ${picks} ${picks === 1 ? 'select' : 'selects'} will be cleared, including yours\n` +
                `• Final selects (${images.filter((i) => i.final).length}) will be emptied\n` +
                `• ${others} ${others === 1 ? 'reviewer' : 'reviewers'} will be removed (you stay), with their notes\n\n` +
                `Photos, albums, your notes, client links and settings are kept. This cannot be undone.` +
                (emptied.length ? `\n\nClient pages that follow someone's selects will be left empty: ${emptied.join(', ')}.` : ''),
              );
              if (!first) return;
              const typed = window.prompt('To confirm, type RESET');
              if (typed?.trim().toUpperCase() !== 'RESET') return;
              if (!(await attempt('reset it', () => api(`/api/admin/projects/${data.project.id}/reset`, {
                method: 'POST', body: JSON.stringify({ confirm: 'RESET' }),
              })))) return;
              setFilter({ kind: 'all' });
              void loadGallery();
            }}
          >
            Reset selects &amp; reviewers
          </button>

          <button
            className="ghost danger"
            onClick={async () => {
              if (await deleteProject({
                ...data.project, albums: data.albums.length, photos: images.length, archived: !!data.project.archived,
              })) onBack?.();
            }}
          >
            Delete project
          </button>
        </div>}
      </div>
    </Sheet>
  );
}
