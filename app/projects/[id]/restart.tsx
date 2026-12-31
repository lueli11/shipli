import type { ReactNode } from 'react';
import { restartAction } from '../../actions.ts';
import { getT } from '../../i18n.ts';
import { Submit } from '../../submit.tsx';

/** Neustart ohne Build, in Reitern, deren Einstellungen erst ab dem nächsten Deploy wirken. children: was er anwendet und was nicht. */
export async function Restart({ project, tab, children }: { project: { id: number; url: string | null; stopped: boolean }; tab: 'env' | 'ordner'; children: ReactNode }) {
  const t = await getT();
  // noch nie erfolgreich deployt: es gibt kein Image
  if (!project.url) return null;
  return (
    <form action={restartAction} className="mt-6 space-y-3 border-t-2 border-line pt-4">
      <input type="hidden" name="projectId" value={project.id} />
      <input type="hidden" name="tab" value={tab} />
      <div className="text-sm text-muted">{children}</div>
      {project.stopped && <p className="text-sm text-muted">{t('Das Projekt ist gestoppt, der Neustart startet es wieder.')}</p>}
      <Submit className="btn" busy={t('Startet …')}>{t('Ohne Build neu starten')}</Submit>
    </form>
  );
}
