'use client';

import { useEffect, useState } from 'react';
import type { UpdateRun } from '../../../src/update.ts';
import { useT } from '../../lang.tsx';

type Run = Pick<UpdateRun, 'id' | 'status' | 'version' | 'log' | 'stalled'>;

/** Das laufende Update. Shipli startet dabei neu: eine Anfrage darf scheitern, die nächste klappt wieder. */
export function UpdateLive({ initial }: { initial: Run }) {
  const t = useT();
  const [run, setRun] = useState(initial);
  const [lost, setLost] = useState(false);

  useEffect(() => {
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/update', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(String(res.status));
        const next = await res.json() as Run;
        setLost(false);
        // ganz neu laden: danach kommt die Seite von der neuen Version
        if (next.id !== initial.id || next.status === 'done' || next.status === 'failed') location.reload();
        else setRun(next);
      } catch {
        setLost(true);
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [initial.id]);

  return (
    <div className="grid gap-3">
      <p className="font-bold" role="status">
        {run.status === 'waiting' ? t('Wartet auf den Rechner mit dem Installer, höchstens eine Minute …') : run.version ? t('Update auf {0} läuft …', run.version) : t('Das Update startet …')}
      </p>
      <p className="text-sm text-muted">{t('Du kannst die Seite schliessen. Laufende Apps merken nichts davon, Shipli selbst startet kurz neu.')}</p>
      {lost && <p className="text-sm" role="status">{t('Shipli antwortet gerade nicht, vermutlich startet es neu. Die Seite versucht es weiter.')}</p>}
      {run.stalled && !lost && <p className="notice-warn" role="alert">{t('Seit fünf Minuten kommt nichts mehr. Sieh auf dem Rechner mit dem Installer nach: {0}', '~/.config/shipli/update.log')}</p>}
      {run.log && <pre className="log flex flex-col-reverse"><span>{run.log}</span></pre>}
    </div>
  );
}
