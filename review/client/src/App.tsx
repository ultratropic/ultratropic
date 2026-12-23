import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, passwordError, type Project } from './api';
import Gallery from './Gallery';
import Logo from './Logo';
import { Cover } from './Photo';
import { brand } from './brand';
import { copyLink, num } from './ui';
import Sheet from './Sheet';

/** No password, a link by email: everyone on the public product, and the internal deployment's other admins. */
function EmailLogin({ onBack }: { onBack?: () => void }) {
  const [email, setEmail] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api('/api/auth/start', { method: 'POST', body: JSON.stringify({ email }) });
      setSent(true);
    } catch (error) {
      setErr(error instanceof ApiError ? error.message : 'Something went wrong. Try again.');
    }
    setBusy(false);
  }

  return (
    <div className="wrap" style={{ maxWidth: 340 }}>
      <Logo width={150} style={{ marginBottom: 14 }} />
      {sent ? (
        <>
          <p className="sub">Check your email</p>
          <p>We sent a sign-in link to <strong>{email}</strong>. It works once, for 20 minutes.</p>
          <button className="ghost" onClick={() => setSent(false)}>Use a different address</button>
        </>
      ) : (
        <>
          <p className="sub">{onBack ? 'Review · Admin' : 'Sign in or create an account'}</p>
          <form onSubmit={submit}>
            <div className="field">
              <label htmlFor="em">Email</label>
              <input id="em" type="email" autoComplete="email" value={email} autoFocus
                onChange={(e) => setEmail(e.target.value)} />
            </div>
            <button disabled={busy || !email.trim()}>{busy ? 'Sending…' : 'Email me a sign-in link'}</button>
            {err && <p className="err">{err}</p>}
          </form>
          {onBack && <p><button className="text-btn" onClick={onBack}>Sign in with the password instead</button></p>}
        </>
      )}
    </div>
  );
}

function Login({ onDone }: { onDone: () => void }) {
  const [byEmail, setByEmail] = useState(false);
  if (brand.mode === 'public') return <EmailLogin />;
  if (byEmail) return <EmailLogin onBack={() => setByEmail(false)} />;
  return <PasswordLogin onDone={onDone} onEmail={() => setByEmail(true)} />;
}

function PasswordLogin({ onDone, onEmail }: { onDone: () => void; onEmail: () => void }) {
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password }) });
      onDone();
    } catch (error) {
      setErr(passwordError(error));
      setBusy(false);
    }
  }

  return (
    <div className="wrap" style={{ maxWidth: 340 }}>
      <Logo width={150} style={{ marginBottom: 14 }} />
      <p className="sub">Review · Admin</p>
      <form onSubmit={submit}>
        <div className="field">
          <label htmlFor="pw">Password</label>
          <input id="pw" type="password" value={password} autoFocus
            onChange={(e) => setPassword(e.target.value)} />
        </div>
        <button disabled={busy || !password}>{busy ? 'Checking…' : 'Sign in'}</button>
        {err && <p className="err">{err}</p>}
      </form>
      <p><button className="text-btn" onClick={onEmail}>Sign in with your email instead</button></p>
    </div>
  );
}

function NewProject({ onCreated }: { onCreated: (p: { id: string }) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr('');
    try {
      const created = await api<{ id: string }>('/api/admin/projects', {
        method: 'POST',
        body: JSON.stringify({ name, password: password || undefined }),
      });
      setName(''); setPassword(''); setOpen(false);
      onCreated(created);
    } catch (error) {
      setErr(error instanceof ApiError ? `Couldn't create it: ${error.message}.` : "Couldn't create it. Check your connection and try again.");
    }
    setBusy(false);
  }

  const close = () => { if (!busy) { setOpen(false); setErr(''); } };
  return (
    <>
      <button className="new-project" aria-haspopup="dialog" onClick={() => setOpen(true)}>Create project</button>
      {open && (
        <Sheet title="Create project" onClose={close}>
          <form className="sheet-body details-form" onSubmit={create}>
            <label>
              <span>Project name</span>
              <input type="text" value={name} autoFocus maxLength={120} autoComplete="off" onChange={(e) => setName(e.target.value)} />
            </label>
            <label>
              <span>Password for reviewers (optional)</span>
              <input type="text" value={password} autoComplete="off" onChange={(e) => setPassword(e.target.value)} />
            </label>
            {err && <p className="form-error" role="alert">{err}</p>}
            <div className="form-actions">
              <button type="button" className="ghost" disabled={busy} onClick={close}>Cancel</button>
              <button type="submit" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create'}</button>
            </div>
          </form>
        </Sheet>
      )}
    </>
  );
}

