// Postgres pro Projekt (Phase 9): ein eigener CloudNativePG-Cluster im Namespace des Users, kein gemeinsamer Server.
// So gelten NetworkPolicy, Quota und PSA des Users auch für die Datenbank, und fremde Apps erreichen sie nicht.
import { AppsV1Api, CoreV1Api, CustomObjectsApi, DiscoveryV1Api, KubeConfig, KubernetesObjectApi, PatchStrategy, type KubernetesObject } from '@kubernetes/client-node';
import { sql } from './db.ts';
import { apply, appEnv, dbOf, defaultPod, deleteIfExists, labels, namespaceManifests, namespaceOf, quotaShortfall, scaleApp, validateEnvKey, volumeOf } from './deploy.ts';
import { getLimits } from './limits.ts';
import { getProject } from './projects.ts';
import { refuseRestoring } from './restore-lock.ts';
import type { User } from './auth.ts';

// gepinnt wie die anderen Images; ein Wechsel startet die Instanzen nacheinander neu (CNPG macht das Update selbst)
export const DB_IMAGE = 'ghcr.io/cloudnative-pg/postgresql:18.7-system-trixie';
export const DB_MEMORY = 512; // MiB Limit pro Instanz, zählt zum RAM des Users
export const DB_MIN_MIB = 512;
export const DB_MAX_MIB = 5120;

export type Database = { size_mib: number; env_name: string | null; created_at: Date };
export type DatabaseState = { phase: string; ready: number; instances: number; primary: string | null };
type ApiServer = { ips: string[]; port: number };

const kube = () => {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  return kc;
};

/** Die zweite Instanz übernimmt bei einem Ausfall, eine dritte bräuchte nur mehr Platz. In SQL: least(p.replicas, 2). */
export const dbInstances = (replicas: number) => Math.min(replicas, 2);

/** Zwei Instanzen: ein Commit gilt erst, wenn ihn auch die Replika hat, sonst fehlen nach einem Umschalten die letzten
 *  Sekunden. preferred: fällt die Replika aus, schreibt der Primary allein weiter. Mit einer Instanz lehnt CNPG es ab. */
const synchronous = (instances: number) => (instances > 1 ? { synchronous: { method: 'any', number: 1, dataDurability: 'preferred' } } : {});

const gb = (mib: number) => `${(mib / 1024).toLocaleString('de-CH', { maximumFractionDigits: 2 })} GB`;

/** Cluster samt der NetworkPolicy, die CNPG zusätzlich zu shipli-default braucht. */
export function dbManifests(user: string, project: string, sizeMib: number, replicas: number, api: ApiServer): KubernetesObject[] {
  const instances = dbInstances(replicas);
  const namespace = namespaceOf(user);
  const wal = `${Math.floor(sizeMib / 4)}MB`;
  return [
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: 'shipli-db', namespace, labels: labels(user) },
      spec: {
        // nur Pods von CNPG; die Labels der App-Pods setzt Shipli, ein User kann sich dieses nicht geben
        podSelector: { matchExpressions: [{ key: 'cnpg.io/cluster', operator: 'Exists' }] },
        policyTypes: ['Ingress', 'Egress'],
        // der Operator fragt den Stand der Instanzen ab; _from wie in namespaceManifests
        ingress: [{ _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'cnpg-system' } } }], ports: [{ protocol: 'TCP', port: 8000 }] }],
        // der Instance-Manager liest und schreibt seinen Cluster über die API; die liegt in einem privaten Netz,
        // das shipli-default sperrt, darum genau die API-Server und ihr Port
        egress: [{ to: api.ips.map((ip) => ({ ipBlock: { cidr: `${ip}/${ip.includes(':') ? 128 : 32}` } })), ports: [{ protocol: 'TCP', port: api.port }] }],
      },
    },
    {
      apiVersion: 'postgresql.cnpg.io/v1',
      kind: 'Cluster',
      // nicht shipli/project: der Service der App wählt seine Pods danach aus
      metadata: { name: dbOf(project), namespace, labels: { ...labels(user), 'shipli/database': project } },
      spec: {
        instances,
        imageName: DB_IMAGE,
        resources: { requests: { cpu: '50m', memory: '256Mi' }, limits: { memory: `${DB_MEMORY}Mi` } },
        storage: { size: `${sizeMib}Mi` },
        // Standard wäre 1 GB WAL, unbegrenzt für eine ausgefallene Replika und wal_keep_size 512 MB (CNPG): das füllt
        // ein kleines Volume, dann startet Postgres nicht mehr (landingpage-db 05.12.2026, 512 MiB voll)
        postgresql: { ...synchronous(instances), parameters: { max_wal_size: wal, max_slot_wal_keep_size: wal, wal_keep_size: wal } },
        // toter Node: Ersatz nach 30 s statt 5 min, wie bei den Apps
        affinity: { tolerations: ['not-ready', 'unreachable'].map((t) => ({ key: `node.kubernetes.io/${t}`, operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 30 })) },
      },
    },
  ] as unknown as KubernetesObject[];
}

