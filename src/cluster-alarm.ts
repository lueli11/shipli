import { hostname } from 'node:os';
import { CoreV1Api, CustomObjectsApi, type KubeConfig } from '@kubernetes/client-node';
import type { Sql } from 'postgres';
import { mailOwner } from './alarm.ts';
import { countAttempt } from './auth.ts';
import { conditionsOf, renewalOverdue, type Certificate, type DbCluster, type Dns, type LonghornNode, type LonghornVolume, type World } from './cluster-health.ts';
import { sql } from './db.ts';
import { checkDns } from './domains.ts';
import type { T } from './i18n.ts';
import { mailReady } from './mail.ts';
import {
  DAY, HOUR, MIN, adminList, alertReady, deadline, loadState, mailAdmins, patient, postAlert, raised, saveState, tell, track, when, withHidden,
  type Condition, type Contact, type Message, type Problem, type Seen, type Send, type Told,
} from './watch.ts';

// Alarme zum Cluster: Platten, Nodes, Longhorn, Datenbanken und Zertifikate an die Admins, volle Ordner und Datenbanken
// und Zertifikate an den Besitzer. Was als Problem gilt und nach welcher Frist, steht in src/cluster-health.ts.

const KEY = 'cluster_alarm';
const INTERVAL_MS = MIN;
// so lange darf die Prüfung selbst stehen (Umzug auf die andere Replika, neue Version), bevor die Oberfläche es sagt
const STALE_MS = 10 * MIN;
// Folgen derselben Ursache kommen nach und nach (Node weg, dann die Datenbank, dann die Volumes): die weniger dringenden
// warten, bis die letzte Meldung eine Stunde her ist. Dringendes wartet nur, damit nicht jede Minute etwas kommt
const adminGap = (p: Problem) => (p.critical ? 5 * MIN : HOUR);
const ownerGap = (p: Problem) => (p.critical ? HOUR : DAY);
const OWNER_REMIND_MS = 7 * DAY;
const MAX_LINES = 25;

type State = Told & { ranAt: string; seen: Seen; owners: Record<string, Told> };
/** unreadable: Quellen ohne Antwort; steht nodes darin, antwortet die API gar nicht. */
export type Reading = { world: World; unreadable: Set<string> };
export type SendOwner = (userId: number, message: Message) => Promise<boolean>;

const SOURCES: Record<string, string> = { longhorn: 'Longhorn', cnpg: 'CloudNativePG', certs: 'cert-manager' };

/** Nur im Cluster: auf dem Rechner eines Entwicklers fehlt meist einer, und das ist kein Alarm. */
export const enabled = () => !!process.env.KUBERNETES_SERVICE_HOST && process.env.SHIPLI_METRICS !== 'off';

// ---- Lesen

const codeOf = (err: unknown) => (err as { code?: number }).code;

