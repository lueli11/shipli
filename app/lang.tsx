'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { LANGUAGES, translator, type Lang } from '../src/i18n.ts';
import { setLangAction } from './actions.ts';

const LangContext = createContext<Lang>('en');
export const LangProvider = ({ lang, children }: { lang: Lang; children: ReactNode }) => <LangContext value={lang}>{children}</LangContext>;
export const useT = () => translator(useContext(LangContext));

/** Bietet alle anderen Sprachen an, die Wahl wird im Cookie gemerkt. */
export function LangSwitch() {
  const current = useContext(LangContext);
  return (
    <form action={setLangAction} className="flex justify-center gap-3 text-sm">
      {LANGUAGES.filter((l) => l.code !== current).map((l) => (
        <button key={l.code} name="lang" value={l.code} lang={l.code} className="link cursor-pointer">{l.name}</button>
      ))}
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