/** Adressen der API-Server (k3s: jeder Server-Node auf 6443), aus dem EndpointSlice des Service kubernetes. */
async function apiServer(kc: KubeConfig): Promise<ApiServer> {
  const slice = await kc.makeApiClient(DiscoveryV1Api).readNamespacedEndpointSlice({ name: 'kubernetes', namespace: 'default' });
  const ips = (slice.endpoints ?? []).flatMap((e) => e.addresses);
  const port = slice.ports?.[0]?.port;
  if (!ips.length || !port) throw new Error('Adresse der Kubernetes-API nicht gefunden');
  return { ips, port };
}

/** Was die Datenbank in der Quota belegt (Pods der Instanzen, Volumes zählt checkStorage über volume_limit). */
export function dbPods(user: string, limits: Parameters<typeof defaultPod>[1], instances: number): Record<string, string> {
  const pod = defaultPod(user, limits);
  return {
    'requests.cpu': `${50 * instances}m`,
    'limits.cpu': `${parseInt(pod['limits.cpu']) * instances}m`,
    'limits.memory': `${DB_MEMORY * instances}Mi`,
    'limits.ephemeral-storage': `${parseInt(pod['limits.ephemeral-storage']) * instances}Mi`,
    pods: String(instances),
  };
}

const QUOTA_NAMES: Record<string, string> = {
  'requests.cpu': 'CPU', 'limits.cpu': 'CPU', 'limits.memory': 'RAM', 'limits.ephemeral-storage': 'Speicher', pods: 'Pods',
};

export async function getDatabase(userId: number, projectId: number): Promise<Database | undefined> {
  const [d] = await sql<Database[]>`SELECT d.size_mib, d.env_name, d.created_at FROM project_databases d JOIN projects p ON p.id = d.project_id
    WHERE d.project_id = ${projectId} AND p.user_id = ${userId}`;
  return d;
}

