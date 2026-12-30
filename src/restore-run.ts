// Backups zurückholen, Seite des Dienstes (scripts/restore-service.ts, Rechte in deploy/shipli.yaml).
//
// Getauscht wird das Volume, nicht der Inhalt: Longhorn stellt das Backup als neues Volume her, die App steht, dann
// bekommt der PVC das neue Volume. Das bisherige bleibt mit Retain liegen und ist der Weg zurück, wenn etwas scheitert,
// und danach noch KEEP_DAYS lang. Es wird also nie etwas überschrieben, und es braucht keinen Platz auf dem laufenden Volume.
//
// Datenbank: ein absturzsicheres Backup ist für Postgres dasselbe wie ein Stromausfall, es spielt beim Start sein WAL
// nach. CloudNativePG übernimmt in einem neu angelegten Cluster PVCs ohne Besitzer, statt initdb laufen zu lassen
// (cluster_restore.go), setzt das Passwort neu und klont die zweite Instanz. Darum wird der Cluster gelöscht und mit dem
// Volume als Instanz 1 neu angelegt, egal ob er vorher eine oder zwei hatte oder kaputt war.
//
// Jeder Auftrag ist eine Folge von Schritten, der Stand steht in restores.state. advance() tut nur, was jetzt möglich ist,
// und lässt sich beliebig wiederholen: startet der Dienst neu, macht er dort weiter.
import { randomBytes } from 'node:crypto';
import {
  AppsV1Api, BatchV1Api, CoordinationV1Api, CoreV1Api, CustomObjectsApi, PatchStrategy, PolicyV1Api, RbacAuthorizationV1Api, setHeaderOptions,
  type KubeConfig, type V1PersistentVolume, type V1PersistentVolumeClaim,
} from '@kubernetes/client-node';
import { sql } from './db.ts';
import { dbInstances, dbManifests } from './databases.ts';
import { dbOf, labels, namespaceOf, volumeOf } from './deploy.ts';
import { parseQuantity } from './metrics.ts';
import { SYNCED, type Kind } from './restore.ts';

/** Nur Volumes mit diesem Anfang darf der Dienst anlegen und löschen (Policy shipli-wiederherstellen). */
export const PREFIX = 'shipli-r-';
export const KEEP_DAYS = 7;
const KEPT = 'shipli/ausgetauscht';
const KEPT_UNTIL = 'shipli/behalten-bis';
const ON_VOLUME = 'shipli/volume';
const DRIVER = 'driver.longhorn.io';
const STORAGE_CLASS = 'longhorn';
const MIB = 2 ** 20;

export function clients(kc: KubeConfig) {
  return {
    core: kc.makeApiClient(CoreV1Api), apps: kc.makeApiClient(AppsV1Api), batch: kc.makeApiClient(BatchV1Api), rbac: kc.makeApiClient(RbacAuthorizationV1Api),
    policy: kc.makeApiClient(PolicyV1Api), leases: kc.makeApiClient(CoordinationV1Api), custom: kc.makeApiClient(CustomObjectsApi),
  };
}
type Clients = ReturnType<typeof clients>;

const MERGE = setHeaderOptions('Content-Type', PatchStrategy.MergePatch);
const LONGHORN = { group: 'longhorn.io', version: 'v1beta2', namespace: 'longhorn-system' };
const CNPG = { group: 'postgresql.cnpg.io', version: 'v1', plural: 'clusters' };
const code = (err: unknown) => (err as { code?: unknown }).code;
/** undefined statt 404. */
const find = <T>(p: Promise<T>): Promise<T | undefined> => p.catch((err) => { if (code(err) === 404) return undefined; throw err; });
const gone = async (p: Promise<unknown>) => (await find(p.then(() => true))) === undefined;

type LonghornBackup = { metadata: { name: string }; status?: { state?: string; url?: string; volumeName?: string; volumeSize?: string; snapshotCreatedAt?: string; volumeCreated?: string; labels?: Record<string, string> | null } };
type LonghornVolume = { spec: { size: string }; status?: { state?: string; robustness?: string; restoreInitiated?: boolean; restoreRequired?: boolean; conditions?: { type: string; status: string; reason?: string }[] | null } };
type LonghornEngine = { status?: { restoreStatus?: Record<string, { progress?: number; error?: string }> | null } };
type CnpgCluster = { metadata: { name: string; namespace: string; deletionTimestamp?: string; annotations?: Record<string, string> }; status?: { phase?: string; readyInstances?: number; currentPrimary?: string } };

type State = {
  volume?: string; // das Volume, das hineinkommt
  reuse?: boolean; // es ist das noch vorhandene von vor dem letzten Zurückholen
  url?: string; // Adresse des Backups, wie Longhorn sie will
  mib?: number; // eingestellte Grösse beim Start des Auftrags
  size?: number; // Bytes des neuen Volumes
  old?: { volume: string; main: boolean }[]; // was vorher eingehängt war; main: Ordner oder Primary
  swapping?: boolean; // ab hier ist der bisherige Stand vielleicht schon ausgehängt
  back?: boolean; // beim Zurücktauschen: der bisherige Stand hängt wieder
  boundAt?: number;
  live?: boolean; // die App schreibt schon in den neuen Stand, ab hier gibt es kein Zurück mehr
  spent?: number; // ms in diesem Schritt; nur Durchläufe, bei denen die API antwortete
  tick?: number;
};
type Step = 'pruefen' | 'laden' | 'anhalten' | 'tauschen' | 'starten' | 'zurueck';
export type Job = { id: number; project_id: number; user_id: number; user: string; project: string; kind: Kind; source: string; step: Step; error: string | null; state: State;
  volume_mib: number | null; size_mib: number | null; replicas: number; stopped: boolean; suspended: boolean; project_created: Date };

