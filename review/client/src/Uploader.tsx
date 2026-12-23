import { useEffect, useMemo, useRef, useState } from 'react';
import { albumNames, type Found } from './folders';
import { existingNames, uploadFiles, type Progress, type UploadFile } from './uploadPipeline';
import { detectSplits, albumFor, type SplitOption } from './split';
import { expandZip } from './zip';
import { num } from './ui';
import { isJunk, isPhoto, rawMatch, MAYBE_UNSUPPORTED, extOf } from '../../shared/names';

const isZip = (name: string) => /\.zip$/i.test(name);

const fromFile = (file: File, dirs: string[], root: number): Found => ({ name: file.name, dirs, root, load: () => file.arrayBuffer() });

/** Files from a picker. A folder pick carries each file's path. */
async function fromPicked(list: FileList): Promise<Found[]> {
  const out: Found[] = [];
  for (const [n, f] of [...list].entries()) {
    const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
    if (isJunk(rel)) continue;
    const dirs = rel.split('/').slice(0, -1);
    if (isZip(f.name)) out.push(...(await expandZip(f, dirs, dirs.length ? 0 : n + 1)));
    else if (isPhoto(f.name)) out.push(fromFile(f, dirs, 0));
  }
  return out;
}

function readAllEntries(dir: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  // readEntries returns at most ~100 entries per call; it must be called until it
  // comes back empty, or large folders silently lose most of their files.
  const reader = dir.createReader();
  const all: FileSystemEntry[] = [];
  return new Promise((resolve, reject) => {
    const next = () =>
      reader.readEntries((batch) => {
        if (!batch.length) resolve(all);
        else { all.push(...batch); next(); }
      }, reject);
    next();
  });
}

async function walk(entry: FileSystemEntry, above: string[], root: number, out: Found[]): Promise<void> {
  if (entry.isDirectory) {
    for (const child of await readAllEntries(entry as FileSystemDirectoryEntry)) {
      await walk(child, [...above, entry.name], root, out);
    }
    return;
  }
  if (isJunk(entry.fullPath)) return;
  const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
  if (isZip(file.name)) out.push(...(await expandZip(file, above, root)));
  else if (isPhoto(file.name)) out.push(fromFile(file, above, root));
}

