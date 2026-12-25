'use client';

import { useT } from './lang.tsx';

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const t = useT();

  return (
    <main className="grid place-items-center p-4 pt-16">
      <section className="card rise w-full max-w-md p-6 text-center">
        <h1 className="font-display text-3xl leading-none font-extrabold">{t('Etwas ist schiefgelaufen')}</h1>
        <p className="mt-3 text-sm text-muted">{t('Die Seite konnte gerade nicht geladen werden. Bitte versuche es nochmals.')}</p>
        <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
          <button type="button" className="btn-primary" onClick={() => reset()}>
            {t('Erneut versuchen')}
          </button>
          <a className="btn" href="/">{t('Zur Übersicht')}</a>
        </div>
      </section>
    </main>
  );
}