const MIN = 60_000;
// beim Laden zählt nur Stillstand; zurueck gibt nie auf, sonst bliebe das Projekt ohne seine Daten stehen
const LIMIT: Record<Step, number> = { pruefen: 3 * MIN, laden: 30 * MIN, anhalten: 10 * MIN, tauschen: 20 * MIN, starten: 20 * MIN, zurueck: Infinity };
const GIVE_UP_WAITING = 10 * MIN;

/** Grund, bei dem Warten nichts mehr bringt; der Text steht in der Oberfläche. */
class Stop extends Error {}

/** Höchstens so viele Backups gleichzeitig laden; was schon weiter ist, läuft immer, damit keine App auf andere wartet. */
const LOADING = 5;

export async function activeJobs(): Promise<Job[]> {
  await sql`UPDATE restores SET alive_at = now() WHERE status = 'waiting'`;
  return sql<Job[]>`
  SELECT r.id, r.project_id, p.user_id, u.name AS "user", p.name AS project, r.kind, r.source, r.step, r.error, r.state, p.volume_mib, d.size_mib, p.replicas, p.stopped,
    u.suspended_at IS NOT NULL AS suspended, p.created_at AS project_created
  FROM restores r JOIN projects p ON p.id = r.project_id JOIN users u ON u.id = p.user_id LEFT JOIN project_databases d ON d.project_id = p.id
  WHERE r.status IN ('waiting', 'running') AND (r.step <> 'pruefen' OR r.id IN (
    SELECT id FROM restores WHERE status IN ('waiting', 'running') AND step = 'pruefen' ORDER BY id
    LIMIT greatest(0, ${LOADING} - (SELECT count(*) FROM restores WHERE status IN ('waiting', 'running') AND step = 'laden')))) ORDER BY r.id`;
}

const save = (job: Job, step: Step = job.step, progress: number | null = null) =>
  sql`UPDATE restores SET status = 'running', step = ${step}, progress = ${progress}, error = ${job.error}, state = ${sql.json(job.state)}, alive_at = now() WHERE id = ${job.id}`;

/** Ein Durchlauf für einen Auftrag; now nur für Tests. */
export async function advance(k: Clients, job: Job, now = Date.now()): Promise<void> {
  const s = job.state;
  const passed = Math.min(now - (s.tick ?? now), 30_000);
  s.tick = now;
  let next: Step | 'done' | 'failed' | undefined;
  try {
    next = await STEPS[job.step](k, job, now);
    s.spent = (s.spent ?? 0) + passed;
  } catch (err) {
    const answered = err instanceof Stop || (typeof code(err) === 'number' && Number(code(err)) >= 400 && Number(code(err)) < 500);
    if (answered) s.spent = (s.spent ?? 0) + passed;
    // jeder Durchlauf scheitert gleich, einmal melden reicht
    const why = `${job.step}: ${reason(err)}`;
    if (lastError.get(job.id) !== why) console.error(`Zurückholen ${job.id} (${job.user}/${job.project}), ${why}`);
    lastError.set(job.id, why);
    if (err instanceof Stop) next = giveUp(job, err.message);
  }
  if (!next && s.spent! > LIMIT[job.step]) next = giveUp(job, TIMEOUT[job.step] ?? TIMEOUT.tauschen!);
  if (next === 'done' || next === 'failed') {
    await finish(k, job, next);
    console.log(`Zurückholen ${job.id} (${job.user}/${job.project}, ${job.kind}): ${next === 'done' ? 'fertig' : `gescheitert, ${job.error}`}`);
    return;
  }
  if (next) s.spent = 0;
  await save(job, next, next ? null : job.step === 'laden' ? progressOf.get(job.id) ?? null : null);
}

const lastError = new Map<number, string>();

/** Was die API antwortete, ohne Kopfzeilen und Rohtext. */
export function reason(err: unknown): string {
  try {
    return `${code(err)} ${(JSON.parse((err as { body: string }).body) as { message: string }).message}`;
  } catch {
    return (err as Error).message.split('\n')[0];
  }
}

const TIMEOUT: Partial<Record<Step, string>> = {
  laden: 'Das Backup liess sich nicht laden',
  anhalten: 'Die App liess sich nicht anhalten',
  tauschen: 'Der Stand liess sich nicht austauschen',
  starten: 'Mit dem Stand aus dem Backup startet nichts',
};

function giveUp(job: Job, reason: string): Step | 'done' | 'failed' {
  // die Daten sind da und die App schreibt schon hinein: nur noch melden, nie mehr zurücktauschen
  if (job.state.live) return 'done';
  job.error ??= reason;
  // bis hier hat sich am Projekt nichts geändert
  return job.step === 'pruefen' || job.step === 'laden' ? 'failed' : 'zurueck';
}

const progressOf = new Map<number, number>();

