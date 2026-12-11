import { getT } from './i18n.ts';

export default async function NotFound() {
  const t = await getT();
  return (
    <main className="grid place-items-center p-4 pt-16">
      <section className="card rise w-full max-w-md p-6 text-center">
        <h1 className="font-display text-3xl leading-none font-extrabold">{t('Nicht gefunden')}</h1>
        <p className="mt-3 text-sm text-muted">{t('Diese Seite gibt es nicht (mehr).')}</p>
        <a className="btn-primary mt-6" href="/">{t('Zur Übersicht')}</a>
      </section>
    </main>
  );
}
