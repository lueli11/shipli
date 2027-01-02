'use client';

import { useSyncExternalStore } from 'react';
import { pickLang, translator, type Lang } from '../src/i18n.ts';
import ErrorPage from './error.tsx';
import { fonts } from './fonts.ts';
import { LangProvider } from './lang.tsx';
import './globals.css';

const never = () => () => {};
const browserLang = (): Lang => pickLang(/(?:^|; )lang=(\w+)/.exec(document.cookie)?.[1], navigator.languages.join());

/** Ersetzt auch app/layout.tsx: das fragt bei jedem Login-Cookie die Datenbank, und error.tsx fängt Fehler von dort nicht. */
export default function GlobalError(props: { error: Error & { digest?: string }; retry: () => void }) {
  const t = translator(useSyncExternalStore(never, browserLang, () => 'en'));
  return (
    <html lang={t.locale} className={fonts}>
      <body className="min-h-dvh font-sans antialiased">
        <title>{`${t('Etwas ist schiefgelaufen')} · Shipli`}</title>
        <LangProvider lang={t.lang}><ErrorPage {...props} /></LangProvider>
      </body>
    </html>
  );
}
