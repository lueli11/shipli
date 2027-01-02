import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { V1Node } from '@kubernetes/client-node';
import { conditionsOf, renewalOverdue, type Certificate, type DbCluster, type LonghornNode, type LonghornVolume, type World } from './cluster-health.ts';
import { translator } from './i18n.ts';
import { DAY, HOUR, MIN } from './watch.ts';

const now = Date.parse('2026-12-28T12:00:00Z');
const GB = 2 ** 30;
const iso = (at: number) => new Date(at).toISOString();

export const node = (name: string, { ready = 'True', cordoned = false, pressure = '' } = {}) => ({
  metadata: { name },
  spec: { unschedulable: cordoned || undefined },
  status: { conditions: ['Ready', 'MemoryPressure', 'DiskPressure', 'PIDPressure'].map((type) => ({ type, status: type === 'Ready' ? ready : type === pressure ? 'True' : 'False' })) },
}) as unknown as V1Node;
/** Platte von 60 GB, free in Prozent. */
const longhorn = (name: string, free: number, more: { scheduled?: number; schedulable?: boolean; ready?: boolean; path?: string; allow?: boolean; disk2?: number; nodeReady?: boolean } = {}): LonghornNode => {
  const cond = (type: string, ok = true) => ({ type, status: ok ? 'True' : 'False' });
  const status = (f: number, m = more) => ({
    conditions: [cond('Ready', m.ready), cond('Schedulable', m.schedulable ?? f > 25)], storageAvailable: (f / 100) * 60 * GB, storageMaximum: 60 * GB, storageScheduled: (m.scheduled ?? 20) * GB,
  });
  const spec = (path: string) => ({ path, allowScheduling: more.allow ?? true, storageReserved: 18 * GB });
  return {
    metadata: { name },
    spec: { allowScheduling: true, disks: { eins: spec(more.path ?? '/var/lib/longhorn/'), ...(more.disk2 !== undefined && { zwei: spec('/var/lib/longhorn-disk2') }) } },
    status: { conditions: [cond('Ready', more.nodeReady)], diskStatus: { eins: status(free), ...(more.disk2 !== undefined && { zwei: status(more.disk2, {}) }) } },
  };
};
const volume = (name: string, robustness: string, ns = 'shipli-u-anna', pvcName = name, state = 'attached'): LonghornVolume => ({ metadata: { name }, status: { state, robustness, kubernetesStatus: { namespace: ns, pvcName } } });
const cluster = (ready: number, instances = 2, more: Partial<DbCluster['metadata']> = {}, healthy = ['blog-db-1', 'blog-db-2'].slice(0, ready)): DbCluster => ({
  metadata: { name: 'blog-db', namespace: 'shipli-u-anna', labels: { 'shipli/database': 'blog' }, ...more }, spec: { instances }, status: { readyInstances: ready, currentPrimary: 'blog-db-1', instancesStatus: { healthy } },
});
const cert = (left: number, more: { ns?: string; domain?: string; renewed?: number } = {}): Certificate => ({
  metadata: { name: 'c', namespace: more.ns ?? 'shipli-u-anna', labels: more.domain ? { 'shipli/domain': more.domain } : {} },
  spec: { dnsNames: ['blog.ch'] },
  status: { notBefore: iso(now + left - 90 * DAY), notAfter: iso(now + left), renewalTime: iso(more.renewed ?? now + left - 30 * DAY) },
});

const world = (w: Partial<World> = {}): World => ({
  nodes: [node('n1')], disks: [{ node: 'n1', used: 30 * GB, free: 27 * GB, total: 60 * GB }], longhornNodes: [], volumes: [], overProvisioning: 200, minimalAvailable: 25, clusters: [], certificates: [],
  projects: [{ id: 1, name: 'blog', user: 'anna', user_id: 7, quiet: false }], domains: [{ id: 5, name: 'blog.ch', project_id: 1 }], dns: new Map(), fills: [], ...w,
});
const at = (w: Partial<World>, tracked: string[] = []) => conditionsOf(world(w), (n) => tracked.includes(n), now);
const names = (w: Partial<World>, tracked?: string[]) => at(w, tracked).map((c) => c.name).sort();
const free = (percent: number) => ({ disks: [{ node: 'n1', used: 0, free: (percent / 100) * 60 * GB, total: 60 * GB }] });