/** Legt den Cluster an; Betriebsart wie das Projekt (eine Kopie 1 Instanz, sonst 2). */
export async function createDatabase(user: User, projectId: number, sizeMib: number, envName: string | null = null): Promise<void> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (!Number.isSafeInteger(sizeMib) || sizeMib < DB_MIN_MIB || sizeMib > DB_MAX_MIB) throw new Error(`Grösse: ${gb(DB_MIN_MIB)} bis ${gb(DB_MAX_MIB)}`);
  if (envName) validateEnvKey(envName);
  const instances = dbInstances(project.replicas);
  const kc = kube();
  const limits = await getLimits(user.id);

  // RAM, CPU und Pods vorher prüfen: sonst hängt der Cluster ohne Meldung beim Anlegen der Pods
  const quota = await kc.makeApiClient(CoreV1Api).readNamespacedResourceQuota({ name: 'shipli-default', namespace: namespaceOf(user.name) }).catch(() => undefined);
  const short = quotaShortfall(user.name, limits, quota?.status, dbPods(user.name, limits, instances));
  if (short) {
    const what = QUOTA_NAMES[short.key] ?? short.key;
    throw new Error(`Für die Datenbank reicht dein ${what} nicht (sie braucht ${DB_MEMORY} MiB RAM pro Instanz, ${instances === 2 ? 'im Cluster-Modus zwei' : 'eine'}). Stoppe oder lösche etwas, oder frag den Admin nach mehr.`);
  }

  await sql.begin(async (tx) => {
    // FOR UPDATE: zwei gleichzeitige Anfragen können die Grenze nicht gemeinsam überschreiten
    const [u] = await tx<{ limit: number; used: number }[]>`
      SELECT u.volume_limit AS limit, (${allocatedMib(user.id)}) AS used FROM users u WHERE u.id = ${user.id} FOR UPDATE`;
    const need = sizeMib * instances;
    if (u.used + need > u.limit) {
      throw new Error(`Ordner und Datenbanken dürfen zusammen ${gb(u.limit)} haben, frei sind noch ${gb(u.limit - u.used)}${instances > 1 ? `; im Cluster-Modus zählt die Datenbank doppelt (${gb(need)})` : ''}. Frag den Admin nach mehr.`);
    }
    try {
      await tx`INSERT INTO project_databases (project_id, size_mib) VALUES (${projectId}, ${sizeMib})`;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw new Error('Dieses Projekt hat schon eine Datenbank');
      throw err;
    }
  });
  try {
    const objects = KubernetesObjectApi.makeApiClient(kc);
    for (const obj of [...namespaceManifests(user.name, limits), ...dbManifests(user.name, project.name, sizeMib, instances, await apiServer(kc))]) await apply(objects, obj);
  } catch (err) {
    // ohne Cluster soll auch keine Zeile stehen bleiben, sonst blockiert sie einen zweiten Versuch
    await sql`DELETE FROM project_databases WHERE project_id = ${projectId}`;
    throw err;
  }
  // erst jetzt: scheitert das Anlegen, hat kein Deploy inzwischen die Variable ausgerollt
  if (envName) await setDatabaseEnv(user, projectId, envName);
}

/** Zugeteilte MiB (Ordner plus Datenbanken mal Instanzen) eines Users; zählt gegen volume_limit. */
export const allocatedMib = (userId: number) => sql`
  SELECT (coalesce(sum(p.volume_mib), 0) + coalesce(sum(d.size_mib * least(p.replicas, 2)), 0))::int FROM projects p
  LEFT JOIN project_databases d ON d.project_id = p.id WHERE p.user_id = ${userId}`;

/** Stand aus dem Cluster-Objekt; undefined, wenn es (noch) keines gibt. */
export async function databaseState(user: string, project: string): Promise<DatabaseState | undefined> {
  try {
    const c = await kube().makeApiClient(CustomObjectsApi).getNamespacedCustomObject({
      group: 'postgresql.cnpg.io', version: 'v1', namespace: namespaceOf(user), plural: 'clusters', name: dbOf(project),
    }) as { spec: { instances: number }; status?: { phase?: string; readyInstances?: number; currentPrimary?: string } };
    return { phase: c.status?.phase ?? 'wird angelegt', ready: c.status?.readyInstances ?? 0, instances: c.spec.instances, primary: c.status?.currentPrimary ?? null };
  } catch (err) {
    if ((err as { code?: number }).code === 404) return undefined;
    throw err;
  }
}

/** Bereit heisst: alle Instanzen laufen und CNPG meldet den Cluster gesund. */
export const isReady = (s?: DatabaseState) => !!s && s.ready === s.instances && s.phase === 'Cluster in healthy state';

type Copies = { name: string; replicas: number; url: string | null; stopped: boolean };

