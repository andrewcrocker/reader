import { useEffect, useState } from 'react';
import { hasLibrary, moveLink } from '../app/move';
import { Icon } from '../ui/Icon';

/**
 * Shown at an address Reader moved away from (SPEC §10b). With nothing here, it goes straight to the
 * new address, keeping any invite or link it was opened with. With a library, one tap carries it over.
 */
export function Moving({ to }: { to: string }) {
  const [state, setState] = useState<'checking' | 'ready' | 'moving' | 'failed'>('checking');
  const host = new URL(to).host;

  useEffect(() => {
    void hasLibrary().then((has) => {
      if (has) setState('ready');
      else location.replace(to + location.pathname + location.search + location.hash);
    });
  }, [to]);

  const move = async () => {
    setState('moving');
    try {
      location.assign((await moveLink(to)).url);
    } catch {
      setState('failed');
    }
  };

  if (state === 'checking') return <div className="app" />;
  return (
    <div className="app">
      <div className="empty invite-needed" role="alert">
        <div className="empty-icon">
          <Icon name="external" size={36} />
        </div>
        <h2>Reader has moved</h2>
        <p>
          Reader now lives at <strong>{host}</strong>. Bring your queue, saved articles and subscriptions with you in one tap. Audio downloads again as you listen.
        </p>
        <button className="btn primary large block" style={{ marginTop: 24 }} disabled={state === 'moving'} onClick={() => void move()}>
          {state === 'moving' ? 'Moving…' : 'Move my library'}
        </button>
        <p>{state === 'failed' ? 'That didn’t work. Try again.' : 'Then add the new Reader to your Home Screen and delete this one.'}</p>
      </div>
    </div>
  );
}