const STEPS: Record<Step, (k: Clients, job: Job, now: number) => Promise<Step | 'done' | 'failed' | undefined>> = {
  pruefen: async (k, job) => {
    const s = job.state;
    const mib = job.kind === 'folder' ? job.volume_mib : job.size_mib;
    if (!mib) throw new Stop(job.kind === 'folder' ? 'Lege zuerst wieder einen dauerhaften Ordner an' : 'Lege zuerst wieder eine Datenbank an');
    s.mib = mib;
    await checkQuota(k, job);
    const [kept] = await sql`SELECT 1 FROM project_volumes WHERE volume = ${job.source} AND project_id = ${job.project_id} AND kind = ${job.kind} AND kept_until > now()`;
    if (kept) {
      const pv = await find(k.core.readPersistentVolume({ name: job.source }));
      if (!pv || pv.metadata?.deletionTimestamp || pv.spec?.claimRef?.namespace !== namespaceOf(job.user)) throw new Stop('Dieses Backup gibt es nicht mehr, wähle ein anderes');
      s.volume = job.source;
      s.reuse = true;
      s.size = parseQuantity(pv.spec.capacity?.storage);
      checkSize(s);
      return 'anhalten';
    }
    // Shipli hat das schon geprüft. Hier nochmals und an Longhorns eigenen Angaben: sonst holte ein kompromittiertes Shipli
    // über einen gefälschten Eintrag die eigene Datenbank von Shipli oder zot in einen User-Namespace
    const backup = await find(k.custom.getNamespacedCustomObject({ ...LONGHORN, plural: 'backups', name: job.source }) as Promise<LonghornBackup>);
    // im neuen Cluster liest Longhorn die Liste erst nach und nach vom Ziel
    if (!backup) return job.state.spent! > 2 * MIN ? stop('Dieses Backup gibt es nicht mehr, wähle ein anderes') : undefined;
    const [owned] = await sql`SELECT 1 FROM project_volumes WHERE volume = ${backup.status?.volumeName ?? ''} AND project_id = ${job.project_id} AND kind = ${job.kind}`;
    if (!owned || !belongsTo(backup, job.user, job.project, job.kind)) throw new Stop('Dieses Backup gehört nicht zu diesem Projekt');
    if (backup.status?.state !== 'Completed' || !backup.status.url) throw new Stop('Dieses Backup ist nicht vollständig, wähle ein anderes');
    s.size = Number(backup.status.volumeSize);
    checkSize(s);
    s.url = backup.status.url;
    // mit Zufall: nach dem Zurückholen der Shipli-Datenbank fängt die Nummer wieder früher an
    s.volume = `${PREFIX}${job.id}-${randomBytes(4).toString('hex')}`;
    return 'laden';
  },

  laden: async (k, job) => {
    const s = job.state;
    const v = await find(k.custom.getNamespacedCustomObject({ ...LONGHORN, plural: 'volumes', name: s.volume! }) as Promise<LonghornVolume>);
    if (!v) {
      await k.custom.createNamespacedCustomObject({ ...LONGHORN, plural: 'volumes', body: {
        apiVersion: 'longhorn.io/v1beta2', kind: 'Volume', metadata: { name: s.volume, namespace: LONGHORN.namespace },
        // Anzahl Kopien: 0 heisst Standard von Longhorn (infra/manifests/longhorn.yaml)
        spec: { fromBackup: s.url, size: String(s.size), frontend: 'blockdev', dataEngine: 'v1', accessMode: 'rwo', numberOfReplicas: 0, staleReplicaTimeout: 30 },
      } });
      return undefined;
    }
    // Longhorn nimmt die letzte Grösse des Volumes, nicht die zur Zeit des Backups
    s.size = Number(v.spec.size);
    checkSize(s);
    const st = v.status;
    if (st?.robustness === 'faulted' || st?.conditions?.some((c) => c.type === 'Restore' && c.status === 'False' && c.reason === 'RestoreFailure')) throw new Stop('Das Backup liess sich nicht laden');
    if (st?.restoreInitiated && !st.restoreRequired && st.state === 'detached') return 'anhalten';
    const engines = await k.custom.listNamespacedCustomObject({ ...LONGHORN, plural: 'engines', labelSelector: `longhornvolume=${s.volume}` }) as { items: LonghornEngine[] };
    const parts = engines.items.flatMap((e) => Object.values(e.status?.restoreStatus ?? {})).map((r) => r.progress ?? 0);
    const progress = parts.length ? Math.round(parts.reduce((a, b) => a + b, 0) / parts.length) : 0;
    if (progress !== progressOf.get(job.id)) s.spent = 0;
    progressOf.set(job.id, progress);
    return undefined;
  },

  anhalten: async (k, job) => {
    const s = job.state;
    await scale(k, job, 0);
    const pods = await k.core.listNamespacedPod({ namespace: namespaceOf(job.user), labelSelector: `shipli/project=${job.project}` });
    if (pods.items.some((p) => p.status?.phase !== 'Succeeded' && p.status?.phase !== 'Failed')) return undefined;
    s.old ??= await mounted(k, job);
    for (const { volume } of s.old) {
      await k.core.patchPersistentVolume({ name: volume, body: { metadata: { labels: { [KEPT]: 'true' }, annotations: { [KEPT_UNTIL]: null } }, spec: { persistentVolumeReclaimPolicy: 'Retain' } } }, MERGE);
      // erst wenn es wirklich dort steht, darf der PVC weg
      const pv = await k.core.readPersistentVolume({ name: volume });
      if (pv.spec?.persistentVolumeReclaimPolicy !== 'Retain') return undefined;
    }
    for (const { volume } of s.old) {
      await sql`INSERT INTO project_volumes (volume, project_id, kind, replaced_at) VALUES (${volume}, ${job.project_id}, ${job.kind}, now())
        ON CONFLICT (volume) DO UPDATE SET replaced_at = now() WHERE project_volumes.project_id = ${job.project_id}`;
    }
    s.swapping = true;
    return 'tauschen';
  },

  tauschen: async (k, job, now) => ((await place(k, job, { volume: job.state.volume!, size: job.state.size! }, true, now)) ? 'starten' : undefined),

  starten: async (k, job, now) => {
    const s = job.state;
    if (job.kind === 'folder') {
      await growFolder(k, job);
      if (!(await start(k, job))) return 'done';
      // hängt der Ordner am Pod, ist das Dateisystem lesbar; ob die App damit klarkommt, ist ihre Sache
      const pods = await k.core.listNamespacedPod({ namespace: namespaceOf(job.user), labelSelector: `shipli/project=${job.project}` });
      return pods.items.some((p) => !p.metadata?.deletionTimestamp && p.status?.conditions?.some((c) => c.type === 'PodReadyToStartContainers' && c.status === 'True')) ? 'done' : undefined;
    }
    const cluster = dbOf(job.project);
    const c = await getCluster(k, job);
    if (!s.live) {
      // sah der Operator den PVC nicht, legte er eine leere Datenbank an
      if (!(await gone(k.batch.readNamespacedJob({ name: `${cluster}-1-initdb`, namespace: namespaceOf(job.user) })))) throw new Stop('Der Stand liess sich nicht austauschen');
      if (c?.status?.phase === 'Cluster is unrecoverable and needs manual intervention') throw new Stop('Mit dem Stand aus dem Backup startet nichts');
      if (!primaryReady(c)) return undefined;
      s.live = true;
      s.spent = 0;
      // vor dem Start der App gespeichert: nach einem Neustart hier darf nichts mehr zurücktauschen
      await save(job);
    }
    await start(k, job);
    // die zweite Instanz wird vom Primary geklont; gelingt das nicht, läuft die Datenbank trotzdem
    return (c?.status?.readyInstances ?? 0) >= dbInstances(job.replicas) || (s.spent ?? 0) > GIVE_UP_WAITING ? 'done' : undefined;
  },

  zurueck: async (k, job, now) => {
    const s = job.state;
    if (!s.swapping) {
      // es hängt noch alles, wie es war
      await start(k, job);
      return 'failed';
    }
    if (!s.back) {
      // die App kann schon versuchen, mit dem neuen Volume zu starten, und hielte es fest
      await scale(k, job, 0);
      const main = s.old?.find((o) => o.main);
      const pv = main && await k.core.readPersistentVolume({ name: main.volume });
      if (!(await place(k, job, main && { volume: main.volume, size: parseQuantity(pv?.spec?.capacity?.storage) }, false, now))) return undefined;
      s.back = true;
      if (!main) {
        // vorher war nichts eingehängt
        await start(k, job);
        return 'failed';
      }
    }
    // war die Datenbank schon vorher kaputt, wird sie auch jetzt nicht bereit
    if (job.kind === 'database' && !primaryReady(await getCluster(k, job)) && (s.spent ?? 0) < GIVE_UP_WAITING) return undefined;
    await start(k, job);
    return 'failed';
  },
};