/** Ob mehr Pods Platz haben, bevor setReplicas die neue Zahl speichert. false: noch nie etwas gestartet, der erste Deploy nimmt sie. */
export async function checkCopies(user: User, project: Copies, database: boolean, replicas: number): Promise<boolean> {
  const core = kube().makeApiClient(CoreV1Api);
  const namespace = namespaceOf(user.name);
  const missing = (err: unknown) => { if ((err as { code?: number }).code === 404) return undefined; throw err; };
  const quota = await core.readNamespacedResourceQuota({ name: 'shipli-default', namespace }).catch(missing);
  if (!quota) return false;
  if (replicas > project.replicas) {
    // removeVolume wirkt erst mit dem nächsten Deploy; bis dahin fände die zweite Kopie den Ordner belegt
    if (await core.readNamespacedPersistentVolumeClaim({ name: volumeOf(project.name), namespace }).catch(missing)) throw new Error('Der entfernte Ordner hängt noch an der App. Zuerst deployen, dann die Kopien ändern.');
    const limits = await getLimits(user.id);
    const copies = project.url && !project.stopped ? replicas - project.replicas : 0;
    const db = dbPods(user.name, limits, database ? dbInstances(replicas) - dbInstances(project.replicas) : 0);
    // beide rechnen in denselben Einheiten
    const need = Object.fromEntries(Object.entries(defaultPod(user.name, limits)).map(([key, v]) => [key, v.replace(/^\d+/, (n) => String(Number(n) * copies + parseInt(db[key])))]));
    const short = quotaShortfall(user.name, limits, quota.status, need);
    if (short) throw new Error(`Für ${replicas} Kopien reicht dein ${QUOTA_NAMES[short.key] ?? short.key} nicht. Stoppe oder lösche etwas, oder frag den Admin nach mehr.`);
  }
  return true;
}

export async function scaleDatabase(user: User, project: string, instances: number): Promise<void> {
  // in einem Patch: mit einer Instanz lehnt CNPG synchronous ab
  const patch = { apiVersion: 'postgresql.cnpg.io/v1', kind: 'Cluster', metadata: { name: dbOf(project), namespace: namespaceOf(user.name) }, spec: { instances, postgresql: { synchronous: null, ...synchronous(instances) } } };
  await KubernetesObjectApi.makeApiClient(kube()).patch(patch as KubernetesObject, undefined, undefined, 'shipli', undefined, PatchStrategy.MergePatch).catch((err) => {
    throw (err as { code?: number }).code === 404 ? new Error('Die Datenbank wird gerade angelegt oder gelöscht, gleich nochmals versuchen') : err;
  });
}

/** Bringt den Cluster auf project.replicas, ohne neuen Build: zuerst die Datenbank, dann die App. Wiederholen schadet nicht. */
export async function scaleCopies(user: User, project: Copies, database: boolean): Promise<void> {
  const objects = KubernetesObjectApi.makeApiClient(kube());
  // die Quota im Cluster kann noch von einer älteren Version sein, mit weniger Pods
  if (project.replicas > 1) for (const obj of namespaceManifests(user.name, await getLimits(user.id))) await apply(objects, obj);
  if (database) await scaleDatabase(user, project.name, dbInstances(project.replicas));
  if (project.url) await scaleApp(user.name, project.name, project.stopped ? 0 : project.replicas);
}

/** Variable mit der Verbindungs-URL setzen oder entfernen (null); rollt die App ohne neuen Build neu aus. */
export async function setDatabaseEnv(user: User, projectId: number, envName: string | null): Promise<void> {
  if (envName) validateEnvKey(envName);
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  const [d] = await sql`UPDATE project_databases SET env_name = ${envName} WHERE project_id = ${projectId} RETURNING 1`;
  if (!d) throw new Error('Dieses Projekt hat keine Datenbank');
  await patchAppEnv(user, projectId, project.name);
}

/**
 * Bringt die Variablen des App-Containers auf den Stand von project_databases; ein noch nie deploytes Projekt bekommt sie
 * beim ersten Deploy. Liest danach nochmals: wer die Zeile ändert, patcht erst nachher, so gewinnt immer der letzte Stand.
 */
export async function patchAppEnv(user: User, projectId: number, project: string): Promise<void> {
  const apps = kube().makeApiClient(AppsV1Api);
  const read = async () => (await getDatabase(user.id, projectId))?.env_name ?? null;
  for (let env = await read(), patched: string | null | undefined; env !== patched; env = await read()) {
    await apps.patchNamespacedDeployment({
      name: project, namespace: namespaceOf(user.name), body: [{ op: 'replace', path: '/spec/template/spec/containers/0/env', value: appEnv(project, env) }],
    }).catch((err) => { if ((err as { code?: number }).code !== 404) throw err; });
    patched = env;
  }
}

