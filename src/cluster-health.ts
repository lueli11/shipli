// Was im Cluster stört: aus dem gelesenen Stand (src/cluster-alarm.ts) werden Zustände mit Fristen. Rechnet nur, liest nichts.
import type { V1Node } from '@kubernetes/client-node';
import { DAY, MIN, type Condition } from './watch.ts';

type KubeCondition = { type: string; status: string; reason?: string; message?: string; lastTransitionTime?: string };
export type LonghornNode = {
  metadata: { name: string };
  spec?: { allowScheduling?: boolean; disks?: Record<string, { path?: string; allowScheduling?: boolean; evictionRequested?: boolean; storageReserved?: number }> };
  status?: { conditions?: KubeCondition[] | null; diskStatus?: Record<string, { conditions?: KubeCondition[] | null; storageAvailable?: number; storageMaximum?: number; storageScheduled?: number }> | null };
};
export type LonghornVolume = { metadata: { name: string }; status?: { state?: string; robustness?: string; kubernetesStatus?: { namespace?: string; pvcName?: string } } };
export type DbCluster = {
  metadata: { name: string; namespace: string; annotations?: Record<string, string>; labels?: Record<string, string>; deletionTimestamp?: string };
  spec: { instances: number };
  status?: { readyInstances?: number; currentPrimary?: string; instancesStatus?: Record<string, string[] | undefined> };
};
export type Certificate = {
  metadata: { name: string; namespace: string; labels?: Record<string, string>; creationTimestamp?: string };
  spec: { dnsNames?: string[] };
  status?: { notBefore?: string; notAfter?: string; renewalTime?: string; conditions?: KubeCondition[] };
};
/** Zertifikat einer Shipli-Adresse (httpsOf in src/deploy.ts), nicht einer eigenen Domain. */
export const isAppCert = (c: Certificate) => c.metadata.namespace.startsWith('shipli-u-') && c.metadata.name.endsWith('--https');
/** Letzte Messung der Node-Platte in Bytes; free: was Kubernetes als frei zählt. */
export type Disk = { node: string; used: number; free: number | null; total: number };
/** Projekte und ihre Domains aus der Datenbank von Shipli. quiet: gestoppt oder der User gesperrt. */
export type ProjectRow = { id: number; name: string; user: string; user_id: number; quiet: boolean };
export type DomainRow = { id: number; name: string; project_id: number };
/** Belegung von Ordner und Datenbank eines Projekts in Bytes (letzte Messung). */
export type Fill = { project_id: number; what: 'folder' | 'db'; used: number; total: number };
/** Zeigt die Domain auf Shipli? ok: ja oder nicht feststellbar, dann ist es Sache des Admins. */
export type Dns = { ok: boolean; text: string };

export type World = {
  nodes: V1Node[];
  disks: Disk[];
  longhornNodes: LonghornNode[];
  volumes: LonghornVolume[];
  /** Einstellungen von Longhorn in Prozent: Überbuchung und was auf einer Platte frei bleiben muss. */
  overProvisioning: number;
  minimalAvailable: number;
  clusters: DbCluster[];
  certificates: Certificate[];
  projects: ProjectRow[];
  domains: DomainRow[];
  dns: Map<string, Dns>;
  fills: Fill[];
};

const is = (list: KubeCondition[] | null | undefined, type: string) => list?.find((c) => c.type === type)?.status === 'True';
const gb = (bytes: number) => String(Math.round((bytes / 2 ** 30) * 10) / 10);
const day = (at: string) => new Date(at).toISOString().slice(0, 10);

