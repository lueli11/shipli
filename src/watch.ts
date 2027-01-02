import type { Sql } from 'postgres';
import { sql } from './db.ts';
import { mailReady, sendMail } from './mail.ts';
import { pickLang, translator, type T } from './i18n.ts';

// Gemeinsames Gerüst der Alarme (src/backup.ts, src/cluster-alarm.ts): was gerade stört, wer davon schon weiss und wann es
// wieder eine Meldung braucht. Der Zustand steht in settings, damit nach einem Neustart oder auf der anderen Replika niemand
// dasselbe nochmals hört.

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export type Problem = { name: string; text: string; critical?: boolean };
/** mailed: worüber der Empfänger schon Bescheid weiss. */
export type Told = { mailed: string[]; mailedAt?: string };
export type Message = (t: T) => [subject: string, text: string];
export type Send = (message: Message) => Promise<boolean>;

export const when = (at: Date | string) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export async function loadState<S>(key: string, db: Sql = sql): Promise<S | undefined> {
  const [row] = await db<{ value: S }[]>`SELECT value FROM settings WHERE key = ${key}`;
  return row?.value;
}

export async function saveState(key: string, state: object, db: Sql = sql): Promise<void> {
  await db`INSERT INTO settings (key, value) VALUES (${key}, ${db.json(state as never)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

/**
 * Meldet Neues sofort, Bekanntes nach remind wieder und das Ende einmal. gap: so lange nach der letzten Meldung wartet ein
 * neues Problem, damit die Folgen einer einzigen Ursache zusammen kommen statt je in einer Mail.
 */
export async function tell(told: Told, problems: Problem[], send: Send, message: (problems: Problem[], t: T) => [string, string],
  now: number, { remind = DAY, gap = () => 0 }: { remind?: number; gap?: (p: Problem) => number } = {}): Promise<Told> {
  // fällt später nochmals aus, was inzwischen wieder ging, ist das eine neue Meldung
  const mailed = problems.length ? told.mailed.filter((name) => problems.some((p) => p.name === name)) : told.mailed;
  // ohne frühere Meldung NaN: jeder Vergleich ist dann falsch
  const age = now - Date.parse(told.mailedAt ?? '');
  const due = problems.length
    ? problems.some((p) => !mailed.includes(p.name) && !(age < gap(p))) || age > remind
    : mailed.length > 0;
  // scheitert der Versand, bleibt die Meldung offen und die nächste Prüfung versucht es wieder
  if (!due || !(await send((t) => message(problems, t)))) return { mailed, mailedAt: told.mailedAt };
  return { mailed: problems.map((p) => p.name), mailedAt: new Date(now).toISOString() };
}

// ---- Fristen: ein Zustand wird erst zum Problem, wenn er anhält, und verschwindet erst, wenn er wegbleibt

/** Was eine Prüfung gerade sieht. at: Beginn laut Kubernetes, hiddenBy: steht dieses Problem auch da, sagt es schon alles. */
export type Condition = {
  name: string; source: string; after: number; text: (since: string) => string;
  at?: Date | string; critical?: boolean; hiddenBy?: string; owner?: number; about?: string;
};
export type Seen = Record<string, { source: string; since: string; last: string; raised?: boolean; text: string; critical?: boolean; hiddenBy?: string; owner?: number; about?: string }>;

// so lange muss etwas gut gehen, bis es als behoben gilt: ein Node, der im Minutentakt kommt und geht, mailt sonst dauernd
const HOLD_MS = 10 * MIN;
// länger nicht hingeschaut (alle Replikas weg): was dazwischen war, weiss niemand, also beginnt die Frist neu
const LOST_MS = 15 * MIN;

/** Führt den Stand nach. unreadable: Quellen, die gerade keine Antwort geben; ihre Einträge bleiben, wie sie sind. */
export function track(seen: Seen, conditions: Condition[], unreadable: Set<string>, now: number): Seen {
  const next: Seen = {};
  for (const c of conditions) {
    const old = seen[c.name];
    const known = old && (old.raised || now - Date.parse(old.last) < LOST_MS) ? Date.parse(old.since) : now;
    const since = Math.min(known, c.at ? new Date(c.at).getTime() : now);
    const iso = new Date(since).toISOString();
    next[c.name] = {
      source: c.source, since: iso, last: new Date(now).toISOString(), raised: old?.raised || now - since >= c.after, text: c.text(when(iso)),
      critical: c.critical, hiddenBy: c.hiddenBy, owner: c.owner, about: c.about,
    };
  }
  for (const [name, old] of Object.entries(seen)) {
    if (next[name]) continue;
    if (unreadable.has(old.source) || (old.raised && now - Date.parse(old.last) < HOLD_MS)) next[name] = old;
  }
  return next;
}

/** Offene Probleme, das Dringende zuerst. */
export function raised(seen: Seen, owner?: number): (Problem & { about?: string })[] {
  return Object.entries(seen)
    .filter(([, s]) => s.raised && s.owner === owner && !(s.hiddenBy && seen[s.hiddenBy]?.raised))
    .map(([name, s]) => ({ name, text: s.text, critical: s.critical, about: s.about }))
    .sort((a, b) => Number(b.critical ?? false) - Number(a.critical ?? false) || (a.name < b.name ? -1 : 1));
}

/** Wer das Schlimmere kennt, kennt auch das, was dahinter steckt: sinkt die Platte von kritisch auf voll, ist das nichts Neues. */
export const withHidden = (told: Told, seen: Seen): Told => ({
  ...told, mailed: [...new Set([...told.mailed, ...Object.entries(seen).filter(([, s]) => s.hiddenBy && told.mailed.includes(s.hiddenBy)).map(([name]) => name)])],
});

// ---- Versand an die Admins

export type Contact = { email: string; lang: string };
export const adminList = (db: Sql = sql): Promise<Contact[]> => db<Contact[]>`SELECT email, lang FROM users WHERE is_admin AND suspended_at IS NULL`;

/** Zahl der Admins, bei denen die Mail ankam. */
export async function mailAdmins(message: Message, admins: Contact[], path = ''): Promise<number> {
  if (!mailReady()) return 0;
  const sent = await Promise.allSettled(admins.map((a) => {
    const [subject, text] = message(translator(pickLang(a.lang, null)));
    return sendMail(a.email, subject, `${text}\n\n${process.env.SHIPLI_APP_URL ? process.env.SHIPLI_APP_URL + path : ''}`.trim());
  }));
  for (const r of sent) if (r.status === 'rejected') console.warn(`Alarm: Mail an einen Admin gescheitert: ${(r.reason as Error).message}`);
  return sent.filter((r) => r.status === 'fulfilled').length;
}

export const alertReady = () => !!process.env.SHIPLI_ALERT_URL;

/** POST mit Text an SHIPLI_ALERT_URL (z. B. ein ntfy-Thema), auf Englisch wie beim Backup-Wächter (scripts/backup-check.ts). */
export async function postAlert(message: Message, priority: 'high' | 'default'): Promise<boolean> {
  if (!alertReady()) return false;
  const [title, text] = message(translator('en'));
  try {
    const res = await fetch(process.env.SHIPLI_ALERT_URL!, { method: 'POST', body: text, headers: { Title: title, Priority: priority }, signal: AbortSignal.timeout(20_000) });
    if (res.ok) return true;
    console.warn(`Alarm: SHIPLI_ALERT_URL antwortet mit ${res.status}`);
  } catch (err) {
    // ohne die Adresse: wer das ntfy-Thema kennt, liest mit
    console.warn(`Alarm: SHIPLI_ALERT_URL nicht erreichbar: ${(err as Error).message}`);
  }
  return false;
}

/** Nach einem gescheiterten Versand eine Pause, sonst klopfte die Prüfung jede Minute beim Mailserver an. */
export function patient(send: Send, pause: number): Send {
  let until = 0;
  return async (message) => {
    if (Date.now() < until) return false;
    const ok = await send(message);
    if (!ok) until = Date.now() + pause;
    return ok;
  };
}

/** Ein API-Server, dessen Node weg ist, antwortet gar nicht; ohne Grenze stünde die Prüfung dann still, statt zu melden. code wie bei einem Gateway. */
export async function deadline<R>(work: Promise<R>, ms = 20_000): Promise<R> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`Zeitüberschreitung nach ${ms / 1000} s`), { code: 504 })), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