const stop = (message: string): never => { throw new Stop(message); };
const primaryReady = (c?: CnpgCluster) => !!c && !c.metadata.deletionTimestamp && (c.status?.readyInstances ?? 0) >= 1 && !!c.status?.currentPrimary;
const getCluster = (k: Clients, job: Job) =>
  find(k.custom.getNamespacedCustomObject({ ...CNPG, namespace: namespaceOf(job.user), name: dbOf(job.project) }) as Promise<CnpgCluster>);

function checkSize(s: State): void {
  // sonst bekäme man mit einem grossen Ordner von früher mehr Platz, als die Quota zählt
  if (!(s.size! > 0) || s.size! > s.mib! * MIB) throw new Stop('Das Backup ist grösser als eingestellt. Stell zuerst die Grösse ein.');
}

/** Gehörte das Volume beim Backup dem PVC dieses Projekts? Longhorn hält Namespace und PVC im Backup fest. */
export function belongsTo(backup: LonghornBackup, user: string, project: string, kind: Kind): boolean {
  try {
    const k = JSON.parse(backup.status?.labels?.KubernetesStatus ?? '') as { namespace?: string; pvcName?: string };
    if (k.namespace !== namespaceOf(user) || !k.pvcName) return false;
    return kind === 'folder' ? k.pvcName === volumeOf(project) : k.pvcName.startsWith(`${dbOf(project)}-`) && /^\d+$/.test(k.pvcName.slice(dbOf(project).length + 1));
  } catch {
    return false;
  }
}

const dbPvcs = async (k: Clients, job: Job) =>
  (await k.core.listNamespacedPersistentVolumeClaim({ namespace: namespaceOf(job.user), labelSelector: `cnpg.io/cluster=${dbOf(job.project)}` })).items;
const folderPvc = (k: Clients, job: Job) => find(k.core.readNamespacedPersistentVolumeClaim({ name: volumeOf(job.project), namespace: namespaceOf(job.user) }));

