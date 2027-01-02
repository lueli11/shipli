import { notFound } from 'next/navigation';
import { secondFactor } from '../../../src/auth.ts';
import { updateState } from '../../../src/update.ts';
import { update, version } from '../../../src/version.ts';
import { setAutoUpdateAction, startUpdateAction } from '../../actions.ts';
import { CodeField } from '../../code-field.tsx';
import { CopyButton } from '../../copy-button.tsx';
import { getT } from '../../i18n.ts';
import { PageHead } from '../../page-head.tsx';
import { requireUser } from '../../session.ts';
import { Submit } from '../../submit.tsx';
import { UpdateLive } from './live.tsx';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Updates') };
}

export default async function Update({ searchParams }: { searchParams: Promise<{ error?: string; in?: string }> }) {
  const t = await getT();
  const user = await requireUser();
  if (!user.is_admin) notFound();
  const [next, { ready, auto, run }, q] = [await update(), await updateState(), await searchParams];
  const open = run && (run.status === 'waiting' || run.status === 'running');
  return (
    <main>
      <PageHead icon="projects" color="var(--t-usage)" title={t('Updates')} question={version() ? t('Shipli {0} läuft', version()!) : t('Selbst gebaute Version')} />
      <section id="version" className="card mb-3 grid gap-3 p-4">
        {open ? <UpdateLive key={run.id} initial={run} /> : next ? (
          <>
            <h2 className="font-display text-lg font-extrabold">{t('Shipli {0} ist da', next.tag)}</h2>
            <p><a className="link" href={next.url} target="_blank" rel="noopener">{t('Was ist neu?')}</a></p>
            {!next.small && <p className="notice-warn">{t('Das ist ein grosses Release. Lies zuerst, was sich ändert und ob du danach etwas tun musst.')}</p>}
            <p className="text-sm text-muted">{t('Das Update sichert zuerst die Datenbank und geht zurück, wenn die neue Version nicht startet. Laufende Builds wartet es ab.')}</p>
            {ready ? (
              <form action={startUpdateAction} className="flex flex-wrap items-end gap-3">
                <label className="field min-w-44 flex-1"><span>{t('Dein Passwort')}</span><input name="password" type="password" autoComplete="current-password" required /></label>
                {(await secondFactor(user.id)).on && <CodeField />}
                <Submit className="btn-primary" busy={t('Startet …')}>{t('Jetzt aktualisieren')}</Submit>
              </form>
            ) : (
              <>
                <p>{t('Der Rechner, auf dem du Shipli installiert hast, meldet sich nicht. Der Knopf geht darum gerade nicht. Führe dort diesen Befehl aus:')}</p>
                <div className="flex flex-wrap items-center gap-2"><code className="log min-w-0 flex-1 py-2">shipli update</code><CopyButton text="shipli update" /></div>
              </>
            )}
          </>
        ) : <p>{version() ? t('Keine neuere Version gefunden.') : t('Updates gibt es hier nur für offizielle Releases.')}</p>}
        {q.in === 'version' && q.error && <p className="notice-bad" role="alert">{t(q.error)}</p>}
      </section>
      <section id="automatisch" className="card mb-3 grid gap-3 p-4">
        <h2 className="font-display text-lg font-extrabold">{t('Automatisch aktualisieren')}</h2>
        <form action={setAutoUpdateAction} className="flex flex-wrap items-center gap-x-4 gap-y-3 text-sm">
          <p className="min-w-60 flex-1 text-muted">
            {auto ? t('Eingeschaltet. Kleine Releases (0.5.1 → 0.5.2) kommen innert einer Stunde von selbst. Bei grossen (0.5 → 0.6) klickst du weiterhin selbst.') : t('Ausgeschaltet. Jedes Update startest du selbst.')}
            {auto && !ready && !open && <> {t('Der Rechner mit dem Installer meldet sich gerade nicht, so lange kommt nichts.')}</>}
          </p>
          <input type="hidden" name="on" value={auto ? '' : '1'} />
          <Submit className="btn btn-sm" busy={t('Speichert …')}>{auto ? t('Ausschalten') : t('Einschalten')}</Submit>
        </form>
      </section>
      {run && !open && (
        <section className="card grid gap-3 p-4">
          <h2 className="font-display text-lg font-extrabold">{t('Letztes Update')}</h2>
          <p className={run.status === 'done' ? 'notice-ok' : 'notice-bad'}>
            {run.status === 'done' ? t('Update auf {0} fertig', run.version!) : run.version ? t('Das Update auf {0} lief nicht ganz durch, der Grund steht im Protokoll', run.version) : t('Das Update hat nicht begonnen, der Grund steht im Protokoll')}
          </p>
          <p className="text-sm text-muted">{(run.finished_at ?? run.created_at).toLocaleString(t.locale)} · {run.automatic ? t('automatisch') : t('von Hand')}</p>
          <details open={run.status === 'failed'}>
            <summary className="label cursor-pointer">{t('Protokoll')}</summary>
            {/* umgekehrt gestapelt beginnt das Feld ganz unten, dort steht der Grund */}
            <pre className="log mt-2 flex flex-col-reverse"><span>{run.log}</span></pre>
          </details>
        </section>
      )}
    </main>
  );
}