test('Gesunder Cluster: nichts', () => {
  assert.deepEqual(at({ longhornNodes: [longhorn('n1', 60)], volumes: [volume('v', 'healthy')], clusters: [cluster(2)], certificates: [cert(60 * DAY)], fills: [{ project_id: 1, what: 'db', used: 1, total: 10 }] }), []);
});

test('Platte: frei zählt wie im Kubelet, Hysterese an beiden Schwellen', () => {
  assert.deepEqual(names(free(16)), []);
  assert.deepEqual(names(free(15)), ['disk:n1']);
  assert.deepEqual(names(free(17), ['disk:n1']), ['disk:n1'], 'bleibt, bis das Aufräumen wirklich half');
  assert.deepEqual(names(free(19), ['disk:n1']), []);
  assert.deepEqual(names(free(10)), ['disk-critical:n1', 'disk:n1']);
  assert.deepEqual(names(free(12), ['disk:n1', 'disk-critical:n1']), ['disk-critical:n1', 'disk:n1']);
  assert.deepEqual(names(free(14), ['disk:n1', 'disk-critical:n1']), ['disk:n1']);
  // ohne freien Platz (Zeile von einer älteren Version) rechnet es mit belegt
  assert.deepEqual(names({ disks: [{ node: 'n1', used: 52 * GB, free: null, total: 60 * GB }] }), ['disk:n1']);
  assert.deepEqual(names({ disks: [] }), ['unmeasured:n1']);
});

test('Node: nicht bereit, unter Druck, in Wartung mit mehr Zeit', () => {
  const [down] = at({ nodes: [node('n1', { ready: 'Unknown' })] });
  assert.deepEqual([down.name, down.after, down.critical], ['node:n1', 5 * MIN, true]);
  assert.equal(at({ nodes: [node('n1', { ready: 'False', cordoned: true })] })[0].after, 30 * MIN);
  for (const type of ['MemoryPressure', 'DiskPressure', 'PIDPressure']) assert.deepEqual(names({ nodes: [node('n1', { pressure: type })] }), [`${type}:n1`]);
  // cordon allein ist kein Problem
  assert.deepEqual(names({ nodes: [node('n1', { cordoned: true })] }), []);
});

test('Longhorn: Platz knapp, keiner mehr, zweite Platte hilft', () => {
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 31)] }), []);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 29)] }), ['longhorn-tight:n1']);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 32)] }, ['longhorn-tight:n1']), ['longhorn-tight:n1']);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 24)] }), ['longhorn-full:n1', 'longhorn-tight:n1']);
  // Grenze 84 GB: 200 % von 60 GB ohne die 18 reservierten
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 60, { scheduled: 75 })] }), []);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 60, { scheduled: 77 })] }), ['longhorn-tight:n1']);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 60, { scheduled: 77 })], overProvisioning: 300 }), []);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 20, { disk2: 80 })] }), []);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 5, { allow: false })] }), [], 'von Hand gesperrt');
});

test('Longhorn: Platte weg, eigene Platte voll, Manager weg; ein toter Node nur einmal', () => {
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 60, { ready: false })] }), ['longhorn-disk:n1/var/lib/longhorn']);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 80, { disk2: 9 })] }), ['longhorn-disk-full:n1/var/lib/longhorn-disk2']);
  assert.deepEqual(names({ longhornNodes: [longhorn('n1', 60, { nodeReady: false })] }), ['longhorn:n1']);
  assert.deepEqual(names({ nodes: [node('n1', { ready: 'Unknown' })], longhornNodes: [longhorn('n1', 0, { nodeReady: false, ready: false })] }), ['node:n1']);
});