/** Hat der User gerade Platz für den Tausch und den Weg zurück? Danach wäre es zu spät. */
async function checkQuota(k: Clients, job: Job): Promise<void> {
  const quota = await find(k.core.readNamespacedResourceQuota({ name: 'shipli-default', namespace: namespaceOf(job.user) }));
  if (!quota) return;
  const now = job.kind === 'folder' ? [await folderPvc(k, job)].filter((p) => !!p) : await dbPvcs(k, job);
  const count = job.kind === 'folder' ? 1 : dbInstances(job.replicas);
  const left = (key: string) => parseQuantity(quota.spec?.hard?.[key]) - parseQuantity(quota.status?.used?.[key]);
  const freed = now.reduce((n, p) => n + parseQuantity(p.spec?.resources?.requests?.storage), 0);
  if (left('requests.storage') < 0 || left('requests.storage') + freed < job.state.mib! * MIB * count || left('persistentvolumeclaims') + now.length < count) {
    throw new Stop('Dein Platz für Ordner und Datenbanken reicht nicht. Frag den Admin nach mehr.');
  }
}

/** Was jetzt eingehängt ist. */
async function mounted(k: Clients, job: Job): Promise<{ volume: string; main: boolean }[]> {
  if (job.kind === 'folder') {
    const pvc = await folderPvc(k, job);
    return pvc?.spec?.volumeName ? [{ volume: pvc.spec.volumeName, main: true }] : [];
  }
  const pvcs = (await dbPvcs(k, job)).filter((p) => p.spec?.volumeName).sort((a, b) => a.metadata!.name!.localeCompare(b.metadata!.name!));
  const primary = (await getCluster(k, job))?.status?.currentPrimary;
  const main = pvcs.find((p) => p.metadata!.name === primary) ?? pvcs[0];
  return pvcs.map((p) => ({ volume: p.spec!.volumeName!, main: p === main }));
}

async function scale(k: Clients, job: Job, replicas: number): Promise<boolean> {
  const at = { name: job.project, namespace: namespaceOf(job.user) };
  const now = await find(k.apps.readNamespacedDeploymentScale(at));
  if (!now) return false;
  if ((now.spec?.replicas ?? 0) !== replicas) await k.apps.patchNamespacedDeploymentScale({ ...at, body: { spec: { replicas } } }, MERGE);
  return true;
}

/** App wieder starten, ausser sie stand schon vorher; false: es gibt nichts zu starten. */
const start = async (k: Clients, job: Job) => (job.stopped || job.suspended ? false : scale(k, job, job.replicas));

type Target = { volume: string; size: number };

/**
 * Bringt target unter den PVC des Projekts (und bei der Datenbank unter einen neuen Cluster); true, wenn es dort ist.
 * forward: das Backup hinein, sonst der bisherige Stand zurück. Ohne target nur abräumen.
 */
async function place(k: Clients, job: Job, target: Target | undefined, forward: boolean, now: number): Promise<boolean> {
  const namespace = namespaceOf(job.user);
  const remove = (pvc: V1PersistentVolumeClaim) => (pvc.metadata!.deletionTimestamp ? undefined
    : find(k.core.deleteNamespacedPersistentVolumeClaim({ name: pvc.metadata!.name!, namespace, body: { preconditions: { uid: pvc.metadata!.uid } } })));

  if (job.kind === 'folder') {
    const pvc = await folderPvc(k, job);
    if (pvc && (pvc.metadata!.deletionTimestamp || pvc.spec?.volumeName !== target?.volume)) {
      await remove(pvc);
      return false;
    }
    if (!target) return true;
    return bind(k, job, target, pvc, { name: volumeOf(job.project), labels: labels(job.user, job.project) });
  }

  const name = dbOf(job.project);
  const cluster = await getCluster(k, job);
  if (cluster) {
    const isNew = cluster.metadata.annotations?.[ON_VOLUME] === job.state.volume;
    if (!cluster.metadata.deletionTimestamp && target && isNew === forward) return true;
    if (!cluster.metadata.deletionTimestamp) {
      await find(k.custom.deleteNamespacedCustomObject({ ...CNPG, namespace, name, propagationPolicy: 'Foreground' }));
    }
    return false;
  }
  if (!(await leftoversGone(k, job))) return false;
  const pvcs = await dbPvcs(k, job);
  const mine = pvcs.find((p) => p.spec?.volumeName === target?.volume && !p.metadata!.ownerReferences?.length && !p.metadata!.deletionTimestamp);
  const others = pvcs.filter((p) => p !== mine);
  if (others.length) {
    for (const p of others) await remove(p);
    return false;
  }
  if (!target) return true;
  const bound = await bind(k, job, target, mine, {
    name: `${name}-1`,
    // so findet der Operator das Volume und nimmt es als Instanz 1 (cluster_restore.go, getOrphanPVCs)
    labels: {
      'cnpg.io/cluster': name, 'cnpg.io/instanceName': `${name}-1`, 'cnpg.io/pvcRole': 'PG_DATA', 'app.kubernetes.io/managed-by': 'cloudnative-pg',
      'app.kubernetes.io/name': 'postgresql', 'app.kubernetes.io/component': 'database', 'app.kubernetes.io/instance': name,
    },
    annotations: { 'cnpg.io/nodeSerial': '1', 'cnpg.io/pvcStatus': 'ready' },
  });
  if (!bound) {
    job.state.boundAt = undefined;
    return false;
  }
  job.state.boundAt ??= now;
  // der Operator liest aus seinem Zwischenspeicher: sähe er den PVC dort noch nicht, liefe initdb
  if (now - job.state.boundAt < 10_000) return false;
  const body = dbManifests(job.user, job.project, job.state.mib!, job.replicas, { ips: [], port: 0 })[1];
  body.metadata!.annotations = { [ON_VOLUME]: target.volume };
  await k.custom.createNamespacedCustomObject({ ...CNPG, namespace, body });
  job.state.boundAt = undefined;
  return false;
}