export default function Uploader({
  projectId,
  projectName,
  previewEdge,
  onDone,
  onProgress,
}: {
  projectId: string;
  projectName: string;
  previewEdge: number;
  /** Called when a run ends, with how many files didn't make it, and whether it was stopped. */
  onDone: (missing: number, stopped: boolean) => void;
  /** How the run is going, for the page to show while this panel is out of sight. */
  onProgress?: (p: Progress | null) => void;
}) {
  const [staged, setStaged] = useState<UploadFile[] | null>(null);
  const [splits, setSplits] = useState<SplitOption[]>([]);
  const [chosen, setChosen] = useState(-1);
  const [existing, setExisting] = useState<Record<string, string>>({});
  const [skipExisting, setSkipExisting] = useState(true);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [over, setOver] = useState(false);
  useEffect(() => { onProgress?.(progress); }, [progress]); // eslint-disable-line react-hooks/exhaustive-deps
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  /** Formats (by extension) this browser turned out not to decode, e.g. HEIC in Chrome. */
  const [unreadable, setUnreadable] = useState<Set<string>>(new Set());
  const [checking, setChecking] = useState(false);
  /** It couldn't be checked whether these photos are here already. */
  const [unchecked, setUnchecked] = useState(false);
  const stop = useRef<AbortController | null>(null);
  const [stopping, setStopping] = useState(false);

  async function stage(found: Found[]) {
    const names = albumNames(found, projectName);
    const files: UploadFile[] = found.map((f, i) => ({ name: f.name, folder: names[i]!, load: f.load }));
    setReading(false);
    if (!files.length) {
      setError('No photos found there.');
      return;
    }
    setError('');
    setStaged(files);
    setUnreadable(new Set());
    void (async () => {
      const samples = new Map<string, UploadFile>();
      for (const f of files) if (MAYBE_UNSUPPORTED.test(f.name) && !samples.has(extOf(f.name))) samples.set(extOf(f.name), f);
      if (!samples.size) return;
      setChecking(true);
      const bad = new Set<string>();
      for (const [ext, f] of samples) {
        try {
          const bitmap = await createImageBitmap(new Blob([await f.load()]));
          bitmap.close();
        } catch {
          bad.add(ext);
        }
      }
      setUnreadable(bad);
      setChecking(false);
    })();
    setSplits(detectSplits(files.map((f) => f.name), files.map((f) => f.folder)));
    setChosen(-1);
    setProgress(null);
    setExisting({});
    setUnchecked(false);
    try {
      setExisting(await existingNames(projectId, files.map((f) => f.name)));
    } catch {
      setUnchecked(true);
    }
  }

  async function onPick(list: FileList | null) {
    if (!list?.length) return;
    setReading(true);
    try {
      await stage(await fromPicked(list));
    } catch (err) {
      setReading(false);
      setError((err as Error).message);
    }
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setOver(false);
    // Entries must be taken synchronously: the browser empties the DataTransfer
    // as soon as this handler returns.
    const entries = [...e.dataTransfer.items]
      .filter((i) => i.kind === 'file')
      .map((i) => i.webkitGetAsEntry?.() ?? null);
    const loose = [...e.dataTransfer.files];
    setReading(true);
    void (async () => {
      try {
        const out: Found[] = [];
        if (entries.some(Boolean)) {
          for (const [n, entry] of entries.entries()) if (entry) await walk(entry, [], n + 1, out);
        } else {
          const dt = new DataTransfer();
          loose.forEach((f) => dt.items.add(f));
          out.push(...(await fromPicked(dt.files)));
        }
        await stage(out);
      } catch (err) {
        setReading(false);
        setError((err as Error).message);
      }
    })();
  }

  const resolved = useMemo(
    () => (staged ?? []).map((f) => ({ ...f, folder: albumFor(f.name, f.folder, chosen) })),
    [staged, chosen],
  );

  /** Two different files in this batch that would resolve to one RAW in Capture One. */
  const rawCollisions = useMemo(() => {
    const byRaw = new Map<string, string[]>();
    for (const f of resolved) {
      const k = rawMatch(f.name).toLowerCase();
      (byRaw.get(k) ?? byRaw.set(k, []).get(k)!).push(`${f.folder} / ${f.name}`);
    }
    return [...byRaw.values()].filter((g) => g.length > 1);
  }, [resolved]);

  const albumSummary = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of resolved) m.set(f.folder, (m.get(f.folder) ?? 0) + 1);
    return [...m.entries()];
  }, [resolved]);

  const alreadyThere = resolved.filter((f) => existing[f.name]);
  const skippedFormats = resolved.filter((f) => unreadable.has(extOf(f.name)));
  const toUpload = resolved
    .filter((f) => !unreadable.has(extOf(f.name)))
    .filter((f) => !skipExisting || !existing[f.name]);

  /** `files` already carry their final album, so a retry lands exactly where the first try aimed. */
  async function begin(files: UploadFile[] = toUpload) {
    const start: Progress = { total: files.length, done: 0, failed: 0, skipped: 0,
      current: 'starting…', phase: 'resizing', errors: [], failedFiles: [], left: [] };
    setProgress(start);
    setStopping(false);
    stop.current = new AbortController();
    let missing = files.length;
    try {
      const end = await uploadFiles(projectId, files, previewEdge, setProgress, stop.current.signal);
      missing = end.failed + end.left.length;
      setStaged(null);
    } catch (err) {
      setProgress((p) => ({
        ...(p ?? start),
        phase: 'done',
        errors: [`upload stopped: ${(err as Error).message}`],
        failedFiles: files,
      }));
    }
    onDone(missing, stop.current.signal.aborted);
  }

  if (progress) {
    const pct = Math.round(((progress.done + progress.failed + progress.skipped) / Math.max(progress.total, 1)) * 100);
    return (
      <div>
        <div className="bar" role="progressbar" aria-label="Upload" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
          <div style={{ width: `${pct}%` }} />
        </div>
        <p className="meta">
          {num(progress.done)} of {num(progress.total - progress.skipped)} uploaded
          {progress.skipped > 0 && ` · ${num(progress.skipped)} already here`}
          {progress.failed > 0 && ` · ${num(progress.failed)} failed`}
          {progress.phase === 'committing' && !stopping && ' · finishing…'}
          {progress.phase === 'done' && progress.left.length > 0 && ` · stopped, ${num(progress.left.length)} not uploaded`}
        </p>
        {progress.phase !== 'done' && (
          <>
            <p className="meta">You can look around the project meanwhile. Keep this tab open until it finishes.</p>
            <button className="ghost" disabled={stopping} onClick={() => { setStopping(true); stop.current?.abort(); }}>
              {stopping ? 'Stopping…' : 'Stop upload'}
            </button>
          </>
        )}
        {progress.phase !== 'done' && progress.current && <p className="mono" style={{ color: 'var(--muted)' }}>{progress.current}</p>}
        {progress.errors.length > 0 && (
          <div style={{ marginTop: 16 }}>
            <label>Why they failed</label>
            <div style={{ maxHeight: 220, overflowY: 'auto' }}>
              {progress.errors.map((e, i) => (
                <p key={i} className="mono err" style={{ margin: '0 0 6px' }}>{e}</p>
              ))}
            </div>
          </div>
        )}
        {progress.phase === 'done' && (
          <div style={{ marginTop: 16 }}>
            {progress.left.length > 0 ? (
              <>
                <button onClick={() => void begin([...progress.left, ...progress.failedFiles])}>
                  Continue · {num(progress.left.length + progress.failedFiles.length)} left
                </button>{' '}
              </>
            ) : progress.failedFiles.length > 0 && (
              <>
                <button onClick={() => void begin(progress.failedFiles)}>
                  Retry {num(progress.failedFiles.length)} failed
                </button>{' '}
              </>
            )}
            <button className="ghost" onClick={() => setProgress(null)}>Add more</button>
          </div>
        )}
      </div>
    );
  }

  if (staged) {
    return (
      <div style={{ borderTop: '1px solid var(--line)', paddingTop: 24, marginTop: 8 }}>
        <p className="sub" style={{ marginBottom: 20 }}>
          {num(staged.length)} {staged.length === 1 ? 'photo' : 'photos'} ready · {num(albumSummary.length)} {albumSummary.length === 1 ? 'album' : 'albums'}
        </p>

        {splits.length > 1 && (
          <div className="field">
            <label>Split into albums</label>
            {splits.map((s) => (
              <label key={s.index} className="radio">
                <input type="radio" name="split" checked={chosen === s.index} onChange={() => setChosen(s.index)} />
                <span>{s.label}</span>
              </label>
            ))}
          </div>
        )}

        {unchecked && (
          <div className="notice">
            <strong>Couldn't check which of these are already here.</strong>{' '}
            Copies in the same album are skipped; copies in another album would be added twice.
          </div>
        )}

        {alreadyThere.length > 0 && (
          <div className="notice">
            <strong>
              {num(alreadyThere.length)} {alreadyThere.length === 1 ? 'has the same filename as a photo' : 'have the same filenames as photos'} already here
            </strong>
            , e.g. {alreadyThere[0]!.name} (in {existing[alreadyThere[0]!.name]}).
            <label className="radio" style={{ marginTop: 10 }}>
              <input type="checkbox" checked={skipExisting} onChange={(e) => setSkipExisting(e.target.checked)} />
              <span>Skip them. Untick if they're different photos.</span>
            </label>
          </div>
        )}

        {skippedFormats.length > 0 && (
          <div className="notice">
            <strong>
              {skippedFormats.length} {[...unreadable].join(' / ')} {skippedFormats.length === 1 ? "file can't" : "files can't"} be read in this browser.
            </strong>{' '}
            {[...unreadable].some((e) => /^(HEIC|HEIF|TIFF?)$/.test(e))
              ? 'Only Safari can open HEIC and TIFF. Upload these from Safari, or export them as JPEG. '
              : 'Try a newer browser, or export them as JPEG. '}
            They'll be skipped; everything else uploads as normal.
          </div>
        )}

        {rawCollisions.length > 0 && (
          <div className="notice">
            <strong>{num(rawCollisions.length)} {rawCollisions.length === 1 ? 'photo has' : 'photos have'} more than one JPEG.</strong>{' '}
            These are different files that point at the same RAW in Capture One:
            {rawCollisions.slice(0, 4).map((g) => (
              <div key={g[0]} className="mono" style={{ marginTop: 6 }}>{g.join('  ·  ')}</div>
            ))}
            {rawCollisions.length > 4 && <div className="meta" style={{ marginTop: 6 }}>…and {rawCollisions.length - 4} more</div>}
            <div className="meta" style={{ marginTop: 8 }}>They'll upload as separate photos and be flagged in exports.</div>
          </div>
        )}

        <div style={{ marginTop: 20 }}>
          <button onClick={() => void begin()} disabled={toUpload.length === 0 || checking}>
            {checking ? 'Checking formats…' : `Upload ${num(toUpload.length)} ${toUpload.length === 1 ? 'photo' : 'photos'}`}
          </button>{' '}
          <button className="ghost" onClick={() => setStaged(null)}>Cancel</button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`drop${over ? ' over' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
    >
      {reading ? (
        <p style={{ margin: 0 }}>Reading files…</p>
      ) : (
        <>
          <p style={{ margin: '0 0 6px', color: 'var(--fg)' }}>Drop folders or a .zip here</p>
          <p style={{ margin: '0 0 18px' }}>Each folder becomes an album.</p>
          <label className="pick">
            Choose folder
            <input type="file" multiple hidden
              // @ts-expect-error non-standard but supported in every target browser
              webkitdirectory="" directory=""
              onChange={(e) => { void onPick(e.target.files); e.target.value = ''; }} />
          </label>
          <label className="pick">
            Choose files or .zip
            <input type="file" multiple hidden accept=".jpg,.jpeg,.png,.webp,.heic,.heif,.tif,.tiff,.avif,.gif,.bmp,.zip,image/*,application/zip"
              onChange={(e) => { void onPick(e.target.files); e.target.value = ''; }} />
          </label>
        </>
      )}
      {error && <p className="err">{error}</p>}
    </div>
  );
}
