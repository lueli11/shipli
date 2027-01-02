'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Status } from '../../status.tsx';
import { showLog } from '../../../src/log-view.ts';
import { translateLog } from '../../../src/i18n.ts';
import { useT } from '../../lang.tsx';

import { addPart, startLiveLogPolling, type LiveLogState } from '../../../src/live-log-poll.ts';

export function LiveLog({ id, initial }: { id: number; initial: LiveLogState }) {
  const t = useT();
  const [polled, setPolled] = useState(initial);
  // ist der Build laut Server fertig, gilt dessen Stand: dann fragt niemand mehr nach, und polled kann veraltet sein
  const state = initial.status === 'building' ? polled : initial;
  const live = useRef(initial); // wie polled, für die nächste Anfrage
  const [connectionLost, setConnectionLost] = useState(false);
  const [debug, setDebug] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const router = useRouter();

  useEffect(() => {
    if (initial.status !== 'building' && !debug) return;
    // Debug braucht das Log einmal von Anfang an, danach reicht auch dafür, was neu ist
    if (debug && live.current.raw === undefined) live.current = { ...live.current, bytes: 0 };
    return startLiveLogPolling(
      (signal) => fetch(`/api/deployments/${id}?after=${live.current.bytes}&mark=${live.current.mark}`, { cache: 'no-store', signal }),
      (part) => {
        live.current = addPart(live.current, part);
        setPolled(live.current);
        if (initial.status === 'building' && part.status !== 'building') router.refresh();
      },
      setConnectionLost,
      debug ? 0 : undefined,
    );
  }, [id, initial.status, router, debug]);

  const { text, hidden } = showLog(state.view);
  const raw = debug ? polled.raw : undefined;
  const shown = translateLog(raw ?? text, t);

  useEffect(() => {
    const el = pre.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [shown]);

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Status status={state.status} deploy />
        {state.url && <a className="link text-sm" href={state.url} target="_blank" rel="noopener">{state.url}</a>}
        <label className="pick ml-auto"><input type="checkbox" checked={debug} onChange={(e) => setDebug(e.target.checked)} /> Debug</label>
      </div>
      {connectionLost && (debug || state.status === 'building') && <p role="status" className="mt-2 text-xs text-muted">{t('Verbindung zum Build-Log unterbrochen.')}</p>}
      <pre className="log" ref={pre} aria-live="polite">{shown || t('Warte auf den Build …')}</pre>
      {debug && raw === undefined && !connectionLost && <p role="status" className="mt-2 text-xs text-muted">{t('Lädt …')}</p>}
      {!debug && hidden > 0 && <p className="mt-2 text-xs text-muted">{hidden} {t('Zeilen ausgeblendet, alles unter „Debug“.')}</p>}
    </>
  );
}