/**
 * Was am alten Cluster hing, räumt Kubernetes erst nach ihm ab. Ein neuer mit demselben Namen übernähme es und verlöre es
 * kurz darauf, samt Service-Account und Passwort. Secrets kann der Dienst nicht lesen, darum löscht er sie, bis sie fehlen.
 */
async function leftoversGone(k: Clients, job: Job): Promise<boolean> {
  const namespace = namespaceOf(job.user);
  const name = dbOf(job.project);
  const pods = await k.core.listNamespacedPod({ namespace, labelSelector: `cnpg.io/cluster=${name}` });
  if (pods.items.length) return false;
  const left = await Promise.all([
    ...['-rw', '-r', '-ro'].map((x) => gone(k.core.readNamespacedService({ namespace, name: name + x }))),
    gone(k.core.readNamespacedServiceAccount({ namespace, name })),
    gone(k.rbac.readNamespacedRole({ namespace, name })),
    gone(k.rbac.readNamespacedRoleBinding({ namespace, name })),
    ...['', '-primary'].map((x) => gone(k.policy.readNamespacedPodDisruptionBudget({ namespace, name: name + x }))),
    gone(k.leases.readNamespacedLease({ namespace, name })),
    ...['-app', '-superuser', '-ca', '-server', '-replication'].map((x) => gone(k.core.deleteNamespacedSecret({ namespace, name: name + x }))),
  ]);
  return left.every(Boolean);
}

/** PV und PVC für target; pvc: der vorhandene, falls er schon auf target zeigt. */
async function bind(k: Clients, job: Job, target: Target, pvc: V1PersistentVolumeClaim | undefined, meta: { name: string; labels: Record<string, string>; annotations?: Record<string, string> }): Promise<boolean> {
  const namespace = namespaceOf(job.user);
  if (pvc) return pvc.status?.phase === 'Bound';
  const claimRef = { apiVersion: 'v1', kind: 'PersistentVolumeClaim', namespace, name: meta.name };
  const pv: V1PersistentVolume | undefined = await find(k.core.readPersistentVolume({ name: target.volume }));
  if (!pv) {
    // Beim Zurücktauschen ist das aufbewahrte Volume weg, aber den bisherigen Stand gibt es noch. Ein gewöhnlicher Fehler
    // zählte nicht zur Frist und hinge für immer
    if (job.state.reuse && job.step === 'tauschen') throw new Stop('Dieses Backup gibt es nicht mehr, wähle ein anderes');
    if (!target.volume.startsWith(PREFIX)) throw new Error(`PersistentVolume ${target.volume} fehlt`);
    await k.core.createPersistentVolume({ body: {
      apiVersion: 'v1', kind: 'PersistentVolume',
      metadata: { name: target.volume, labels: labels(job.user), annotations: { 'pv.kubernetes.io/provisioned-by': DRIVER } },
      spec: {
        capacity: { storage: String(target.size) }, accessModes: ['ReadWriteOnce'], volumeMode: 'Filesystem', storageClassName: STORAGE_CLASS, claimRef,
        // scheitert es, geht das Volume mit dem PVC wieder weg
        persistentVolumeReclaimPolicy: 'Delete',
        csi: { driver: DRIVER, fsType: 'ext4', volumeHandle: target.volume, volumeAttributes: { staleReplicaTimeout: '30' } },
      },
    } });
    return false;
  }
  const ref = pv.spec!.claimRef;
  if (ref?.uid || ref?.name !== meta.name) {
    // zeigt noch auf den gelöschten PVC; ohne uid darf ihn der neue übernehmen
    await k.core.patchPersistentVolume({ name: target.volume, body: { spec: { claimRef: { name: meta.name, uid: null, resourceVersion: null } } } }, MERGE);
    return false;
  }
  await k.core.createNamespacedPersistentVolumeClaim({ namespace, body: {
    apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { ...meta, namespace },
    spec: { accessModes: ['ReadWriteOnce'], storageClassName: pv.spec!.storageClassName ?? STORAGE_CLASS, volumeName: target.volume, resources: { requests: { storage: String(target.size) } } },
  } }).catch((err) => { if (code(err) !== 409) throw err; });
  return false;
}

/** Der Ordner kann seit dem Backup grösser eingestellt sein; bei der Datenbank zieht der Operator nach. */
async function growFolder(k: Clients, job: Job): Promise<void> {
  const pvc = await folderPvc(k, job);
  if (!pvc || parseQuantity(pvc.spec?.resources?.requests?.storage) >= job.state.mib! * MIB) return;
  await k.core.patchNamespacedPersistentVolumeClaim({ name: volumeOf(job.project), namespace: namespaceOf(job.user), body: { spec: { resources: { requests: { storage: `${job.state.mib}Mi` } } } } }, MERGE);
}

/** Wieder wie jedes andere PV: hängt es an keinem PVC mehr, löscht der CSI-Treiber das Volume samt Daten. */
const release = (k: Clients, volume: string) =>
  find(k.core.patchPersistentVolume({ name: volume, body: { metadata: { labels: { [KEPT]: null }, annotations: { [KEPT_UNTIL]: null } }, spec: { persistentVolumeReclaimPolicy: 'Delete' } } }, MERGE));