/** The open project lives in the URL (/projects/<id>), so a refresh or the back button keeps you there. */
type Layout = 'list' | 'grid';
const LAYOUT_KEY = 'review-project-layout';
function savedLayout(): Layout {
  try {
    return localStorage.getItem(LAYOUT_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

const projectFromPath = () => location.pathname.match(/^\/projects\/([A-Za-z0-9]+)/)?.[1] ?? null;
/** The project list (/) or the Archive (/?archive). */
const archiveFromUrl = () => new URLSearchParams(location.search).has('archive');

export default function App() {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [offline, setOffline] = useState(false);
  /** Null until the list has loaded: not the same as having no projects. */
  const [loaded, setLoaded] = useState<Project[] | null>(null);
  const projects = loaded ?? [];
  const setProjects = (change: (list: Project[]) => Project[]) => setLoaded((list) => list && change(list));
  const [viewing, setViewingState] = useState<string | null>(projectFromPath);
  const [archive, setArchiveState] = useState(archiveFromUrl);
  const archiveRef = useRef(archive);
  /** Which project's ⋯ menu is open, and which link was just copied. */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!menuFor) return;
    const onDown = (e: Event) => {
      if (!(e.target as HTMLElement | null)?.closest?.('.album-menu')) setMenuFor(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuFor(null); };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); window.removeEventListener('keydown', onKey); };
  }, [menuFor]);
  archiveRef.current = archive;
  const listPath = (a: boolean) => (a ? '/?archive' : '/');
  const showArchive = (a: boolean) => {
    if (location.pathname + location.search !== listPath(a)) history.pushState(null, '', listPath(a));
    setArchiveState(a);
  };
  const [layout, setLayout] = useState<Layout>(savedLayout);
  const chooseLayout = (l: Layout) => {
    setLayout(l);
    try { localStorage.setItem(LAYOUT_KEY, l); } catch { /* private mode: just don't remember */ }
  };

  const setViewing = useCallback((id: string | null) => {
    // Back from a project returns to the list it was opened from.
    const path = id ? `/projects/${id}` : listPath(archiveRef.current);
    if (location.pathname + location.search !== path) history.pushState(null, '', path);
    setViewingState(id);
  }, []);

  useEffect(() => {
    const onPop = () => { setViewingState(projectFromPath()); setArchiveState(archiveFromUrl()); };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const load = useCallback(async () => {
    const { projects } = await api<{ projects: Project[] }>('/api/admin/projects');
    setLoaded(projects);
  }, []);

  useEffect(() => {
    void start();
  }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Signed out shows the sign-in page; a dropped connection says so instead. */
  async function start() {
    setOffline(false);
    try {
      if (!authed) await api('/api/admin/me');
      setAuthed(true);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setAuthed(false);
      else setOffline(true);
    }
  }

  if (offline && (!authed || (!viewing && !loaded))) {
    return (
      <div className="wrap" style={{ maxWidth: 380 }}>
        <Logo width={150} style={{ marginBottom: 44 }} />
        <h1>Couldn't load your projects</h1>
        <p className="sub">Check your connection and try again.</p>
        <button onClick={() => void start()}>Try again</button>
      </div>
    );
  }
  if (authed === null) return <div className="wrap"><p className="sub loading">Loading…</p></div>;
  if (!authed) return <Login onDone={() => { setAuthed(true); void start(); }} />;

  // A project opens straight into its gallery; there is nothing useful in between.
  if (viewing) {
    return (
      <Gallery
        base={`/api/admin/projects/${viewing}`}
        admin
        onBack={() => { setViewing(null); void start(); }}
      />
    );
  }

  // Plain click opens in place; cmd/ctrl-click still opens a new tab, since
  // these are real links to /projects/<id>.
  const open = (e: React.MouseEvent, id: string) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    setViewing(id);
  };
  /** Moves a project into Archive, or back, once confirmed. Optimistic; a failure puts it back. */
  const setArchived = async (p: Project, archived: boolean) => {
    const ok = window.confirm(archived
      ? `Archive "${p.name}"?\n\nIt moves off your project list into Archive. Its links keep working, and nothing in it changes. You can restore it any time.`
      : `Restore "${p.name}" to your project list?`);
    if (!ok) return;
    const was = p.archived_at;
    setProjects((list) => list.map((x) => (x.id === p.id ? { ...x, archived_at: archived ? Date.now() : null } : x)));
    try {
      await api(`/api/admin/projects/${p.id}/settings`, { method: 'POST', body: JSON.stringify({ archived }) });
    } catch (err) {
      setProjects((list) => list.map((x) => (x.id === p.id ? { ...x, archived_at: was } : x)));
      window.alert(`Couldn't ${archived ? 'archive' : 'restore'} "${p.name}": ${(err as Error).message}`);
    }
  };
  /** Deletes a project for good: says exactly what goes, then asks for DELETE to be typed. */
  const deleteProject = async (p: Project) => {
    const ok = window.confirm(
      `Delete "${p.name}"?\n\n${p.album_count} ${p.album_count === 1 ? 'album' : 'albums'} and ${num(p.image_count)} images will be permanently removed, ` +
      `along with every select, note and reviewer, and its links stop working. This cannot be undone.` +
      (archive ? '' : '\n\nTo keep it out of the way instead, choose Archive.'),
    );
    if (!ok) return;
    if (window.prompt(`To delete "${p.name}", type DELETE`)?.trim().toUpperCase() !== 'DELETE') return;
    try {
      await api(`/api/admin/projects/${p.id}`, { method: 'DELETE' });
      setProjects((list) => list.filter((x) => x.id !== p.id));
    } catch (err) {
      window.alert(`Couldn't delete "${p.name}": ${(err as Error).message}`);
    }
  };
  const archivedCount = projects.filter((p) => p.archived_at).length;
  const shown = projects.filter((p) => (archive ? !!p.archived_at : !p.archived_at));
  /** A project's ⋯: copy the reviewer link, archive or restore, delete. */
  const projectMenu = (p: Project, className: string) => (
    <span className={`album-menu ${className}${menuFor === p.id ? ' open' : ''}`}>
      <button
        className="text-btn album-menu-btn"
        aria-label={`${p.name}: share, archive or delete`}
        aria-haspopup="menu"
        aria-expanded={menuFor === p.id}
        onClick={() => setMenuFor(menuFor === p.id ? null : p.id)}
      >
        ⋯
      </button>
      {menuFor === p.id && (
        <span className="album-menu-list" role="menu">
          {p.slug && (
            <button role="menuitem" title="The link reviewers open: every album" onClick={async () => {
              if (!(await copyLink(`${location.origin}/p/${p.slug}`))) return;
              setCopied(p.id);
              setTimeout(() => {
                setCopied((c) => (c === p.id ? null : c));
                setMenuFor((m) => (m === p.id ? null : m));
              }, 900);
            }}>
              {copied === p.id ? 'Copied' : 'Copy link'}
            </button>
          )}
          <button role="menuitem" onClick={() => { setMenuFor(null); void setArchived(p, !p.archived_at); }}>
            {p.archived_at ? 'Restore to Projects' : 'Archive'}
          </button>
          <button role="menuitem" className="danger" onClick={() => { setMenuFor(null); void deleteProject(p); }}>
            Delete project
          </button>
        </span>
      )}
    </span>
  );

  const meta = (p: Project) => (
    <>
      {p.album_count} {p.album_count === 1 ? 'album' : 'albums'} · {num(p.image_count)} images
      {p.selected_count > 0 && ` · ${num(p.selected_count)} selected`}
    </>
  );

  return (
    <div className="wrap dash">
      <div className="dash-head">
        <div>
          <Logo width={150} style={{ marginBottom: 14 }} />
          <p className="sub dash-tabs" style={{ margin: 0 }}>
            {brand.mode === 'public' ? null : <span>Review · </span>}
            <button className={`text-btn${archive ? '' : ' on'}`} aria-pressed={!archive} onClick={() => showArchive(false)}>
              Projects
            </button>
            {(archivedCount > 0 || archive) && (
              <>
                <span> · </span>
                <button className={`text-btn${archive ? ' on' : ''}`} aria-pressed={archive} onClick={() => showArchive(true)}>
                  Archive{archivedCount > 0 ? ` (${archivedCount})` : ''}
                </button>
              </>
            )}
          </p>
        </div>
        <div className="dash-tools">
        {shown.length > 0 && (
          <div className="view-toggle" role="group" aria-label="Layout">
            <button className={layout === 'list' ? 'on' : ''} aria-pressed={layout === 'list'}
              aria-label="List view" title="List view" onClick={() => chooseLayout('list')}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <rect x="2" y="3" width="12" height="2" rx="1" />
                <rect x="2" y="7" width="12" height="2" rx="1" />
                <rect x="2" y="11" width="12" height="2" rx="1" />
              </svg>
            </button>
            <button className={layout === 'grid' ? 'on' : ''} aria-pressed={layout === 'grid'}
              aria-label="Grid view" title="Grid view" onClick={() => chooseLayout('grid')}>
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <rect x="2" y="2" width="5" height="5" rx="1" />
                <rect x="9" y="2" width="5" height="5" rx="1" />
                <rect x="2" y="9" width="5" height="5" rx="1" />
                <rect x="9" y="9" width="5" height="5" rx="1" />
              </svg>
            </button>
          </div>
        )}
        {!archive && <NewProject onCreated={(p) => { archiveRef.current = false; setViewing(p.id); }} />}
        </div>
      </div>

      {offline && loaded && (
        <p className="notice" role="alert">
          Couldn't refresh the list. Check your connection.{' '}
          <button className="text-btn" onClick={() => void start()}>Try again</button>
        </p>
      )}
      {!loaded && <p className="sub loading" style={{ marginTop: 24 }}>Loading…</p>}

      {layout === 'list' && shown.length > 0 && (
        <div className="rows">
          {shown.map((p) => (
            <div className="row row-item" key={p.id}>
              <a className="row-link" href={`/projects/${p.id}`} onClick={(e) => open(e, p.id)}>
                <span className="row-thumb">
                  {p.cover_thumb && <Cover thumb={p.cover_thumb} />}
                </span>
                <span className="row-name">{p.name}</span>
                <span className="meta">{meta(p)}</span>
              </a>
              {projectMenu(p, 'row-action')}
            </div>
          ))}
        </div>
      )}

      {layout === 'grid' && (
        <div className="cards">
          {shown.map((p) => (
            <div className="card-wrap" key={p.id}>
              <a className="card" href={`/projects/${p.id}`} onClick={(e) => open(e, p.id)}>
                <span className="card-cover">
                  {p.cover_thumb
                    ? <Cover thumb={p.cover_thumb} />
                    : <span className="meta">No photos yet</span>}
                </span>
                <span className="card-name">{p.name}</span>
                <span className="meta">{meta(p)}</span>
              </a>
              {projectMenu(p, 'card-action')}
            </div>
          ))}
        </div>
      )}

      {loaded && shown.length === 0 && (
        <p className="sub" style={{ marginTop: 24 }}>
          {archive ? 'Nothing archived.' : archivedCount > 0 ? 'No active projects. Older ones are in Archive.' : 'Nothing yet.'}
        </p>
      )}
    </div>
  );
}
