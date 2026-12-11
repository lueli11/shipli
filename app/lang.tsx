'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { translator, type Lang } from '../src/i18n.ts';
import { setLangAction } from './actions.ts';

const LangContext = createContext<Lang>('en');
export const LangProvider = ({ lang, children }: { lang: Lang; children: ReactNode }) => <LangContext value={lang}>{children}</LangContext>;
export const useT = () => translator(useContext(LangContext));

/** Schaltet auf die andere Sprache um, gemerkt im Cookie. */
export function LangSwitch() {
  const other = useContext(LangContext) === 'de' ? 'en' : 'de';
  return (
    <form action={setLangAction} className="text-center text-sm">
      <button name="lang" value={other} lang={other} className="link cursor-pointer">{other === 'de' ? 'Deutsch' : 'English'}</button>
    </form>
  );
}

/** Zeitpunkt in der Zeitzone des Browsers; der Server kennt sie nicht, darum erst nach dem Laden. */
export function LocalTime({ iso }: { iso: string }) {
  const { locale } = useT();
  const [text, setText] = useState('');
  useEffect(() => setText(new Date(iso).toLocaleString(locale)), [iso, locale]);
  return <time dateTime={iso}>{text}</time>;
}