test('Volumes: abgelöst ist normal, ausgefallen sofort, fehlende Kopien nach einer Frist', () => {
  assert.deepEqual(at({ volumes: [volume('v', 'unknown', undefined, undefined, 'detached')] }), []);
  // Longhorn löst ein ausgefallenes Volume selbst ab
  const [faulted] = at({ volumes: [volume('v', 'faulted', undefined, undefined, 'detached')] });
  assert.deepEqual([faulted.name, faulted.after, faulted.critical], ['faulted:v', 0, true]);
  assert.equal(at({ volumes: [volume('v', 'degraded')] })[0].after, 30 * MIN);
  assert.equal(at({ nodes: [node('n1', { cordoned: true })], volumes: [volume('v', 'degraded')] })[0].after, 60 * MIN);
});

test('Datenbanken: Instanz fehlt, Primary fehlt, Ruhezustand zählt nicht', () => {
  assert.deepEqual(names({ clusters: [cluster(1)] }), ['instances:shipli-u-anna/blog-db']);
  assert.deepEqual(names({ clusters: [cluster(0, 1)] }), ['instances:shipli-u-anna/blog-db', 'primary:shipli-u-anna/blog-db']);
  // eine Instanz lebt, aber die Primary ist weg und noch nicht umgeschaltet
  assert.deepEqual(names({ clusters: [cluster(1, 2, {}, ['blog-db-2'])] }), ['instances:shipli-u-anna/blog-db', 'primary:shipli-u-anna/blog-db']);
  assert.deepEqual(names({ clusters: [cluster(0, 1, { annotations: { 'cnpg.io/hibernation': 'on' } }), cluster(0, 1, { deletionTimestamp: iso(now) })] }), []);
  assert.deepEqual(names({ clusters: [cluster(0, 1, { name: 'shipli-db', namespace: 'shipli-system', labels: {} })] }), ['instances:shipli-system/shipli-db', 'primary:shipli-system/shipli-db']);
});

test('Gestoppte Projekte und gesperrte User lösen nichts aus', () => {
  const quiet = {
    projects: [{ id: 1, name: 'blog', user: 'anna', user_id: 7, quiet: true }],
    volumes: [volume('a', 'faulted', 'shipli-u-anna', 'blog-data'), volume('b', 'degraded', 'shipli-u-anna', 'blog-db-2')],
    clusters: [cluster(0)], certificates: [cert(DAY, { domain: '5' })], fills: [{ project_id: 1, what: 'folder' as const, used: 99, total: 100 }],
  };
  assert.deepEqual(at(quiet), []);
  assert.ok(at({ ...quiet, projects: [{ ...quiet.projects[0], quiet: false }] }).length > 5);
  // ein gleichnamiges Projekt eines anderen Users bleibt überwacht
  assert.deepEqual(names({ ...quiet, clusters: [], certificates: [], fills: [], volumes: [volume('c', 'faulted', 'shipli-u-bert', 'blog-data')] }), ['faulted:c']);
});

test('Zertifikat: überfällig erst drei Tage nach dem Termin, ohne Termin nach einem Drittel', () => {
  assert.equal(renewalOverdue(cert(28 * DAY), now), false);
  assert.equal(renewalOverdue(cert(26 * DAY), now), true);
  const bare = cert(26 * DAY);
  delete bare.status!.renewalTime;
  assert.equal(renewalOverdue(bare, now), true);
  assert.equal(renewalOverdue({ ...bare, status: {} }, now), false, 'noch nie ausgestellt');
  // kurze Laufzeit: spätestens beim Ablauf
  assert.equal(renewalOverdue(cert(-HOUR, { renewed: now - DAY }), now), true);
});

test('Zertifikat: wer etwas tun kann, erfährt es', () => {
  const late = [cert(20 * DAY, { domain: '5' })];
  const who = (w: Partial<World>) => at({ certificates: late, ...w }).map((c) => `${c.owner ?? 'admin'} ${c.name}`);
  // DNS zeigt weg: nur der Besitzer
  const away = new Map([['blog.ch', { ok: false, text: 'zeigt auf 192.0.2.1, 192.0.2.2 statt 203.0.113.7' }]]);
  assert.deepEqual(who({ dns: away }), ['7 owner-cert:5']);
  // DNS stimmt: der Admin, und der Besitzer weiss, dass er nichts tun muss
  const right = new Map([['blog.ch', { ok: true, text: 'stimmt' }]]);
  assert.deepEqual(who({ dns: right }), ['admin cert:shipli-u-anna/c', '7 owner-cert:5']);
  assert.match(at({ certificates: late, dns: right })[1].text(''), /der Admin weiss Bescheid/);
  // das eigene von Shipli, dazu dringend in der letzten Woche
  assert.deepEqual(who({ certificates: [cert(5 * DAY, { ns: 'shipli-system' })] }), ['admin cert:shipli-system/c', 'admin cert:shipli-system/c:soon']);
  // aufgegebene Domain: nach einer Woche ist Schluss; Rest einer gelöschten Domain
  assert.deepEqual(who({ certificates: [cert(-8 * DAY, { domain: '5' })], dns: away }), []);
  assert.deepEqual(who({ certificates: [cert(DAY, { domain: '99' })] }), []);
});

