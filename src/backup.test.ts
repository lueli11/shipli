import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { KubeConfig, loadAllYaml, type V1CronJob } from '@kubernetes/client-node';
import { backupProblems, checkBackups, readCronJob } from './backup.ts';
import { translator } from './i18n.ts';
import { sql } from './db.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
process.env.SHIPLI_BACKUP_TARGET = 's3://test@garage/';
const reset = () => sql`DELETE FROM settings WHERE key = 'backup_alarm'`;
beforeEach(async () => { if (process.env.DATABASE_URL) await reset(); });
after(async () => {
  if (process.env.DATABASE_URL) await reset();
  await sql.end();
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const start = Date.parse('2026-12-20T12:00:00Z');
const job = (last?: number, created = start - 1000 * HOUR) =>
  ({ metadata: { creationTimestamp: new Date(created) }, status: last === undefined ? {} : { lastSuccessfulTime: new Date(last) } }) as V1CronJob;

/** Welt mit drei Jobs, einer Uhr und einem Postausgang. */
function world() {
  const w = {
    now: start,
    jobs: { 'shipli-db-dump': start, stuendlich: start, taeglich: start } as Record<string, number | undefined>,
    down: false,
    smtp: true,
    mails: [] as string[],
    check: () => checkBackups(async (_ns, name) => {
      if (w.down) throw new Error('API weg');
      return name in w.jobs ? job(w.jobs[name]) : undefined;
    }, async (subject, text) => {
      if (w.smtp) w.mails.push(`${subject}\n${text}`);
      return w.smtp;
    }, w.now),
    /** Zeit läuft in Schritten von 10 min wie im Betrieb; ok: Jobs, die dabei weiter klappen. */
    async run(hours: number, ok: string[]) {
      for (const end = w.now + hours * HOUR; w.now < end;) {
        w.now += 10 * MIN;
        for (const name of ok) w.jobs[name] = w.now;
        await w.check();
      }
    },
  };
  return w;
}
const ALL = ['shipli-db-dump', 'stuendlich', 'taeglich'];

test('Backups laufen: keine Mail, kein Hinweis', db, async () => {
  const w = world();
  await w.run(48, ALL);
  assert.deepEqual(w.mails, []);
  assert.deepEqual(await backupProblems(w.now), []);
});

test('Ausgebliebenes Backup: eine Mail, dann täglich eine, dann die Entwarnung', db, async () => {
  const w = world();
  await w.run(3, ['stuendlich', 'taeglich']);
  assert.equal(w.mails.length, 0, 'ein einzelner verpasster Lauf ist noch kein Alarm');
  await w.run(1, ['stuendlich', 'taeglich']);
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0], /^Shipli: backup missing\n[\s\S]*- Dump of the Shipli database: no success since 2026-12-20 12:00 UTC/);
  assert.deepEqual(await backupProblems(w.now), ['Dump der Shipli-Datenbank: kein Erfolg seit 2026-12-20 12:00 UTC']);
  await w.run(23, ['stuendlich', 'taeglich']);
  assert.equal(w.mails.length, 1);
  await w.run(2, ['stuendlich', 'taeglich']);
  assert.equal(w.mails.length, 2, 'Erinnerung nach einem Tag');
  await w.run(5, ALL);
  assert.equal(w.mails.length, 3);
  assert.match(w.mails[2], /working again/);
  assert.deepEqual(await backupProblems(w.now), []);
});

test('Fällt ein zweites aus, kommt sofort eine weitere Mail; ein erneuter Ausfall zählt als neu', db, async () => {
  const w = world();
  await w.run(4, ['stuendlich', 'taeglich']);
  await w.run(4, ['taeglich']);
  assert.equal(w.mails.length, 2);
  assert.match(w.mails[1], /Dump of the Shipli database[\s\S]*Hourly backup/);
  await w.run(1, ['stuendlich', 'taeglich']);
  await w.run(4, ['taeglich']);
  assert.equal(w.mails.length, 3);
});

test('Tägliches Backup hat 27 h Zeit, ein fehlender Job meldet sich sofort', db, async () => {
  const w = world();
  await w.run(27, ['shipli-db-dump', 'stuendlich']);
  assert.equal(w.mails.length, 0);
  await w.run(1, ['shipli-db-dump', 'stuendlich']);
  assert.match(w.mails[0], /Daily backup of all volumes: no success/);
  delete w.jobs.stuendlich;
  await w.check();
  assert.match(w.mails[1], /Hourly backup of all volumes: missing in the cluster/);
});

test('Neue Installation: Frist beginnt mit dem Anlegen des Jobs', db, async () => {
  const mails: string[] = [];
  const send = async (subject: string) => mails.push(subject) > 0;
  await checkBackups(async () => job(undefined, start - HOUR), send, start);
  assert.deepEqual(mails, []);
  await checkBackups(async () => job(undefined, start - HOUR), send, start + 3 * HOUR);
  assert.equal(mails.length, 1);
});