/** Liest alles, was conditionsOf braucht. Eine Quelle, die nicht antwortet, hält die anderen nicht auf. */
export async function readWorld(kc: KubeConfig, db: Sql, dnsOf: (name: string) => Promise<Dns> = lookupDns, now = Date.now()): Promise<Reading> {
  const unreadable = new Set<string>();
  const world: World = { nodes: [], disks: [], longhornNodes: [], volumes: [], overProvisioning: 200, minimalAvailable: 25, clusters: [], certificates: [], projects: [], domains: [], dns: new Map(), fills: [] };

  world.projects = await db<World['projects']>`
    SELECT p.id, p.name, u.name AS user, u.id AS user_id, p.stopped OR u.suspended_at IS NOT NULL AS quiet FROM projects p JOIN users u ON u.id = p.user_id`;
  world.domains = await db<World['domains']>`SELECT id, name, project_id FROM domains`;
  const disks = await db<{ node: string; disk: string; disk_free: string | null; disk_total: string }[]>`
    SELECT DISTINCT ON (node) node, disk, disk_free, disk_total FROM node_metrics WHERE at > now() - interval '10 minutes' ORDER BY node, at DESC`;
  world.disks = disks.map((d) => ({ node: d.node, used: Number(d.disk), free: d.disk_free === null ? null : Number(d.disk_free), total: Number(d.disk_total) }));
  // von zwei Instanzen einer Datenbank zählt die vollere
  const fills = await db<{ project_id: number; folder: string | null; folder_total: string | null; db: string | null; db_total: string | null }[]>`
    SELECT DISTINCT ON (p.id, m.pod) p.id AS project_id, m.folder, m.folder_total, m.db, m.db_total
    FROM pod_metrics m JOIN projects p ON p.user_id = m.user_id AND p.name = m.project
    WHERE m.at > now() - interval '5 minutes' AND (m.folder_total > 0 OR m.db_total > 0) ORDER BY p.id, m.pod, m.at DESC`;
  const fullest = new Map<string, World['fills'][number]>();
  for (const f of fills) {
    for (const [what, used, total] of [['folder', f.folder, f.folder_total], ['db', f.db, f.db_total]] as const) {
      if (!Number(total)) continue;
      const old = fullest.get(`${f.project_id}/${what}`);
      if (!old || Number(used) / Number(total) > old.used / old.total) fullest.set(`${f.project_id}/${what}`, { project_id: f.project_id, what, used: Number(used), total: Number(total) });
    }
  }
  world.fills = [...fullest.values()];

  try {
    world.nodes = (await deadline(kc.makeApiClient(CoreV1Api).listNode())).items;
  } catch (err) {
    // ohne API antwortet auch der Rest nicht
    console.warn(`Stand des Clusters: ${(err as Error).message}`);
    return { world, unreadable: new Set(['nodes', ...Object.keys(SOURCES)]) };
  }
  const custom = kc.makeApiClient(CustomObjectsApi);
  const source = async (name: string, read: () => Promise<void>) => {
    try {
      await deadline(read());
    } catch (err) {
      // ohne Longhorn oder cert-manager (k3d) gibt es dort nichts zu prüfen
      if (codeOf(err) === 404) return;
      unreadable.add(name);
      console.warn(`Stand von ${SOURCES[name]}: ${(err as Error).message}`);
    }
  };
  const longhorn = { group: 'longhorn.io', version: 'v1beta2', namespace: 'longhorn-system' };
  const setting = async (name: string, fallback: number) => {
    const s = await custom.getNamespacedCustomObject({ ...longhorn, plural: 'settings', name }).catch((err) => { if (codeOf(err) === 404) return {}; throw err; }) as { value?: string };
    return s.value && Number.isFinite(Number(s.value)) ? Number(s.value) : fallback;
  };
  await Promise.all([
    source('longhorn', async () => {
      const [nodes, volumes, over, minimal] = await Promise.all([
        custom.listNamespacedCustomObject({ ...longhorn, plural: 'nodes' }) as Promise<{ items: LonghornNode[] }>,
        custom.listNamespacedCustomObject({ ...longhorn, plural: 'volumes' }) as Promise<{ items: LonghornVolume[] }>,
        setting('storage-over-provisioning-percentage', world.overProvisioning),
        setting('storage-minimal-available-percentage', world.minimalAvailable),
      ]);
      Object.assign(world, { longhornNodes: nodes.items, volumes: volumes.items, overProvisioning: over, minimalAvailable: minimal });
    }),
    source('cnpg', async () => {
      world.clusters = (await custom.listClusterCustomObject({ group: 'postgresql.cnpg.io', version: 'v1', plural: 'clusters' }) as { items: DbCluster[] }).items;
    }),
    source('certs', async () => {
      world.certificates = (await custom.listClusterCustomObject({ group: 'cert-manager.io', version: 'v1', plural: 'certificates' }) as { items: Certificate[] }).items;
    }),
  ]);
  // DNS nur für die wenigen Domains fragen, deren Zertifikat überfällig ist
  const late = new Set(world.certificates.filter((c) => renewalOverdue(c, now)).map((c) => c.metadata.labels?.['shipli/domain']));
  await Promise.all(world.domains.filter((d) => late.has(String(d.id))).map(async (d) => { world.dns.set(d.name, await dnsOf(d.name)); }));
  return { world, unreadable };
}

const dnsCache = new Map<string, Dns & { until: number }>();

async function lookupDns(name: string): Promise<Dns> {
  const known = dnsCache.get(name);
  if (known && known.until > Date.now()) return known;
  const light = await checkDns(name);
  const failed = light.text === 'DNS-Abfrage fehlgeschlagen';
  // antwortet kein Resolver, gilt der letzte Stand; ohne einen sucht der Admin, das Netz ist seine Sache
  const dns = failed ? { ok: known?.ok ?? true, text: known?.text ?? light.text } : { ok: light.state === 'ok', text: light.text };
  dnsCache.set(name, { ...dns, until: Date.now() + (failed ? 5 * MIN : HOUR) });
  return dns;
}

// ---- Prüfen und melden

