import { useState } from 'react';
import { api } from './api';
import CopyLink from './CopyLink';
import LinkAccess from './LinkAccess';

export interface ShareState {
  shareToken?: string | null;
  hasPassword?: boolean;
}

/**
 * A client link shows one album and nothing else. The token is minted on first
 * share and kept, so a link already sent keeps working through password
 * changes, until the owner replaces it.
 */
export default function SharePanel({
  albumId,
  state,
  projectHasPassword,
  onSaved,
}: {
  albumId: string;
  state: ShareState;
  projectHasPassword: boolean;
  onSaved: (s: ShareState) => void;
}) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = `/api/admin/albums/${albumId}/share`;

  async function create() {
    setBusy(true);
    setError('');
    try {
      onSaved(await api<ShareState>(path, { method: 'POST', body: JSON.stringify(pw.trim() ? { password: pw.trim() } : {}) }));
    } catch (err) {
      setError(`Couldn't save: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="share-panel" onClick={(e) => e.stopPropagation()}>
      {error && <p className="err" style={{ marginTop: 0 }}>{error}</p>}
      {state.shareToken ? (
        <>
          <CopyLink url={`${location.origin}/a/${state.shareToken}`} />
          <LinkAccess<ShareState> path={path} hasPassword={!!state.hasPassword} onSaved={onSaved}
            note={state.hasPassword ? 'Protected with its own password.'
              : projectHasPassword ? 'No album password — uses the project password.'
                : 'No password — anyone with the link can view.'} />
        </>
      ) : (
        <>
          <p className="meta" style={{ margin: '0 0 12px' }}>
            A client link shows only this album. They can't see or reach anything else in the project.
          </p>
          <div className="share-row">
            <input type="text" placeholder="Password (optional)" value={pw} onChange={(e) => setPw(e.target.value)} />
            <button disabled={busy} onClick={() => void create()}>Create client link</button>
          </div>
        </>
      )}
    </div>
  );
}
