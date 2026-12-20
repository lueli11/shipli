import { EN } from './en.ts';

// Die deutschen Texte stehen im Code und sind zugleich die Schlüssel; src/en.ts hat das Englische dazu.
export type Lang = 'de' | 'en';
export type T = ((text: string, ...args: (string | number)[]) => string) & { lang: Lang; locale: string };

const fill = (text: string, args: (string | number)[]) => text.replace(/\{(\d)\}/g, (_, i) => String(args[i]));
// Fertige Meldungen („Passwort braucht mindestens 10 Zeichen“) aus src/ erkennt t() am Muster mit Platzhaltern.
// Bewusst kein Regex: t() sieht auch Text von aussen (/login?error=…, Build-Logs), und mehrere Platzhalter liessen den
// Regex kubisch zurückgehen
const patterns = Object.entries(EN).filter(([k]) => /\{\d\}/.test(k)).map(([k, en]) => ({
  parts: k.split(/\{\d\}/),
  order: [...k.matchAll(/\{(\d)\}/g)].map((m) => Number(m[1])),
  en,
}));

/** Was zwischen den festen Stücken steht, jedes Stück so früh wie möglich; undefined, wenn der Text nicht passt. */
function valuesOf(text: string, parts: string[]): string[] | undefined {
  const last = parts.at(-1)!;
  if (!text.startsWith(parts[0]) || !text.endsWith(last)) return undefined;
  const end = text.length - last.length;
  const values: string[] = [];
  let pos = parts[0].length;
  for (const part of parts.slice(1, -1)) {
    const at = text.indexOf(part, pos);
    if (at < 0) return undefined;
    values.push(text.slice(pos, at));
    pos = at + part.length;
  }
  return pos > end ? undefined : [...values, text.slice(pos, end)];
}

// depth: Werte sind selbst höchstens eine Meldung in einer Meldung, tiefer verschachtelt ist nur präparierter Text
function english(text: string, depth = 0): string {
  if (Object.hasOwn(EN, text)) return EN[text];
  if (depth > 2) return text;
  for (const { parts, order, en } of patterns) {
    const values = valuesOf(text, parts);
    if (!values) continue;
    const args: string[] = [];
    order.forEach((n, i) => { args[n] = values[i].split(', ').map((v) => english(v, depth + 1)).join(', '); });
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
