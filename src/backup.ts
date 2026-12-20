import { BatchV1Api, type KubeConfig, type V1CronJob } from '@kubernetes/client-node';
import { sql } from './db.ts';
import { mailReady, sendMail } from './mail.ts';
import { translator } from './i18n.ts';

// Alarm für die Admins, wenn ein Backup ausbleibt. Gemessen wird der letzte Erfolg, nicht der Fehlschlag: so fällt auch
// ein Backup auf, das gar nicht mehr startet, angehalten oder gelöscht ist. Longhorn legt für jeden RecurringJob einen
// CronJob mit demselben Namen an, und der gilt nur als erfolgreich, wenn jedes Volume gesichert ist (infra/backup.yaml).
const JOBS = [
  { namespace: 'shipli-system', name: 'shipli-db-dump', label: 'Dump der Shipli-Datenbank', hours: 3 },
  { namespace: 'longhorn-system', name: 'stuendlich', label: 'Stündliches Backup aller Volumes', hours: 3 },
  { namespace: 'longhorn-system', name: 'taeglich', label: 'Tägliches Backup aller Volumes', hours: 27 },
];
const HOUR = 3600_000;
const INTERVAL_MS = 10 * 60_000;
// so lange darf die Prüfung selbst ausfallen (API-Server oder Node gerade weg), bevor auch das ein Alarm ist
const BLIND_MS = HOUR;
const REMIND_MS = 24 * HOUR;

type Problem = { name: string; text: string };
/** ranAt: letzte Prüfung, readAt: letzte, bei der die API antwortete, mailed: worüber die Admins schon Bescheid wissen. */
type State = { ranAt: string; readAt: string; problems: Problem[]; mailed: string[]; mailedAt?: string };

export type ReadJob = (namespace: string, name: string) => Promise<V1CronJob | undefined>;
export type Send = (subject: string, text: string) => Promise<boolean>;

/** Backups sind optional (SHIPLI_BACKUP_TARGET in shipli.env); ohne Ziel gibt es nichts zu prüfen. */
const enabled = () => !!process.env.SHIPLI_BACKUP_TARGET;
const when = (at: Date | string) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

async function load(): Promise<State | undefined> {
  const [row] = await sql<{ value: State }[]>`SELECT value FROM settings WHERE key = 'backup_alarm'`;
  return row?.value;
}

/** Eine Prüfung: Stand lesen, bei Änderung oder einmal am Tag mailen, Zustand speichern. */
export async function checkBackups(read: ReadJob, send: Send, now = Date.now()): Promise<void> {
  const old = await load();
  let readAt = new Date(now).toISOString();
  let problems: Problem[] = [];
  try {
    for (const { namespace, name, label, hours } of JOBS) {
      const job = await read(namespace, name);
      // noch nie erfolgreich: ab dem Anlegen zählen, sonst meldet sich jede neue Installation sofort
      const last = job?.status?.lastSuccessfulTime ?? job?.metadata?.creationTimestamp;
      if (!last) problems.push({ name, text: `${label}: fehlt im Cluster` });
      else if (now - new Date(last).getTime() > hours * HOUR) problems.push({ name, text: `${label}: kein Erfolg seit ${when(last)}` });
    }
  } catch (err) {
    readAt = old?.readAt ?? readAt;
    problems = (old?.problems ?? []).filter((p) => p.name !== 'api');
    if (now - Date.parse(readAt) > BLIND_MS) problems.push({ name: 'api', text: `Stand der Backups lässt sich nicht lesen seit ${when(readAt)}` });
    console.warn(`Stand der Backups: ${(err as Error).message}`);
  }
  const state: State = { ranAt: new Date(now).toISOString(), readAt, problems, mailed: old?.mailed ?? [], mailedAt: old?.mailedAt };
  // fällt später nochmals aus, was inzwischen wieder ging, ist das eine neue Meldung
  if (problems.length) state.mailed = state.mailed.filter((name) => problems.some((p) => p.name === name));
  const due = problems.length
    ? problems.some((p) => !state.mailed.includes(p.name)) || now - Date.parse(state.mailedAt ?? '') > REMIND_MS
    : state.mailed.length > 0;
  // scheitert der Versand, bleibt die Meldung offen und die nächste Prüfung versucht es wieder
  if (due && (await send(...message(problems)))) {
    state.mailed = problems.map((p) => p.name);
    state.mailedAt = state.ranAt;
  }
  await sql`INSERT INTO settings (key, value) VALUES ('backup_alarm', ${sql.json(state)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

// Englisch wie überall, wo Shipli die Sprache nicht kennt
function message(problems: Problem[]): [subject: string, text: string] {
  const t = translator('en');
  if (!problems.length) return [t('Shipli: Backups laufen wieder'), t('Alle Backups von Shipli waren wieder erfolgreich.')];
  return [
    t('Shipli: Backup ausgeblieben'),
    t('Bei den Backups von Shipli stimmt etwas nicht:\n\n{0}\n\nDiese Mail kommt einmal am Tag, bis es behoben ist.', problems.map((p) => `- ${t(p.text)}`).join('\n')),
  ];
}

/** An alle Admins; true, sobald einer die Mail bekommt, damit eine kaputte Adresse nicht alle zehn Minuten neu mailt. */
async function mailAdmins(subject: string, text: string): Promise<boolean> {
  if (!mailReady()) return false;
  const admins = await sql<{ email: string }[]>`SELECT email FROM users WHERE is_admin`;
  const sent = await Promise.allSettled(admins.map((a) => sendMail(a.email, subject, `${text}\n\n${process.env.SHIPLI_APP_URL ?? ''}`.trim())));
  for (const r of sent) if (r.status === 'rejected') console.warn(`Backup-Alarm: Mail an einen Admin gescheitert: ${(r.reason as Error).message}`);
  return sent.some((r) => r.status === 'fulfilled');
}

export const readCronJob = (kc: KubeConfig): ReadJob => (namespace, name) =>
  kc.makeApiClient(BatchV1Api).readNamespacedCronJob({ namespace, name }).catch((err) => {
    if ((err as { code?: number }).code === 404) return undefined;
    throw err;
  });

let next = 0;

/** Ruft die Messung (src/metrics.ts) jede Runde auf; geprüft wird alle zehn Minuten, nie zweimal gleichzeitig. */
export async function watchBackups(kc: KubeConfig): Promise<void> {
  if (!enabled() || Date.now() < next) return;
  next = Infinity;
  try {
    await checkBackups(readCronJob(kc), mailAdmins);
  } catch (err) {
    console.warn(`Backup-Alarm: ${(err as Error).message}`);
  } finally {
    next = Date.now() + INTERVAL_MS;
  }
}

/** Für den Hinweis an Admins in der Oberfläche; meldet auch, wenn die Prüfung selbst stillsteht. */
export async function backupProblems(now = Date.now()): Promise<string[]> {
  if (!enabled()) return [];
  const state = await load();
  if (!state) return ['Die Backups wurden noch nie geprüft'];
  if (now - Date.parse(state.ranAt) > BLIND_MS) return [`Die Prüfung der Backups steht seit ${when(state.ranAt)}`];
  return state.problems.map((p) => p.text);
}