// Belegt so gerechnet wie im Kubelet: alles, was nicht frei ist, samt der für root reservierten 5 %.
// Ab 85 % löscht das Kubelet alle fünf Minuten unbenutzte Images, bis 80 % erreicht sind. Bleibt es darüber, half das
// nicht. Ab 95 % (k3s: nodefs.available<5%) meldet es DiskPressure und beendet Pods; kritisch heisst: kurz davor.
const DISK = { on: 85, off: 82, after: 15 * MIN };
const DISK_CRITICAL = { on: 90, off: 87, after: 2 * MIN };
// eigene Platte von Longhorn (shipli add-disk): die misst das Kubelet nicht, und ist sie voll, fallen Kopien aus
const EXTRA_DISK = { on: 90, off: 87, after: 2 * MIN };
const FILL = { on: 85, off: 80, after: 10 * MIN };
const FILL_CRITICAL = { on: 95, off: 92, after: 2 * MIN };
// cert-manager erneuert nach zwei Dritteln der Laufzeit und wiederholt Fehlversuche mit wachsendem Abstand
const RENEW_LATE = 3 * DAY;
const CERT_CRITICAL = 7 * DAY;

/** Projekt zu einem Volume: <projekt>-data oder <projekt>-db-<n>. */
const projectOfPvc = (pvc: string) => pvc.replace(/-(data|db-\d+)$/, '');

/** Name des Volumes, wie es der Admin kennt. */
const volumeName = (v: LonghornVolume) => {
  const k = v.status?.kubernetesStatus;
  return k?.pvcName ? `${k.namespace}/${k.pvcName}` : v.metadata.name;
};

/** Wann ein Zertifikat hätte erneuert sein sollen; undefined, solange noch keines ausgestellt ist. */
export function renewalOverdue(c: Certificate, now: number): boolean {
  const { notAfter, notBefore, renewalTime } = c.status ?? {};
  if (!notAfter) return false;
  const end = Date.parse(notAfter);
  const renew = renewalTime ? Date.parse(renewalTime) : end - (end - Date.parse(notBefore ?? notAfter)) / 3;
  return now > Math.min(renew + RENEW_LATE, end);
}