test('Mailserver weg: die Meldung bleibt offen, bis eine Mail durchkommt', db, async () => {
  const w = world();
  w.smtp = false;
  await w.run(5, ['stuendlich', 'taeglich']);
  assert.equal((await backupProblems(w.now)).length, 1, 'der Hinweis in der Oberfläche braucht keine Mail');
  w.smtp = true;
  await w.check();
  await w.check();
  assert.equal(w.mails.length, 1);
});

test('Stand nicht lesbar: kurz ist kein Alarm, länger als eine Stunde schon', db, async () => {
  const w = world();
  await w.check();
  w.down = true;
  await w.run(1, []);
  assert.equal(w.mails.length, 0);
  await w.run(0.5, []);
  assert.equal(w.mails.length, 1);
  assert.match(w.mails[0], /cannot be read since 2026-12-20 12:00 UTC/);
  w.down = false;
  await w.run(0.5, ALL);
  assert.match(w.mails[1], /working again/);
});

test('Hinweis, wenn die Prüfung selbst nie lief oder stillsteht; ohne Backup-Ziel nichts', db, async () => {
  assert.deepEqual(await backupProblems(start), ['Die Backups wurden noch nie geprüft']);
  const w = world();
  await w.check();
  assert.deepEqual(await backupProblems(start + HOUR), []);
  assert.deepEqual(await backupProblems(start + 2 * HOUR), ['Die Prüfung der Backups steht seit 2026-12-20 12:00 UTC']);
  const target = process.env.SHIPLI_BACKUP_TARGET;
  process.env.SHIPLI_BACKUP_TARGET = '';
  assert.deepEqual(await backupProblems(start + 2 * HOUR), []);
  process.env.SHIPLI_BACKUP_TARGET = target;
});

test('Jeder Hinweis hat eine Übersetzung', () => {
  const en = translator('en');
  for (const text of ['Dump der Shipli-Datenbank: fehlt im Cluster', 'Tägliches Backup aller Volumes: kein Erfolg seit 2026-12-20 12:00 UTC',
    'Stand der Backups lässt sich nicht lesen seit 2026-12-20 12:00 UTC', 'Die Prüfung der Backups steht seit 2026-12-20 12:00 UTC', 'Die Backups wurden noch nie geprüft']) {
    assert.notEqual(en(text), text);
    assert.doesNotMatch(en(text), /Dump der|Backup aller|seit/);
  }
});

test('Liest den CronJob aus der API: Zeit, fehlend, verboten', async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    const [code, body] = req.url!.endsWith('/stuendlich') ? [200, { status: { lastSuccessfulTime: '2026-12-20T12:00:00Z' } }]
      : req.url!.endsWith('/taeglich') ? [404, { code: 404 }] : [403, { code: 403 }];
    res.writeHead(code as number, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const kc = new KubeConfig();
  kc.loadFromClusterAndUser({ name: 'c', server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, skipTLSVerify: true }, { name: 'u' });
  const read = readCronJob(kc);
  assert.equal(new Date((await read('longhorn-system', 'stuendlich'))!.status!.lastSuccessfulTime!).getTime(), start);
  assert.equal(paths[0], '/apis/batch/v1/namespaces/longhorn-system/cronjobs/stuendlich');
  assert.equal(await read('longhorn-system', 'taeglich'), undefined);
  await assert.rejects(read('shipli-system', 'shipli-db-dump'));
  server.close();
});

// der Alarm nützt nur, wenn Namen und Rechte in den Manifesten zu den Jobs passen
test('Manifeste: Shipli darf genau die geprüften CronJobs lesen, und die gibt es', db, async () => {
  const asked: string[] = [];
  await checkBackups(async (ns, name) => { asked.push(`${ns}/${name}`); return job(start); }, async () => true, start);
  const yaml = (file: string) => loadAllYaml(readFileSync(file, 'utf8').replace(/\$\{\w+\}/g, 'x')) as { kind: string; metadata: { name: string; namespace: string }; rules: { resources: string[]; resourceNames?: string[]; verbs: string[] }[]; roleRef: { name: string }; subjects: { name: string }[] }[];
  const backup = yaml('infra/backup.yaml').filter((o) => o.kind === 'CronJob' || o.kind === 'RecurringJob').map((o) => `${o.metadata.namespace}/${o.metadata.name}`);
  assert.deepEqual(backup.sort(), asked.sort());
  const shipli = yaml('deploy/shipli.yaml');
  const binding = (o: typeof shipli[number]) => shipli.find((b) => b.kind === 'RoleBinding' && b.metadata.namespace === o.metadata.namespace && b.roleRef.name === o.metadata.name);
  // der CronJob backup-waechter hat seine eigene Rolle
  const allowed = shipli.filter((o) => o.kind === 'Role' && binding(o)?.subjects.some((s) => s.name === 'shipli')).flatMap((o) => o.rules.filter((r) => r.resources.includes('cronjobs')).flatMap((r) => {
    assert.deepEqual(r.verbs, ['get']);
    return r.resourceNames!.map((n) => `${o.metadata.namespace}/${n}`);
  }));
  assert.deepEqual(allowed.sort(), asked.sort());
  assert.match(readFileSync('deploy/shipli.yaml', 'utf8'), /name: SHIPLI_BACKUP_TARGET, value: "\$\{SHIPLI_BACKUP_TARGET\}"/);
});
