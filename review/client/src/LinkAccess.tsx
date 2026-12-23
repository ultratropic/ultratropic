import { useState } from 'react';
import { api } from './api';

/**
 * Who can get in by a link: its password, and replacing it. For the project's
 * reviewer link and for an album's client link alike. Setting a password or
 * replacing the link also signs out everyone already in.
 */
export default function LinkAccess<T>({ path, hasPassword, note, onSaved }: {
  /** Where changes are sent. */
  path: string;
  hasPassword: boolean;
  /** How it's protected now. */
  note: string;
  onSaved: (res: T) => void;
}) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState('');

  async function save(change: { password?: string | null; rotate?: boolean }, done: string) {
    setBusy(true);
    setError('');
    setSaved('');
    try {
      const res = await api<T>(path, { method: 'POST', body: JSON.stringify(change) });
      setPw('');
      setSaved(done);
      onSaved(res);
    } catch (err) {
      setError(`Couldn't save: ${err instanceof TypeError ? 'check your connection and try again' : (err as Error).message}.`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="link-access">
      <p className="meta">{note}</p>
      <form className="share-row" onSubmit={(e) => {
        e.preventDefault();
        if (pw.trim()) void save({ password: pw.trim() }, 'Password saved. Everyone has to enter it to get back in.');
      }}>
        <input type="text" aria-label={hasPassword ? 'New password' : 'Password'} maxLength={200} autoComplete="off"
          placeholder={hasPassword ? 'New password' : 'Add a password'} value={pw} onChange={(e) => setPw(e.target.value)} />
        <button className="ghost" disabled={busy || !pw.trim()}>{hasPassword ? 'Change' : 'Set'}</button>
        {hasPassword && (
          <button type="button" className="ghost" disabled={busy} onClick={() => void save({ password: null }, 'Password removed.')}>Remove</button>
        )}
      </form>
      {pw.trim() && <p className="meta">Everyone already in will have to enter it. Their selects and notes are kept.</p>}
      {saved && <p className="meta" role="status">{saved}</p>}
      {error && <p className="err" role="alert">{error}</p>}
      <p className="meta">
        Link went somewhere it shouldn't?{' '}
        <button type="button" className="text-btn" disabled={busy} onClick={() => {
          if (window.confirm('Replace this link? The current one stops working for everyone, including people already in. Send the new link to whoever should keep access. Their selects and notes are kept.')) {
            void save({ rotate: true }, 'Link replaced. Send the new one to whoever should keep access.');
          }
        }}>Replace link</button>
      </p>
    </div>
  );
}
