import type { ReactNode } from 'react';
import type { Viewport } from 'next';
import { headers } from 'next/headers';
import { after } from 'next/server';
import { Bricolage_Grotesque, Instrument_Sans } from 'next/font/google';
import { setUserLang } from '../src/auth.ts';
import { currentUser } from './session.ts';
import { logoutAction } from './actions.ts';
import { Nav } from './nav.tsx';
import './globals.css';
import { Submit } from './submit.tsx';
import { getT } from './i18n.ts';
import { BackupNotice } from './backup-notice.tsx';
import { ClusterNotice } from './cluster-notice.tsx';
import { LangProvider, LangSwitch } from './lang.tsx';
import { UpdateNotice, Version } from './version.tsx';

// next/font lädt die Schriften beim Build, zur Laufzeit geht keine Anfrage an Google
const display = Bricolage_Grotesque({ subsets: ['latin'], variable: '--font-display-face', weight: ['500', '700', '800'] });
const body = Instrument_Sans({ subsets: ['latin'], variable: '--font-body' });

export const metadata = { title: { default: 'Shipli', template: '%s · Shipli' }, icons: { icon: '/icon.svg' } };
export const viewport: Viewport = { themeColor: '#242933' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  const t = await getT();
  const user = await currentUser();
  if (user && user.lang !== t.lang) after(() => setUserLang(user.id, t.lang));
  // Karten gleiten nur beim ersten Besuch herein (.rise): Links laden die Seite neu, jeder Klick würde sonst darauf warten
  const entrance = (await headers()).get('sec-fetch-site') !== 'same-origin';
  return (
    <html lang={t.locale} className={`${display.variable} ${body.variable}`}>
      <body className={`min-h-dvh font-sans antialiased${entrance ? ' entrance' : ''}`}>
        <LangProvider lang={t.lang}>
        {user ? (
          <div className="mx-auto max-w-4xl px-4 pb-16">
            <header className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-5 pb-5">
              <a href="/" className="font-display flex items-center gap-2.5 text-2xl font-extrabold [perspective:400px]">
                <span className="coin">S</span>
                Shipli
              </a>
              <Nav admin={user.is_admin} />
              <button type="button" className="btn btn-sm account ml-auto" popoverTarget="account-menu" aria-label={t('Konto {0}', user.name)}>
                <span className="avatar" aria-hidden="true">{user.name[0].toUpperCase()}</span>
                <span className="max-w-32 truncate">{user.name}</span>
                <span aria-hidden="true">▾</span>
              </button>
              <div id="account-menu" popover="auto" className="card account-menu">
                <p className="truncate px-5 pt-1.5 pb-2 text-sm text-muted" title={user.email}>{user.email}</p>
                <div className="tabs border-t-2 border-line">
                  <a href="/konto">{t('Konto verwalten')}</a>
                  <form action={logoutAction}>
                    <Submit className="btn btn-sm mt-1.5 w-full" busy={t('Wird abgemeldet …')}>{t('Abmelden')}</Submit>
                  </form>
                </div>
              </div>
            </header>
            {user.is_admin && <BackupNotice />}
            {user.is_admin && <ClusterNotice />}
            {user.is_admin && <UpdateNotice />}
            {children}
            <footer className="mt-10"><LangSwitch /><Version admin={!!user.is_admin} /></footer>
          </div>
        ) : children}
        </LangProvider>
      </body>
    </html>
  );
}
