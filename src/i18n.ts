import { EN } from './en.ts';

// Die deutschen Texte stehen im Code und sind zugleich die Schlüssel; src/en.ts hat das Englische dazu.
export type Lang = 'de' | 'en';
export type T = ((text: string, ...args: (string | number)[]) => string) & { lang: Lang; locale: string };

const fill = (text: string, args: (string | number)[]) => text.replace(/\{(\d)\}/g, (_, i) => String(args[i]));
// Fertige Meldungen („Passwort braucht mindestens 10 Zeichen“) aus src/ erkennt t() am Muster mit Platzhaltern
const patterns = Object.entries(EN).filter(([k]) => /\{\d\}/.test(k)).map(([k, en]) => ({
  re: new RegExp(`^${k.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{\d\}/g, '([\\s\\S]*?)')}$`),
  order: [...k.matchAll(/\{(\d)\}/g)].map((m) => Number(m[1])),
  en,
}));

function english(text: string): string {
  if (Object.hasOwn(EN, text)) return EN[text];
  for (const { re, order, en } of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const args: string[] = [];
    order.forEach((n, i) => { args[n] = m[i + 1].split(', ').map(english).join(', '); });
    return fill(en, args);
  }
  return text;
}

/** Übersetzer für eine Sprache; Text ohne Übersetzung bleibt, wie er ist. */
export function translator(lang: Lang): T {
  const t = (text: string, ...args: (string | number)[]) => {
    if (lang === 'de') return args.length ? fill(text, args) : text;
    return args.length ? fill(EN[text] ?? text, args) : english(text);
  };
  return Object.assign(t, { lang, locale: lang === 'de' ? 'de-CH' : 'en-GB' });
}

/** Cookie vor Browsersprache; alles ausser Deutsch bekommt Englisch. */
export function pickLang(cookie: string | undefined, accept: string | null): Lang {
  if (cookie === 'de' || cookie === 'en') return cookie;
  const first = (accept ?? '').split(',')
    .map((part) => ({ tag: part.trim().slice(0, 2).toLowerCase(), q: Number(/;\s*q=([\d.]+)/.exec(part)?.[1] ?? 1) }))
    .filter((l) => l.tag === 'de' || l.tag === 'en')
    .sort((a, b) => b.q - a.q)[0];
  return first?.tag === 'de' ? 'de' : 'en';
}

/** Build-Log: nur die Zeilen von Shipli selbst, die Ausgabe der Werkzeuge bleibt unberührt. */
export const translateLog = (log: string, t: T) =>
  log.replace(/^(▸ |✖ |(?=Abgebrochen: ))(.+)$/gm, (_, mark, text) => mark + t(text));