/** Löscht Cluster, Volumes und Daten; vorher die Variable, sonst startet ein neuer App-Pod ohne ihr Secret nicht. */
export async function deleteDatabase(user: User, projectId: number, confirm: string): Promise<void> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (confirm.trim() !== project.name) throw new Error(`Zum Löschen genau "${project.name}" eintippen`);
  if (!(await getDatabase(user.id, projectId))) throw new Error('Dieses Projekt hat keine Datenbank');
  await refuseRestoring(sql, user.id, projectId);
  // auch in der Zeile, sonst bringt ein laufender Deploy sie zurück; immer, falls ein früherer Versuch nur die Zeile schaffte
  await setDatabaseEnv(user, projectId, null);
  // zuerst im Cluster: schlägt das fehl, bleibt die Zeile und Löschen lässt sich wiederholen
  await deleteIfExists(KubernetesObjectApi.makeApiClient(kube()), 'postgresql.cnpg.io/v1', 'Cluster', dbOf(project.name), namespaceOf(user.name));
  await sql`DELETE FROM project_databases WHERE project_id = ${projectId}`;
}

/** Beim Start von Shipli: Datenbanken im Cluster-Modus, die vor der synchronen Kopie angelegt wurden, stellen um (ohne
 *  Neustart, Postgres lädt nur die Konfiguration neu). Ein Patch statt apply: der legte einen gelöschten Cluster neu an. */
export async function refreshDatabases(): Promise<void> {
  const objects = KubernetesObjectApi.makeApiClient(kube());
  const dbs = await sql<{ user: string; project: string; replicas: number }[]>`
    SELECT u.name AS user, p.name AS project, p.replicas FROM project_databases d JOIN projects p ON p.id = d.project_id JOIN users u ON u.id = p.user_id
    WHERE p.replicas > 1`;
  for (const { user, project, replicas } of dbs) {
    const patch = { apiVersion: 'postgresql.cnpg.io/v1', kind: 'Cluster', metadata: { name: dbOf(project), namespace: namespaceOf(user) }, spec: { postgresql: synchronous(replicas) } };
    await objects.patch(patch as KubernetesObject, undefined, undefined, 'shipli', undefined, PatchStrategy.MergePatch).catch((err) => {
      // wird gerade angelegt oder gelöscht; ein Fehler bei einer Datenbank hält die anderen nicht auf
      if ((err as { code?: number }).code !== 404) console.warn(`Datenbank ${user}/${project}: ${(err as Error).message}`);
    });
  }
}

/** Beim Start von Shipli: bestehende Namespaces bekommen die Policies der neuen Version sofort statt beim nächsten Deploy. */
export async function refreshPolicies(): Promise<void> {
  const kc = kube();
  const objects = KubernetesObjectApi.makeApiClient(kc);
  const core = kc.makeApiClient(CoreV1Api);
  const users = await sql<{ id: number; name: string; project: string | null }[]>`
    SELECT u.id, u.name, (SELECT p.name FROM project_databases d JOIN projects p ON p.id = d.project_id WHERE p.user_id = u.id LIMIT 1) AS project FROM users u`;
  for (const u of users) {
    try {
      await core.readNamespace({ name: namespaceOf(u.name) });
      const policies = [...namespaceManifests(u.name, await getLimits(u.id)), ...(u.project ? dbManifests(u.name, u.project, DB_MIN_MIB, 1, await apiServer(kc)) : [])];
      for (const obj of policies) if (obj.kind === 'NetworkPolicy') await apply(objects, obj);
    } catch (err) {
      // ohne Namespace noch nie deployt; ein Fehler bei einem User hält die anderen nicht auf
      if ((err as { code?: number }).code !== 404) console.warn(`Policies von ${u.name}: ${(err as Error).message}`);
    }
  }
}

/** Vor jedem Deploy: Policy neu, falls sich die Adressen der API-Server geändert haben (Node ersetzt). */
export async function refreshDbPolicy(user: string, project: string, db: Database, instances: number): Promise<void> {
  const kc = kube();
  const [policy] = dbManifests(user, project, db.size_mib, instances, await apiServer(kc));
  await apply(KubernetesObjectApi.makeApiClient(kc), policy);
}
