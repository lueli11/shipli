import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { KubeConfig } from '@kubernetes/client-node';
import { acceptInvite, createInvite, createSession, userBySession } from './auth.ts';
import { createProject, removeVolume, setVolume } from './projects.ts';
import { collect, dailyUsage, delta, folders, parseQuantity, parseSummary, projectOfPod, thin, usage, userSeries, type Point } from './metrics.ts';
import { quotaManifests, validateLimits, type Limits } from './limits.ts';
import { crashMessage, quotaMessage, surgeFits } from './deploy.ts';
import { sql } from './db.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
after(async () => {
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${'m' + suffix + '%'}`;
  await sql`DELETE FROM invites WHERE name LIKE ${'m' + suffix + '%'}`;
  await sql.end();
});

async function newUser(tag: string) {
  const name = `m${suffix}-${tag}`;
  return (await userBySession(await acceptInvite(await createInvite(`${name}@example.com`, name), 'langes-passwort')))!;
}

test('Netzzähler: Differenz, Neustart zählt ganz, erste Runde 0', () => {
  assert.equal(delta(undefined, 500), 0);
  assert.equal(delta(100, 350), 250);
  assert.equal(delta(1000, 40), 40);
});

test('Projekt aus dem Pod-Namen, auch mit Bindestrich', () => {
  assert.equal(projectOfPod('jass-app-7d9f8c6b5-x2k4q'), 'jass-app');
  assert.equal(projectOfPod('blog-5c7b9-abcde'), 'blog');
});

test('Mengen aus Kubernetes', () => {
  assert.equal(parseQuantity('4', true), 4000);
  assert.equal(parseQuantity('3900m', true), 3900);
  assert.equal(parseQuantity('16384Ki'), 16 * 2 ** 20);
  assert.equal(parseQuantity('2Gi'), 2 * 2 ** 30);
});

test('Summary: nur Pods von Usern, Netz als Zuwachs pro Pod', () => {
  const summary = (rx: number) => ({
    node: { nodeName: 'n1', cpu: { usageNanoCores: 1_500_000_000 }, memory: { workingSetBytes: 1000 }, fs: { usedBytes: 5, availableBytes: 4, capacityBytes: 10 }, network: { rxBytes: rx, txBytes: 0 } },
    pods: [
      { podRef: { name: 'blog-abc12-xyz34', namespace: 'shipli-u-anna', uid: 'u1' }, cpu: { usageNanoCores: 20_000_000 }, memory: { workingSetBytes: 300 }, network: { rxBytes: rx, txBytes: 2 * rx }, 'ephemeral-storage': { usedBytes: 7 },
        volume: [{ usedBytes: 1 }, { usedBytes: 40, capacityBytes: 200, pvcRef: { name: 'blog-data' } }] },
      { podRef: { name: 'blog-db-1', namespace: 'shipli-u-anna', uid: 'u3' }, volume: [{ usedBytes: 9, capacityBytes: 10, pvcRef: { name: 'blog-db-1' } }] },
      { podRef: { name: 'traefik-1-2', namespace: 'kube-system', uid: 'k1' } },
      { podRef: { name: 'x-1-2', namespace: 'shipli-u-unbekannt', uid: 'u2' } },
    ],
  });
  const prev = new Map();
  const users = new Map([['anna', 7]]);
  const cap = { cpu: 4000, memory: 8000 };
  const first = parseSummary(summary(100), cap, users, prev);
  assert.deepEqual(first.node, { node: 'n1', cpu: 1500, cpu_total: 4000, memory: 1000, memory_total: 8000, disk: 5, disk_total: 10, disk_free: 4, rx: 0, tx: 0 });
  assert.deepEqual(first.pods[0], { user_id: 7, project: 'blog', pod: 'blog-abc12-xyz34', cpu: 20, memory: 300, disk: 7, folder: 40, folder_total: 200, db: null, db_total: null, rx: 0, tx: 0 });
  // die Datenbank zählt zum Projekt, ist aber nicht der Ordner
  assert.deepEqual([first.pods.length, first.pods[1].project, first.pods[1].folder], [2, 'blog', null]);
  assert.deepEqual([first.pods[1].db, first.pods[1].db_total], [9, 10]);
  const second = parseSummary(summary(250), cap, users, prev);
  assert.equal(second.node.rx, 150);
  assert.deepEqual([second.pods[0].rx, second.pods[0].tx], [150, 300]);
});

const START = Date.parse('2026-12-01T00:00:00Z');
const point = (i: number, cpu = 5): Point => ({
  timestamp: new Date(START + i * 30_000 + (i % 7) * 40).toISOString(), // der Takt der Messung schwankt etwas
  cpu, memUsedGB: 1 + (i % 10) / 100, memTotalGB: i < 9000 ? 2 : 4, diskUsedGB: 1, diskTotalGB: 5, networkIn: i % 3, networkOut: 0,
});
const series = (n: number, cpu?: (i: number) => number) => Array.from({ length: n }, (_, i) => point(i, cpu?.(i)));
const rising = (p: Point[]) => p.every((x, i) => !i || x.timestamp > p[i - 1].timestamp);

test('Lange Reihen: rund 720 Punkte, jede Spitze und jedes Loch bleibt, der letzte Punkt ist roh', () => {
  const all = series(20_160, (i) => (i % 1700 === 900 ? 90 : i % 1700 === 1300 ? 0 : 5));
  const t = thin(all);
  assert.ok(t.length > 700 && t.length <= 723, String(t.length));
  assert.equal(t.filter((p) => p.cpu === 90).length, 12);
  assert.equal(t.filter((p) => p.cpu === 0).length, 12);
  assert.ok(t.filter((p) => p.cpu === 90).every((p) => p.edge === 'max'));
  assert.ok(rising(t));
  assert.deepEqual(t.at(-1), all.at(-1));
  // die Grenze ändert sich mitten in der Reihe: jeder Punkt trägt die von seiner Zeit
  const total = new Map(all.map((p) => [p.timestamp, p.memTotalGB]));
  assert.ok(t.every((p) => p.memTotalGB === total.get(p.timestamp)));
  assert.equal(thin(series(2880)).at(-1)!.edge, undefined);
});

test('Kurze Reihen bleiben, wie sie sind', () => {
  for (const n of [0, 1, 720]) { const all = series(n); assert.equal(thin(all), all); }
  assert.ok(thin(series(721)).length <= 721);
});

test('Lücken: nie mehr Punkte als gemessen, die Zeit läuft vorwärts', () => {
  // App war zwischendurch aus; und eine, die nur alle 5 Minuten einen Wert hat
  const stopped = series(20_160).filter((_, i) => i < 2000 || (i > 9000 && i < 9500) || i > 19_000);
  const sparse = series(20_160).filter((_, i) => i % 10 === 0);
  for (const all of [stopped, sparse]) {
    const t = thin(all);
    assert.ok(t.length <= all.length && rising(t), `${all.length} → ${t.length}`);
    assert.deepEqual(t.at(-1), all.at(-1));
  }
  assert.ok(thin(stopped).length < 750);
});

test('Zusammengefasst wackelt nichts: eine neue Messung ändert nur die Ränder', () => {
  const all = series(20_161, (i) => (i * 7919) % 100);
  const [before, now] = [thin(all.slice(0, -1)), thin(all.slice(1))];
  const old = new Set(before.map((p) => JSON.stringify(p)));
  assert.ok(now.filter((p) => !old.has(JSON.stringify(p))).length <= 4);
});

test('Verbrauch pro Tag: CPU-Sekunden und RAM aller Pods eines Users', () => {
  const pod = { project: 'blog', pod: 'p', disk: 0, folder: null, folder_total: null, db: null, db_total: null };
  const day = dailyUsage([
    { ...pod, user_id: 1, cpu: 500, memory: 100, rx: 1, tx: 2 },
    { ...pod, user_id: 1, cpu: 1500, memory: 50, rx: 10, tx: 20 },
    { ...pod, user_id: 2, cpu: 0, memory: 7, rx: 0, tx: 0 },
  ]);
  // 2 Kerne während einer Messrunde von 30 s
  assert.deepEqual(day.get(1), { rx: 11, tx: 22, cpu_seconds: 60, memory: 150 });
  assert.deepEqual(day.get(2), { rx: 0, tx: 0, cpu_seconds: 0, memory: 7 });
});

test('belegter Ordner: letzte Messung, nur eigene Projekte, nur mit Ordner', db, async () => {
  const [a, b] = [await newUser('fa'), await newUser('fb')];
  const id = await createProject(a, 'eins', 'https://github.com/a/b');
  const row = (at: string, folder: number) => sql`INSERT INTO pod_metrics (at, user_id, project, pod, cpu, memory, disk, rx, tx, folder, folder_total)
    VALUES (now() - ${at}::interval, ${a.id}, 'eins', 'eins-1-2', 0, 0, 0, 0, 0, ${folder}, 1000)`;
  await row('60 seconds', 10);
  await row('30 seconds', 20);
  assert.deepEqual(await folders(a.id), []);
  await setVolume(a.id, id, '/app/data', 256);
  assert.deepEqual(await folders(a.id), [{ user_id: a.id, project: 'eins', path: '/app/data', used: 20, total: 1000 }]);
  assert.deepEqual(await folders(b.id), []);
});

test('Quota aus den Grenzen; Standard pro Container nie über dem Maximum', () => {
  const l: Limits = { cpu_limit: 1000, memory_limit: 2048, storage_limit: 5120, max_projects: 3, volume_limit: 1024 };
  const [quota, range] = quotaManifests('anna', l) as unknown as [{ spec: { hard: Record<string, string> } }, { spec: { limits: Record<string, Record<string, string>>[] } }];
  assert.deepEqual(quota.spec.hard, { 'requests.cpu': '1000m', 'limits.cpu': '4000m', 'limits.memory': '2048Mi', 'limits.ephemeral-storage': '5120Mi', pods: '17', 'requests.storage': '1024Mi', persistentvolumeclaims: '9' });
  const small = (quotaManifests('anna', { ...l, memory_limit: 256, storage_limit: 256 })[1] as unknown as typeof range).spec.limits[0];
  assert.equal(small._default.memory, '256Mi');
  assert.equal(small.max.memory, '256Mi');
  assert.equal(small.defaultRequest.memory, '128Mi');
  assert.equal(range.spec.limits[0].max.cpu, '4000m');
});

test('Grenzen werden geprüft', () => {
  const ok: Limits = { cpu_limit: 1000, memory_limit: 2048, storage_limit: 5120, max_projects: 3, volume_limit: 1024 };
  validateLimits(ok);
  for (const bad of [{ cpu_limit: 0 }, { memory_limit: NaN }, { storage_limit: 1.5 }, { max_projects: -1 }, { cpu_limit: 99_999 }]) {
    assert.throws(() => validateLimits({ ...ok, ...bad }), JSON.stringify(bad));
  }
});

test('Quota-Fehler wird ein Satz für den User', () => {
  const m = quotaMessage('pods "blog-1-2" is forbidden: exceeded quota: shipli-default, requested: limits.memory=512Mi, used: limits.memory=2Gi, limited: limits.memory=2Gi');
  assert.match(m, /Grenze ist erreicht.*limits\.memory=512Mi/);
});

test('Rollout mit zweitem Pod nur, wenn er in die Quota passt', () => {
  const l: Limits = { cpu_limit: 1000, memory_limit: 512, storage_limit: 5120, max_projects: 3, volume_limit: 1024 };
  const used = (mem: string) => ({ used: { 'requests.cpu': '50m', 'limits.cpu': '500m', 'limits.memory': mem, 'limits.ephemeral-storage': '512Mi', pods: '1' } });
  assert.equal(surgeFits('u', l, undefined), true); // erster Deploy
  assert.equal(surgeFits('u', l, used('512Mi')), false); // 512 MiB belegt, zweiter Pod hätte keinen Platz
  assert.equal(surgeFits('u', { ...l, memory_limit: 2048 }, used('1536Mi')), true);
  assert.equal(surgeFits('u', { ...l, memory_limit: 2048 }, used('1600Mi')), false);
});

test('Absturz wegen RAM wird ein Satz für den User', () => {
  const l: Limits = { cpu_limit: 1000, memory_limit: 512, storage_limit: 5120, max_projects: 3, volume_limit: 1024 };
  assert.match(crashMessage({ reason: 'OOMKilled', exitCode: 137 }, l), /mehr RAM.*512 MiB/);
  assert.match(crashMessage({ reason: 'Error', exitCode: 1 }, l), /Exit-Code 1/);
});

test('Quota zählt Ordner und PVCs', () => {
  const hard = (quotaManifests('anna', { cpu_limit: 1000, memory_limit: 2048, storage_limit: 5120, max_projects: 3, volume_limit: 1536 })[0] as unknown as { spec: { hard: Record<string, string> } }).spec.hard;
  assert.equal(hard['requests.storage'], '1536Mi');
  // pro Projekt ein Ordner und bis zu zwei Volumes der Datenbank
  assert.equal(hard.persistentvolumeclaims, '9');
});

test('Ordner: Grenze pro User, nur vergrössern, nur eigene Projekte', db, async () => {
  const [a, b] = [await newUser('va'), await newUser('vb')];
  const p1 = await createProject(a, 'eins', 'https://github.com/a/b');
  const p2 = await createProject(a, 'zwei', 'https://github.com/a/b');
  await setVolume(a.id, p1, '/app/data', 768);
  await assert.rejects(setVolume(a.id, p2, '/app/data', 512), /frei sind noch 0\.25 GB/); // 1024 Standard
  await setVolume(a.id, p2, '/app/data', 256);
  await assert.rejects(setVolume(a.id, p1, '/app/data', 512), /nicht verkleinern/);
  await assert.rejects(setVolume(b.id, p1, '/app/data', 512), /nicht gefunden/);
  await assert.rejects(removeVolume(b.id, p1, 'eins'), /nicht gefunden/);
  await removeVolume(a.id, p1, 'eins');
  const [ua] = await usage(a.id);
  assert.deepEqual([ua.volume, ua.volume_limit], [256 * 2 ** 20, 1024 * 2 ** 20]);
});

test('Projektgrenze gilt', db, async () => {
  const u = await newUser('p');
  await sql`UPDATE users SET max_projects = 1 WHERE id = ${u.id}`;
  await createProject(u, 'eins', 'https://github.com/a/b');
  await assert.rejects(createProject(u, 'zwei', 'https://github.com/a/b'), /1 von 1 Projekten/);
});

test('Höhere Projektgrenze gilt auch ohne Admin (MCP-Token)', db, async () => {
  const u = await newUser('q');
  await sql`UPDATE users SET max_projects = 5 WHERE id = ${u.id}`;
  for (const n of ['eins', 'zwei', 'drei', 'vier', 'fuenf']) await createProject(u, n, 'https://github.com/a/b');
  await assert.rejects(createProject(u, 'sechs', 'https://github.com/a/b'), /5 von 5 Projekten/);
});

test('User sieht nur die eigenen Messwerte', db, async () => {
  const [a, b] = [await newUser('a'), await newUser('b')];
  const at = new Date();
  await sql`INSERT INTO pod_metrics (at, user_id, project, pod, cpu, memory, disk, rx, tx)
    VALUES (${at}, ${a.id}, 'blog', 'blog-1-2', 250, ${2 ** 30}, 0, 3000, 6000)`;
  await sql`INSERT INTO usage_daily (user_id, day, rx, tx) VALUES (${a.id}, ${at}::date, 3000, 6000)`;
  const [ua] = await usage(a.id);
  assert.deepEqual([ua.cpu, ua.memory, ua.rx_month, ua.tx_month], [250, 2 ** 30, 3000, 6000]);
  const [ub] = await usage(b.id);
  assert.deepEqual([ub.cpu, ub.memory, ub.rx_month], [0, 0, 0]);
  assert.equal((await userSeries(a.id, undefined, 50)).length, 1);
  assert.equal((await userSeries(b.id, undefined, 50)).length, 0);
  assert.equal((await userSeries(a.id, 'blog', 50))[0].cpu, 25); // 250m von 1000m garantiert
});

test('Diagramm: die letzten Punkte, auch wenn alle Apps seit Tagen stehen', db, async () => {
  const [a, b] = [await newUser('sa'), await newUser('sb')];
  const at = (min: number) => new Date(Date.now() - min * 60_000);
  const row = (min: number, user: number, project: string, cpu: number) => ({ at: at(min), user_id: user, project, pod: `${project}-1-2`, cpu, memory: 0, disk: 0, rx: 0, tx: 0 });
  const t0 = 3 * 1440; // a steht seit drei Tagen, b läuft noch
  const rows = Array.from({ length: 12 }, (_, i) => [row(t0 + i, a.id, 'eins', 10 * i), row(i, b.id, 'eins', 500)]).flat();
  // dieselbe Messrunde in zwei Projekten zählt zusammen
  rows.push({ ...rows[0], project: 'zwei', cpu: 1000 });
  await sql`INSERT INTO pod_metrics ${sql(rows)}`;
  const cpu = async (...q: Parameters<typeof userSeries>) => (await userSeries(...q)).map((p) => p.cpu);
  // die zehn jüngsten, älteste zuerst; 1000 Millicores garantiert
  assert.deepEqual(await cpu(a.id, undefined, 10), [9, 8, 7, 6, 5, 4, 3, 2, 1, 100]);
  assert.deepEqual(await cpu(a.id, 'eins', 10), [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  assert.deepEqual(await cpu(a.id, 'zwei', 10), [100]);
  assert.deepEqual(await cpu(a.id, 'nie', 10), []);
  // mit und ohne Einstieg beim letzten Messwert dasselbe
  assert.deepEqual(await userSeries(a.id, undefined, 2880), await userSeries(a.id, undefined, 20160));
  assert.equal((await userSeries(a.id, undefined, 2880)).length, 12);
});

// ohne sie stimmen die Diagramme auch, lesen aber alle Messwerte
test('Indizes der Messwerte: ein Projekt, ein User, alle Nodes', db, async () => {
  const defs = (await sql<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND tablename IN ('pod_metrics', 'node_metrics')`).map((r) => r.indexdef.replace(/.* USING /, ''));
  for (const d of ['btree (user_id, project, at)', 'btree (user_id, at)', 'btree (at)']) assert.ok(defs.includes(d), d);
  assert.equal(defs.filter((d) => d === 'btree (at)').length, 2); // pod_metrics (usage) und node_metrics („Alle Nodes“)
});

test('Messrunde löscht abgelaufene Sessions, gültige bleiben', db, async () => {
  const u = await newUser('sessions'); // die Einladung hat schon eine gültige Session angelegt
  await createSession(u.id);
  await sql`UPDATE sessions SET expires_at = now() - interval '1 second'
    WHERE token_hash = (SELECT token_hash FROM sessions WHERE user_id = ${u.id} LIMIT 1)`;
  await collect({ makeApiClient: () => ({ listNode: async () => ({ items: [] }) }) } as unknown as KubeConfig);
  const left = await sql<{ valid: boolean }[]>`SELECT expires_at > now() AS valid FROM sessions WHERE user_id = ${u.id}`;
  assert.deepEqual(left.map((s) => s.valid), [true]);
});