test('Zertifikate der Shipli-Adressen: eine Meldung für alle, nur an den Admin', () => {
  const app = (name: string, left: number, user = 'anna'): Certificate => ({ ...cert(left), metadata: { name: `${name}--https`, namespace: `shipli-u-${user}`, labels: { 'shipli/project': name } } });
  const late = at({ certificates: [app('blog', 20 * DAY), app('shop', 15 * DAY), app('neu', 60 * DAY)] });
  assert.deepEqual(late.map((c) => [c.name, c.owner]), [['app-certs', undefined]]);
  assert.match(late[0].text(''), /erneuert: 2, Ablauf des ersten am 2027-01-12/);
  assert.deepEqual(names({ certificates: [app('blog', 5 * DAY)] }), ['app-certs', 'app-certs:soon']);
  assert.deepEqual(names({ certificates: [app('blog', DAY)], projects: [{ id: 1, name: 'blog', user: 'anna', user_id: 7, quiet: true }] }), []);
});

test('Ordner und Datenbank: an den Besitzer, mit Hysterese', () => {
  const fill = (what: 'folder' | 'db', used: number) => ({ fills: [{ project_id: 1, what, used: used * GB, total: 100 * GB }] });
  assert.deepEqual(names(fill('folder', 84)), []);
  assert.deepEqual(at(fill('folder', 86)).map((c) => [c.name, c.owner, c.about]), [['folder:1', 7, 'blog']]);
  assert.deepEqual(names(fill('folder', 81), ['folder:1']), ['folder:1']);
  assert.deepEqual(names(fill('db', 96)), ['db-critical:1', 'db:1']);
});

test('Jeder Text ist übersetzt', () => {
  const en = translator('en');
  const dns = (ok: boolean) => new Map([['blog.ch', { ok, text: 'zeigt auf 192.0.2.1, 192.0.2.2 statt 203.0.113.7' }]]);
  const all = [
    ...at({ ...free(5), nodes: [node('n1', { ready: 'False' }), node('n2', { pressure: 'MemoryPressure' }), node('n3', { pressure: 'DiskPressure' }), node('n4', { pressure: 'PIDPressure' })] }),
    ...at({ longhornNodes: [longhorn('n1', 5, { path: '/mnt/x' })], volumes: [volume('a', 'faulted'), volume('b', 'degraded')], clusters: [cluster(0)], certificates: [cert(DAY, { domain: '5' })], dns: dns(false) }),
    ...at({ longhornNodes: [longhorn('n1', 5, { ready: false })], certificates: [cert(-DAY, { domain: '5' }), { ...cert(DAY), metadata: { name: 'x--https', namespace: 'shipli-u-anna' } }], dns: dns(true) }),
    ...at({ longhornNodes: [longhorn('n1', 5, { nodeReady: false })], fills: [{ project_id: 1, what: 'db', used: 99, total: 100 }, { project_id: 1, what: 'folder', used: 99, total: 100 }] }),
  ];
  const kinds = new Set(all.map((c) => c.name.split(':')[0]));
  assert.equal(kinds.size, 23, [...kinds].join());
  for (const c of all) {
    for (const line of c.text('2026-12-28 11:00 UTC').split('\n')) {
      assert.notEqual(en(line), line, line);
      assert.doesNotMatch(en(line), /\b(seit|ist|auf|voll|von|nicht|statt|zeigt|Platte|Datenbank|Zertifikat|Ordner)\b/, en(line));
    }
  }
});
