import { EN } from './en.ts';

// Die deutschen Texte stehen im Code und sind zugleich die Schlüssel; src/en.ts hat das Englische dazu.
type Texts = Record<string, string>;
// Eine neue Sprache kommt hier dazu (mit ihrer Texttabelle, z. B. src/fr.ts); Umschalter, Cookie und
// Browsersprache lesen alle diese Liste. Deutsch hat keine Tabelle, weil die Schlüssel schon Deutsch sind.
// Fehlende Texte einer neuen Sprache fallen auf Englisch zurück, erst dann auf den deutschen Schlüssel.
export const LANGUAGES = [
  { code: 'de', name: 'Deutsch', locale: 'de-CH', texts: undefined },
  { code: 'en', name: 'English', locale: 'en-GB', texts: EN },
] as const satisfies readonly { code: string; name: string; locale: string; texts: Texts | undefined }[];
export type Lang = (typeof LANGUAGES)[number]['code'];
export type T = ((text: string, ...args: (string | number)[]) => string) & { lang: Lang; locale: string };
export const isLang = (value: string | undefined): value is Lang => LANGUAGES.some((l) => l.code === value);

const fill = (text: string, args: (string | number)[]) => text.replace(/\{(\d)\}/g, (_, i) => String(args[i]));
// Fertige Meldungen („Passwort braucht mindestens 10 Zeichen“) aus src/ erkennt t() am Muster mit Platzhaltern.
// Bewusst kein Regex: t() sieht auch Text von aussen (/login?error=…, Build-Logs), und mehrere Platzhalter liessen den
// Regex kubisch zurückgehen. Die Muster einer Tabelle werden einmal gebaut und dann wiederverwendet.
type Pattern = { parts: string[]; order: number[]; text: string };
const patternCache = new WeakMap<Texts, Pattern[]>();
function patternsOf(texts: Texts): Pattern[] {
  let patterns = patternCache.get(texts);
  if (!patterns) {
    patterns = Object.entries(texts).filter(([k]) => /\{\d\}/.test(k)).map(([k, text]) => ({
      parts: k.split(/\{\d\}/),
      order: [...k.matchAll(/\{(\d)\}/g)].map((m) => Number(m[1])),
      text,
    }));
    patternCache.set(texts, patterns);
  }
  return patterns;
}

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

// depth: Werte sind selbst höchstens eine Meldung in einer Meldung, tiefer verschachtelt ist nur präparierter Text.
// chain: erst die gewählte Sprache, dann Englisch als Rückfall; undefined heisst: nirgends gefunden.
function translated(text: string, chain: Texts[], depth = 0): string | undefined {
  for (const texts of chain) if (Object.hasOwn(texts, text)) return texts[text];
  if (depth > 2) return undefined;
  for (const texts of chain) {
    for (const { parts, order, text: template } of patternsOf(texts)) {
      const values = valuesOf(text, parts);
      if (!values) continue;
      const args: string[] = [];
      order.forEach((n, i) => { args[n] = values[i].split(', ').map((v) => translated(v, chain, depth + 1) ?? v).join(', '); });
      return fill(template, args);
    }
  }
  return undefined;
}

/** Übersetzer für eine Sprache; Text ohne Übersetzung bleibt, wie er ist. */
export function translator(lang: Lang): T {
  const language = LANGUAGES.find((l) => l.code === lang)!;
  const chain: Texts[] = language.texts ? [language.texts, ...(language.texts === EN ? [] : [EN])] : [];
  const t = (text: string, ...args: (string | number)[]) => {
    if (!chain.length) return args.length ? fill(text, args) : text;
    if (!args.length) return translated(text, chain) ?? text;
    for (const texts of chain) if (Object.hasOwn(texts, text)) return fill(texts[text], args);
    return fill(text, args);
  };
  return Object.assign(t, { lang, locale: language.locale });
}

/** Cookie vor Browsersprache; wer keine angebotene Sprache hat, bekommt Englisch. */
export function pickLang(cookie: string | undefined, accept: string | null): Lang {
  if (isLang(cookie)) return cookie;
  const first = (accept ?? '').split(',')
    .map((part) => ({ tag: part.trim().slice(0, 2).toLowerCase(), q: Number(/;\s*q=([\d.]+)/.exec(part)?.[1] ?? 1) }))
    .filter((l): l is { tag: Lang; q: number } => isLang(l.tag))
    .sort((a, b) => b.q - a.q)[0];
  return first?.tag ?? 'en';
}

/** Build-Log: nur die Zeilen von Shipli selbst, die Ausgabe der Werkzeuge bleibt unberührt. */
export const translateLog = (log: string, t: T) =>
  log.replace(/^(▸ |✖ |(?=Abgebrochen: ))(.+)$/gm, (_, mark, text) => mark + t(text));