async function finish(k: Clients, job: Job, result: 'done' | 'failed'): Promise<void> {
  const s = job.state;
  const old = s.old ?? [];
  progressOf.delete(job.id);
  lastError.delete(job.id);
  if (result === 'done') {
    const until = new Date(Date.now() + KEEP_DAYS * 24 * 3600_000);
    const main = old.find((o) => o.main);
    if (main) await k.core.patchPersistentVolume({ name: main.volume, body: { metadata: { annotations: { [KEPT_UNTIL]: until.toISOString() } } } }, MERGE);
    // nur der letzte Stand bleibt liegen, sonst füllte wiederholtes Zurückholen die Disks
    const before = await sql<{ volume: string }[]>`SELECT volume FROM project_volumes WHERE project_id = ${job.project_id} AND kind = ${job.kind} AND kept_until IS NOT NULL AND volume <> ${main?.volume ?? ''}`;
    for (const v of new Set([...old.filter((o) => !o.main), ...before].map((o) => o.volume))) await release(k, v);
    await sql.begin(async (tx) => {
      await tx`UPDATE project_volumes SET kept_until = CASE WHEN volume = ${main?.volume ?? ''} THEN ${until}::timestamptz END WHERE project_id = ${job.project_id} AND kind = ${job.kind}`;
      await tx`INSERT INTO project_volumes (volume, project_id, kind) VALUES (${s.volume!}, ${job.project_id}, ${job.kind}) ON CONFLICT (volume) DO UPDATE SET replaced_at = NULL`;
      await tx`UPDATE restores SET status = 'done', progress = NULL, error = NULL, finished_at = now() WHERE id = ${job.id}`;
    });
    return;
  }
  for (const o of old) await release(k, o.volume);
  if (s.volume && !s.reuse) {
    // sein PVC ist schon weg oder kam nie; ohne PV bliebe das Volume sonst liegen
    await find(k.core.deletePersistentVolume({ name: s.volume }));
    await find(k.custom.deleteNamespacedCustomObject({ ...LONGHORN, plural: 'volumes', name: s.volume }));
    await sql`DELETE FROM project_volumes WHERE volume = ${s.volume}`;
  }
  await sql.begin(async (tx) => {
    if (old.length) await tx`UPDATE project_volumes SET replaced_at = NULL WHERE volume IN ${tx(old.map((o) => o.volume))} AND project_id = ${job.project_id}`;
    await tx`UPDATE restores SET status = 'failed', progress = NULL, error = ${job.error}, finished_at = now() WHERE id = ${job.id}`;
  });
}

/**
 * Ausgetauschte Volumes löschen, deren Zeit um ist. Massgebend ist das PV: die Datenbank kann inzwischen älter sein.
 * Eines, das gerade zurückgetauscht wird, bleibt bis zum Ende des Auftrags, auch wenn seine Frist dabei abläuft.
 */
export async function expireKept(k: Clients, now = new Date()): Promise<void> {
  const pvs = await k.core.listPersistentVolume({ labelSelector: `${KEPT}=true` });
  for (const pv of pvs.items) {
    const until = pv.metadata?.annotations?.[KEPT_UNTIL];
    if (!until || !(new Date(until) < now)) continue;
    const [inUse] = await sql`SELECT 1 FROM restores WHERE source = ${pv.metadata!.name!} AND status IN ('waiting', 'running')`;
    if (inUse) continue;
    await release(k, pv.metadata!.name!);
    await sql`UPDATE project_volumes SET kept_until = NULL WHERE volume = ${pv.metadata!.name!}`;
    console.log(`Ausgetauschtes Volume ${pv.metadata!.name} gelöscht, ${KEEP_DAYS} Tage nach dem Zurückholen`);
  }
}