/** Eine Prüfung: Stand nachführen, melden, was neu ist, Zustand speichern. */
export async function checkCluster({ world, unreadable }: Reading, send: Send, sendOwner: SendOwner, now = Date.now(), db: Sql = sql): Promise<void> {
  const old = await loadState<State>(KEY, db);
  const before = old?.seen ?? {};
  const conditions = conditionsOf(world, (name) => name in before, now)
    // ohne Antwort ist die Liste leer oder halb; was dort stand, bleibt stehen (track)
    .filter((c) => !unreadable.has(c.source));
  if (unreadable.has('nodes')) {
    conditions.push({ source: 'self', name: 'api', critical: true, after: 10 * MIN, text: (s) => `Stand des Clusters lässt sich nicht lesen seit ${s}, die Kubernetes-API antwortet nicht` });
  } else {
    for (const s of unreadable) conditions.push({ source: 'self', name: `unreadable:${s}`, after: HOUR, text: (at) => `Stand von ${SOURCES[s]} lässt sich nicht lesen seit ${at}` });
  }
  const seen = track(before, conditions, unreadable, now);
  const told = withHidden(await tell({ mailed: old?.mailed ?? [], mailedAt: old?.mailedAt }, raised(seen), send, adminMessage, now, { gap: adminGap }), seen);

  const owners: Record<string, Told> = {};
  for (const id of new Set([...Object.keys(old?.owners ?? {}), ...Object.values(seen).flatMap((s) => (s.owner === undefined ? [] : [String(s.owner)]))])) {
    const was = old?.owners?.[id] ?? { mailed: [] };
    const problems = raised(seen, Number(id));
    if (problems.length) {
      const next = withHidden(await tell(was, problems, (m) => sendOwner(Number(id), m), ownerMessage, now, { remind: OWNER_REMIND_MS, gap: ownerGap }), seen);
      if (next.mailedAt) owners[id] = next;
      // keine Entwarnung: er hat selbst aufgeräumt. Die Zeit bleibt noch stehen, damit ein Hin und Her nicht neu mailt
    } else if (was.mailedAt && now - Date.parse(was.mailedAt) < DAY) owners[id] = { mailed: [], mailedAt: was.mailedAt };
  }
  await saveState(KEY, { ranAt: new Date(now).toISOString(), seen, owners, ...told } satisfies State, db);
}

const lines = (problems: Problem[], t: T) => [
  ...problems.slice(0, MAX_LINES).map((p) => `- ${p.text.split('\n').map((l) => t(l)).join(' ')}`),
  ...(problems.length > MAX_LINES ? [t('… und {0} weitere', problems.length - MAX_LINES)] : []),
].join('\n');

function adminMessage(problems: Problem[], t: T): [subject: string, text: string] {
  if (!problems.length) return [t('Shipli: Cluster wieder in Ordnung'), t('Alle gemeldeten Probleme im Cluster von Shipli sind behoben.')];
  return [t('Shipli: Problem im Cluster'),
    t('Im Cluster von Shipli stimmt etwas nicht:\n\n{0}\n\nDiese Meldung kommt einmal am Tag, bis es behoben ist.', lines(problems, t))];
}

function ownerMessage(problems: (Problem & { about?: string })[], t: T): [subject: string, text: string] {
  const projects = [...new Set(problems.flatMap((p) => p.about ?? []))].join(', ');
  return [t('Shipli: Bitte bei {0} nachsehen', projects),
    t('Bei deinen Projekten braucht etwas deine Aufmerksamkeit:\n\n{0}\n\n{1}\n\nDiese Mail kommt einmal pro Woche, bis es behoben ist.', lines(problems, t), process.env.SHIPLI_APP_URL ?? 'http://localhost:3000')];
}

/** Beide Wege gleichzeitig; angekommen heisst: mindestens einer hat geklappt. */
async function toAdmins(message: Message, admins: Contact[], priority: 'high' | 'default' = 'high'): Promise<{ mails: number; alert: boolean }> {
  const [mails, alert] = await Promise.all([mailAdmins(message, admins, '/admin/monitoring'), postAlert(message, priority)]);
  return { mails, alert };
}
const arrived = (r: { mails: number; alert: boolean }) => r.mails > 0 || r.alert;

const RETRY_MS = 10 * MIN;
const ownerSends = new Map<number, Send>();
let adminDb: Sql = sql;
const sendAdmins = patient(async (message) => arrived(await toAdmins(message, await adminList(adminDb))), RETRY_MS);
const sendOwner: SendOwner = (id, message) => {
  if (!ownerSends.has(id)) ownerSends.set(id, patient((m) => mailOwner(id, m), RETRY_MS));
  return ownerSends.get(id)!(message);
};

let next = 0;

/** Ruft die Messung (src/metrics.ts) jede Runde auf der führenden Replika auf, mit deren eigener Verbindung (src/leader.ts). */
export async function watchCluster(kc: KubeConfig, db: Sql): Promise<void> {
  if (!enabled() || Date.now() < next) return;
  next = Infinity;
  adminDb = db;
  try {
    await checkCluster(await readWorld(kc, db), sendAdmins, sendOwner, Date.now(), db);
  } catch (err) {
    console.warn(`Cluster-Alarm: ${(err as Error).message}`);
  } finally {
    next = Date.now() + INTERVAL_MS;
  }
}