/** tracked: steht dieser Zustand schon da? Dann gilt die tiefere Schwelle, sonst flattert er an der Grenze. */
export function conditionsOf(w: World, tracked: (name: string) => boolean, now: number): Condition[] {
  const out: Condition[] = [];
  const over = (name: string, value: number, level: { on: number; off: number }) => value >= (tracked(name) ? level.off : level.on);
  const byId = new Map(w.projects.map((p) => [p.id, p]));
  const quiet = new Set(w.projects.filter((p) => p.quiet).map((p) => `shipli-u-${p.user}/${p.name}`));

  // ---- Nodes. Ein für Wartung gesperrter Node (cordon, z. B. shipli update-nodes) bekommt länger Zeit, und solange
  // einer gesperrt ist, auch Volumes und Datenbanken: sie holen nach jedem Neustart erst wieder auf
  const maintenance = w.nodes.some((n) => n.spec?.unschedulable) ? 2 : 1;
  const readyNodes = new Set<string>();
  for (const n of w.nodes) {
    const node = n.metadata!.name!;
    const cordoned = !!n.spec?.unschedulable;
    const cond = (type: string) => n.status?.conditions?.find((c) => c.type === type);
    const ready = cond('Ready');
    if (ready?.status === 'True') readyNodes.add(node);
    else out.push({ source: 'nodes', name: `node:${node}`, critical: true, after: cordoned ? 30 * MIN : 5 * MIN, at: ready?.lastTransitionTime, text: (s) => `Node ${node} ist nicht bereit seit ${s}` });
    // das Kubelet hält jeden dieser Zustände mindestens fünf Minuten: zehn heisst, es war mehr als ein kurzer Ausschlag
    for (const [type, text, critical] of [
      ['MemoryPressure', 'zu wenig Arbeitsspeicher, Kubernetes beendet dort Apps', false],
      ['DiskPressure', 'Platte voll, Kubernetes beendet dort Apps', true],
      ['PIDPressure', 'zu viele Prozesse', false],
    ] as const) {
      const c = cond(type);
      if (c?.status === 'True') out.push({ source: 'nodes', name: `${type}:${node}`, critical, after: cordoned ? 30 * MIN : 10 * MIN, at: c.lastTransitionTime, text: (s) => `Node ${node}: ${text}, seit ${s}` });
    }
    const disk = w.disks.find((d) => d.node === node);
    if (!disk?.total) {
      if (ready?.status === 'True') out.push({ source: 'nodes', name: `unmeasured:${node}`, after: 20 * MIN, text: (s) => `Node ${node} liefert keine Messwerte seit ${s}` });
      continue;
    }
    const used = 100 * (disk.free === null ? disk.used / disk.total : 1 - disk.free / disk.total);
    const [full, critical] = [`disk:${node}`, `disk-critical:${node}`];
    if (over(full, used, DISK)) out.push({ source: 'nodes', name: full, after: DISK.after, hiddenBy: critical, text: () => `Node ${node}: Platte zu ${Math.round(used)} % voll, alte Images zu löschen reicht nicht mehr` });
    if (over(critical, used, DISK_CRITICAL)) out.push({ source: 'nodes', name: critical, critical: true, after: DISK_CRITICAL.after, text: () => `Node ${node}: Platte zu ${Math.round(used)} % voll, ab 95 % beendet Kubernetes dort Apps` });
  }

  // ---- Longhorn: Platz. Ein ausgefallener Node ist oben schon gemeldet
  for (const n of w.longhornNodes) {
    const node = n.metadata.name;
    if (!readyNodes.has(node)) continue;
    if (!is(n.status?.conditions, 'Ready')) {
      const reason = n.status?.conditions?.find((c) => c.type === 'Ready')?.reason;
      if (reason !== 'KubernetesNodePressure') out.push({ source: 'longhorn', name: `longhorn:${node}`, after: 15 * MIN * maintenance, text: (s) => `Longhorn ist auf Node ${node} nicht bereit seit ${s}` });
      continue;
    }
    const open: { blocked: boolean; full: boolean; tight: boolean; free: number; max: number; scheduled: number; limit: number }[] = [];
    const [noRoom, little] = [`longhorn-full:${node}`, `longhorn-tight:${node}`];
    for (const [disk, spec] of Object.entries(n.spec?.disks ?? {})) {
      const st = n.status?.diskStatus?.[disk];
      if (!st) continue;
      const path = (spec.path ?? disk).replace(/\/+$/, '');
      if (!is(st.conditions, 'Ready')) {
        out.push({ source: 'longhorn', name: `longhorn-disk:${node}${path}`, critical: true, after: 10 * MIN, text: (s) => `Longhorn: Platte ${path} auf Node ${node} antwortet nicht seit ${s}` });
        continue;
      }
      const [free, max, scheduled] = [st.storageAvailable ?? 0, st.storageMaximum ?? 0, st.storageScheduled ?? 0];
      if (!max) continue;
      const percent = 100 * (1 - free / max);
      const extra = `longhorn-disk-full:${node}${path}`;
      // die Standardplatte liegt auf der Platte des Nodes, die steht oben
      if (path !== '/var/lib/longhorn' && over(extra, percent, EXTRA_DISK)) {
        out.push({ source: 'longhorn', name: extra, critical: true, after: EXTRA_DISK.after, text: () => `Longhorn: Platte ${path} auf Node ${node} zu ${Math.round(percent)} % voll, ist sie ganz voll, fallen Volumes aus` });
      }
      // von Hand gesperrt oder wird gerade geräumt: Absicht
      if (!n.spec?.allowScheduling || !spec.allowScheduling || spec.evictionRequested) continue;
      const limit = ((max - (spec.storageReserved ?? 0)) * w.overProvisioning) / 100;
      const least = (spare: number) => free < (max * (w.minimalAvailable + spare)) / 100;
      const blocked = !is(st.conditions, 'Schedulable');
      open.push({
        blocked, free, max, scheduled, limit,
        full: blocked || (tracked(noRoom) && (least(2) || scheduled > limit * 0.98)),
        tight: blocked || (tracked(little) ? least(8) || scheduled > limit * 0.87 : least(5) || scheduled > limit * 0.9),
      });
    }
    // solange eine Platte des Nodes noch Platz hat, legt Longhorn dort ab
    if (!open.length || !open.every((d) => d.tight)) continue;
    const sum = (key: 'free' | 'max' | 'scheduled' | 'limit') => gb(open.reduce((n, d) => n + d[key], 0));
    const room = `(frei ${sum('free')} von ${sum('max')} GB, zugeteilt ${sum('scheduled')} von ${sum('limit')} GB)`;
    out.push({ source: 'longhorn', name: little, after: 15 * MIN, hiddenBy: noRoom, text: () => `Longhorn: auf Node ${node} wird der Platz für Volumes knapp ${room}` });
    if (open.every((d) => d.full)) out.push({ source: 'longhorn', name: noRoom, after: 10 * MIN, text: () => `Longhorn: auf Node ${node} hat kein weiteres Volume Platz ${room}` });
  }

  // ---- Longhorn: Volumes. Abgelöst heisst robustness unknown und ist normal (App gestoppt, Dump gerade fertig);
  // ein ausgefallenes löst Longhorn selbst ab, darum zählt faulted in jedem Zustand
  for (const v of w.volumes) {
    const k = v.status?.kubernetesStatus;
    if (k?.pvcName && quiet.has(`${k.namespace}/${projectOfPvc(k.pvcName)}`)) continue;
    const name = volumeName(v);
    if (v.status?.robustness === 'faulted') out.push({ source: 'longhorn', name: `faulted:${v.metadata.name}`, critical: true, after: 0, text: () => `Volume ${name} ist ausgefallen, keine seiner Kopien ist lesbar` });
    // Longhorn wartet zehn Minuten auf die alte Kopie, bevor es eine neue baut; das braucht je nach Grösse nochmals so lange
    else if (v.status?.robustness === 'degraded') out.push({ source: 'longhorn', name: `degraded:${v.metadata.name}`, after: 30 * MIN * maintenance, text: (s) => `Volume ${name} hat nicht alle Kopien seit ${s}` });
  }

  // ---- Datenbanken (CloudNativePG)
  for (const c of w.clusters) {
    const { name, namespace, annotations, labels, deletionTimestamp } = c.metadata;
    if (deletionTimestamp || annotations?.['cnpg.io/hibernation'] === 'on') continue;
    if (quiet.has(`${namespace}/${labels?.['shipli/database'] ?? name.replace(/-db$/, '')}`)) continue;
    const db = `${namespace}/${name}`;
    const { readyInstances = 0, currentPrimary, instancesStatus } = c.status ?? {};
    // currentPrimary nennt nach einem Ausfall noch die alte Instanz, bis umgeschaltet ist
    const primary = readyInstances > 0 && !!currentPrimary && (!instancesStatus || !!instancesStatus.healthy?.includes(currentPrimary));
    if (!primary) out.push({ source: 'cnpg', name: `primary:${db}`, critical: true, after: 10 * MIN * maintenance, text: (s) => `Datenbank ${db} hat keine Primary und antwortet nicht seit ${s}` });
    if (readyInstances < c.spec.instances) {
      out.push({ source: 'cnpg', name: `instances:${db}`, after: 30 * MIN * maintenance, hiddenBy: `primary:${db}`, text: (s) => `Datenbank ${db}: nur ${readyInstances} von ${c.spec.instances} Instanzen bereit seit ${s}` });
    }
  }

  // ---- Zertifikate. Zeigt die Domain nicht mehr auf Shipli, kann nur ihr Besitzer etwas tun; sonst liegt es an Port 80,
  // cert-manager oder Let's Encrypt, also am Admin. Der Besitzer erfährt es immer, es ist seine Seite
  const domains = new Map(w.domains.map((d) => [String(d.id), d]));
  const appCerts: number[] = [];
  for (const c of w.certificates) {
    if (!renewalOverdue(c, now)) continue;
    const { name, namespace, labels } = c.metadata;
    if (isAppCert(c)) {
      if (!quiet.has(`${namespace}/${labels?.['shipli/project']}`)) appCerts.push(Date.parse(c.status!.notAfter!));
      continue;
    }
    const end = Date.parse(c.status!.notAfter!);
    const domain = domains.get(labels?.['shipli/domain'] ?? '');
    const project = domain && byId.get(domain.project_id);
    // Reste einer gelöschten Domain und Domains gestoppter Projekte
    if (namespace.startsWith('shipli-u-') && (!project || project.quiet)) continue;
    const host = domain?.name ?? c.spec.dnsNames?.[0] ?? name;
    const text = end <= now ? `Zertifikat für ${host} ist abgelaufen am ${day(c.status!.notAfter!)}` : `Zertifikat für ${host} wird nicht erneuert, es läuft ab am ${day(c.status!.notAfter!)}`;
    const dns = domain && w.dns.get(domain.name);
    const push = (id: string, more: Partial<Condition>, line = text) => {
      out.push({ source: 'certs', name: id, after: 0, hiddenBy: `${id}:soon`, text: () => line, ...more });
      if (end - now < CERT_CRITICAL) out.push({ source: 'certs', name: `${id}:soon`, after: 0, critical: true, text: () => line, ...more });
    };
    if (!project || !dns || dns.ok) push(`cert:${namespace}/${name}`, {});
    // eine Woche nach dem Ablauf hat er sie wohl aufgegeben
    if (project && now - end < 7 * DAY) {
      push(`owner-cert:${domain.id}`, { owner: project.user_id, about: project.name },
        `${text}\n${dns && !dns.ok ? `Der DNS-Eintrag stimmt nicht mehr:\n${dns.text}` : 'Dein DNS-Eintrag stimmt, der Admin weiss Bescheid.'}`);
    }
  }

  // Shipli-Adressen hängen alle an derselben Ursache (Port 80, Let's Encrypt): eine Meldung für alle zusammen, nur an den
  // Admin. Der Besitzer kann nichts tun, und seine App antwortet nach dem Ablauf wieder über HTTP (src/app-https.ts)
  if (appCerts.length) {
    const end = Math.min(...appCerts);
    const text = () => `Zertifikate von Shipli-Adressen werden nicht erneuert: ${appCerts.length}, Ablauf des ersten am ${day(new Date(end).toISOString())}. Danach antworten diese Apps nur noch über HTTP.`;
    out.push({ source: 'certs', name: 'app-certs', after: 0, hiddenBy: 'app-certs:soon', text });
    if (end - now < CERT_CRITICAL) out.push({ source: 'certs', name: 'app-certs:soon', after: 0, critical: true, text });
  }

  // ---- Für den Besitzer: Ordner oder Datenbank fast voll
  for (const f of w.fills) {
    const project = byId.get(f.project_id);
    if (!project || project.quiet || !f.total) continue;
    const used = (100 * f.used) / f.total;
    const [full, critical] = [`${f.what}:${project.id}`, `${f.what}-critical:${project.id}`];
    const size = `(${gb2(f.used)} von ${gb2(f.total)} GB)`;
    const text = () => (f.what === 'folder' ? `${project.name}: Ordner zu ${Math.floor(used)} % voll ${size}`
      : `${project.name}: Datenbank zu ${Math.floor(used)} % voll ${size}. Ist sie ganz voll, startet sie nicht mehr.`);
    const mine = { source: 'fills', owner: project.user_id, about: project.name, text };
    if (over(full, used, FILL)) out.push({ ...mine, name: full, after: FILL.after, hiddenBy: critical });
    if (over(critical, used, FILL_CRITICAL)) out.push({ ...mine, name: critical, critical: true, after: FILL_CRITICAL.after });
  }
  return out;
}

const gb2 = (bytes: number) => String(Math.round((bytes / 2 ** 30) * 100) / 100);