/** Trägt ein, welches Volume welchem Projekt gehört und welche Backups es davon gibt. */
export async function syncBackups(k: Clients): Promise<void> {
  const [{ now }] = await sql<{ now: Date }[]>`SELECT now()`;
  const clusters = (await k.custom.listCustomObjectForAllNamespaces({ group: CNPG.group, version: CNPG.version, resourcePlural: CNPG.plural }) as { items: CnpgCluster[] }).items;
  const primaries = new Map(clusters.map((c) => [`${c.metadata.namespace}/${c.metadata.name}`, c.status?.currentPrimary]));
  const pvcs = (await k.core.listPersistentVolumeClaimForAllNamespaces()).items.filter((p) => p.metadata!.namespace!.startsWith('shipli-u-') && p.spec?.volumeName && !p.metadata!.deletionTimestamp);
  const seen = pvcs.flatMap((p) => {
    const { name, namespace, labels: l = {}, creationTimestamp } = p.metadata!;
    const row = { volume: p.spec!.volumeName!, user: namespace!.slice('shipli-u-'.length), created: creationTimestamp! };
    const cluster = l['cnpg.io/cluster'];
    if (cluster?.endsWith('-db')) return [{ ...row, project: cluster.slice(0, -3), kind: 'database' }];
    return l['shipli/project'] && name === volumeOf(l['shipli/project']) ? [{ ...row, project: l['shipli/project'], kind: 'folder' }] : [];
  });
  // älter als das Projekt: gehörte einem früheren mit demselben Namen
  if (seen.length) {
    await sql`INSERT INTO project_volumes (volume, project_id, kind)
      SELECT v.volume, p.id, v.kind FROM jsonb_to_recordset(${sql.json(seen as never)}) AS v(volume text, "user" text, project text, kind text, created timestamptz)
      JOIN users u ON u.name = v."user" JOIN projects p ON p.user_id = u.id AND p.name = v.project WHERE p.created_at < v.created
      ON CONFLICT DO NOTHING`;
  }

  // Kommt die Datenbank von Shipli aus einem Backup, kennt sie einen Tausch von danach nicht. Massgebend ist der Cluster:
  // was an einem PVC hängt, ist der heutige Stand, und ein ausgetauschtes PV trägt seine Frist bei sich.
  const idle = sql`NOT EXISTS (SELECT 1 FROM restores r WHERE r.project_id = v.project_id AND r.status IN ('waiting', 'running'))`;
  if (seen.length) await sql`UPDATE project_volumes v SET replaced_at = NULL, kept_until = NULL WHERE volume IN ${sql(seen.map((v) => v.volume))} AND replaced_at IS NOT NULL AND ${idle}`;
  const inUse = new Set(seen.map((v) => v.volume));
  for (const pv of (await k.core.listPersistentVolume({ labelSelector: `${KEPT}=true` })).items) {
    const until = pv.metadata!.annotations?.[KEPT_UNTIL];
    if (!until || inUse.has(pv.metadata!.name!)) continue;
    await sql`UPDATE project_volumes v SET kept_until = ${until}::timestamptz, replaced_at = coalesce(replaced_at, ${until}::timestamptz - ${KEEP_DAYS} * interval '1 day')
      WHERE volume = ${pv.metadata!.name!} AND kept_until IS NULL AND ${idle}`;
  }

  const all = (await k.custom.listNamespacedCustomObject({ ...LONGHORN, plural: 'backups' }) as { items: LonghornBackup[] }).items;
  await adopt(all);
  const owned = new Map((await sql<{ volume: string; kind: Kind; user: string; project: string }[]>`
    SELECT v.volume, v.kind, u.name AS "user", p.name AS project FROM project_volumes v JOIN projects p ON p.id = v.project_id JOIN users u ON u.id = p.user_id`).map((r) => [r.volume, r]));
  const known = new Set((await sql<{ name: string }[]>`SELECT name FROM volume_backups`).map((r) => r.name));
  for (const b of all) {
    const o = owned.get(b.status?.volumeName ?? '');
    if (known.delete(b.metadata.name) || !o || b.status?.state !== 'Completed' || !b.status.snapshotCreatedAt || !belongsTo(b, o.user, o.project, o.kind)) continue;
    const primary = primaries.get(`${namespaceOf(o.user)}/${dbOf(o.project)}`);
    const { pvcName, pvStatus, lastPVCRefAt } = JSON.parse(b.status.labels!.KubernetesStatus) as { pvcName: string; pvStatus?: string; lastPVCRefAt?: string };
    const main = o.kind === 'folder' || !primary || pvcName === primary;
    // Ein ausgetauschtes Volume ändert sich nicht mehr, auch wenn Longhorn es weiter sichert. Das Backup sagt selbst, bis
    // wann es an einem PVC hing: replaced_at fehlt, wenn die Datenbank von Shipli älter ist als der Tausch.
    const left = pvStatus !== 'Bound' && lastPVCRefAt ? lastPVCRefAt : null;
    await sql`INSERT INTO volume_backups (name, volume, at, size_mib, main)
      SELECT ${b.metadata.name}, volume, least(${b.status.snapshotCreatedAt}::timestamptz, ${left}::timestamptz, replaced_at), ${Math.ceil(Number(b.status.volumeSize) / MIB)}, ${main}
      FROM project_volumes WHERE volume = ${b.status.volumeName!} ON CONFLICT DO NOTHING`;
  }
  // was übrig ist, hat Longhorn aufgeräumt; antwortet es mit einer leeren Liste, ist eher das Ziel gerade weg
  if (all.length && known.size) await sql`DELETE FROM volume_backups WHERE name IN ${sql([...known])}`;
  if (all.length) await sql`INSERT INTO settings (key, value) VALUES (${SYNCED}, ${sql.json({ at: now.toISOString() })}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

/**
 * Volumes, die es nur noch als Backup gibt und die diese Datenbank nicht kennt: sie kommt aus einem Backup von vorher.
 * Dieselbe Regel wie oben bei den PVCs: der Name passt, und das erste Backup ist jünger als das Projekt. volumeCreated ist
 * trotz des Namens die Zeit des ersten Backups. Namen gelöschter Konten vergibt Shipli nie wieder (deleted_names).
 */
async function adopt(all: LonghornBackup[]): Promise<void> {
  // ein Volume aus einem gescheiterten Zurückholen war nie der Stand des Projekts
  const skip = new Set((await sql<{ volume: string }[]>`SELECT volume FROM project_volumes UNION SELECT state->>'volume' FROM restores WHERE status <> 'done' AND state->>'volume' IS NOT NULL`).map((r) => r.volume));
  const unknown = new Map(all.filter((b) => b.status?.state === 'Completed' && b.status.volumeName && b.status.volumeCreated && !skip.has(b.status.volumeName)).map((b) => [b.status!.volumeName!, b]));
  if (!unknown.size) return;
  const projects = await sql<{ id: number; user: string; name: string; created_at: Date }[]>`SELECT p.id, u.name AS "user", p.name, p.created_at FROM projects p JOIN users u ON u.id = p.user_id`;
  for (const [volume, b] of unknown) {
    for (const kind of ['folder', 'database'] as const) {
      const p = projects.find((x) => x.created_at < new Date(b.status!.volumeCreated!) && belongsTo(b, x.user, x.name, kind));
      if (p) await sql`INSERT INTO project_volumes (volume, project_id, kind) VALUES (${volume}, ${p.id}, ${kind}) ON CONFLICT DO NOTHING`;
    }
  }
}