/** Offene Probleme für die Admins in der Oberfläche; meldet auch, wenn die Prüfung selbst stillsteht. */
export async function clusterProblems(now = Date.now()): Promise<string[]> {
  if (!enabled()) return [];
  const state = await loadState<State>(KEY);
  if (!state) return ['Der Cluster wurde noch nie geprüft'];
  if (now - Date.parse(state.ranAt) > STALE_MS) return [`Die Prüfung des Clusters steht seit ${when(state.ranAt)}`];
  return raised(state.seen).map((p) => p.text);
}

// ---- Die Datenbank von Shipli selbst: ohne sie gibt es weder Zustand noch führende Replika

const DB_DOWN_MS = 5 * MIN;

/**
 * Läuft auf jeder Replika und merkt sich alles im Speicher, auch die Adressen der Admins. first: genau eine Replika
 * meldet; welche das ist, sagt die Kubernetes-API, weil es ohne Datenbank keine Sperre gibt.
 */
export function databaseWatch(admins: () => Promise<Contact[]>, first: () => Promise<boolean>, send: (message: Message, admins: Contact[], ok: boolean) => Promise<boolean>) {
  let known: Contact[] = [];
  let knownAt = -Infinity;
  let downSince: number | undefined;
  let toldAt: number | undefined;
  let retryAt = 0;
  return async (up: boolean, now = Date.now()): Promise<void> => {
    if (up) {
      downSince = undefined;
      if (now - knownAt > 10 * MIN) {
        known = await admins();
        knownAt = now;
      }
      if (toldAt !== undefined && (await send((t) => [t('Shipli: Datenbank wieder erreichbar'), t('Shipli erreicht seine Datenbank wieder.')], known, true))) toldAt = undefined;
      return;
    }
    downSince ??= now;
    if (now - downSince < DB_DOWN_MS || now < retryAt || (toldAt !== undefined && now - toldAt < DAY) || !(await first())) return;
    const since = when(new Date(downSince));
    if (await send((t) => [t('Shipli: Datenbank nicht erreichbar'),
      t('Shipli erreicht seine Datenbank nicht seit {0}. Die Oberfläche und neue Deploys gehen nicht, laufende Apps sind nicht betroffen. Nachsehen:\nkubectl -n shipli-system get clusters.postgresql.cnpg.io,pods', since)], known, false)) toldAt = now;
    else retryAt = now + RETRY_MS;
  };
}

/** Bin ich nach dem Namen die erste bereite Replika? Weiss es niemand, melde ich: zweimal ist besser als nie. */
async function firstReplica(kc: KubeConfig): Promise<boolean> {
  try {
    const pods = (await deadline(kc.makeApiClient(CoreV1Api).listNamespacedPod({ namespace: 'shipli-system', labelSelector: 'app=shipli' }))).items;
    const ready = pods.filter((p) => !p.metadata?.deletionTimestamp && p.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True')).map((p) => p.metadata!.name!).sort();
    return !ready.includes(hostname()) || ready[0] === hostname();
  } catch {
    return true;
  }
}

let watchDb: ReturnType<typeof databaseWatch> | undefined;
let dbBusy = false;

export async function watchDatabase(kc: KubeConfig, db: Sql | undefined): Promise<void> {
  if (!enabled() || dbBusy) return;
  dbBusy = true;
  try {
    if (db) adminDb = db;
    watchDb ??= databaseWatch(() => adminList(adminDb), () => firstReplica(kc),
      async (message, admins, ok) => arrived(await toAdmins(message, admins, ok ? 'default' : 'high')));
    await watchDb(!!db);
  } catch (err) {
    console.warn(`Datenbank-Alarm: ${(err as Error).message}`);
  } finally {
    dbBusy = false;
  }
}

// ---- Probe

export type TestResult = { mails: number; alert: boolean; mailReady: boolean; alertReady: boolean };

/** Probe-Alarm auf denselben Wegen wie ein echter; sagt, was ankam. */
export async function sendTestAlarm(admin: { id: number; name: string }): Promise<TestResult> {
  if (!(await countAttempt([[`probe-alarm:${admin.id}`, 5]], Date.now()))) throw new Error('Zu viele Anfragen, warte 15 Minuten');
  const r = await toAdmins((t) => [t('Shipli: Probe-Alarm'), t('Das ist ein Probe-Alarm, ausgelöst von {0}. Es ist nichts passiert; ein echter Alarm käme auf demselben Weg.', admin.name)], await adminList(), 'default');
  return { ...r, mailReady: mailReady(), alertReady: alertReady() };
}
