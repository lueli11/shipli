import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KubeConfig } from '@kubernetes/client-node';
import { acceptInvite, createInvite, userBySession, type User } from './auth.ts';
import { listApps, redirectManifests, syncAppHttps, type State } from './app-https.ts';
import type { Certificate } from './cluster-health.ts';
import { sql } from './db.ts';
import { createProject, deleteProject, listProjects } from './projects.ts';
import { DAY, HOUR, MIN } from './watch.ts';

// Gegen eine nachgebaute Kubernetes-API, die sich Objekte merkt; cert-manager spielt der Test selbst
const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
const start = Date.parse('2027-01-02T12:00:00Z');
const kinds = {
  Certificate: 'certificates', IngressRoute: 'ingressroutes', Middleware: 'middlewares',
  // löscht deleteProject auch
  Deployment: 'deployments', Service: 'services', Secret: 'secrets', PersistentVolumeClaim: 'persistentvolumeclaims', Cluster: 'clusters',
};
const store = new Map<string, Certificate>(); // <namespace>/<kind>/<name>
const deleted: string[] = [];
let clock = start;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const path = req.url!.split('?')[0];
  const json = (value: unknown, code = 200) => void res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  if (path.endsWith('/v1') || path.endsWith('/v1alpha1')) return json({ resources: Object.entries(kinds).map(([kind, name]) => ({ kind, name, namespaced: true })) });
  if (path === '/apis/cert-manager.io/v1/certificates') return json({ items: [...store].filter(([key]) => key.includes('/certificates/')).map(([, c]) => c) });
  const key = path.split('/namespaces/')[1];
  if (req.method === 'DELETE') return store.delete(key) && deleted.push(key) ? json({}) : json({ code: 404 }, 404);
  if (req.method === 'PATCH') {
    const obj = JSON.parse(body);
    store.set(key, { ...obj, metadata: { ...obj.metadata, creationTimestamp: new Date(clock).toISOString() } });
    return json(obj);
  }
  json({ code: 404 }, 404);
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const dir = mkdtempSync(join(tmpdir(), 'shipli-https-'));
process.env.KUBECONFIG = join(dir, 'config');
writeFileSync(process.env.KUBECONFIG, JSON.stringify({
  apiVersion: 'v1', kind: 'Config', 'current-context': 'test', users: [{ name: 'test', user: {} }],
  clusters: [{ name: 'test', cluster: { server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'insecure-skip-tls-verify': true } }], contexts: [{ name: 'test', context: { cluster: 'test', user: 'test' } }],
}));
const kc = new KubeConfig();
kc.loadFromDefault();
for (const name of ['SHIPLI_HTTP_PORT', 'SHIPLI_DOMAIN_SCHEME', 'SHIPLI_HIDE_APP_URL']) delete process.env[name];

after(async () => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true });
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${`h${suffix}%`}`;
  await sql`DELETE FROM invites WHERE name LIKE ${`h${suffix}%`}`;
  await sql.end();
});

const newUser = async (tag: string) => (await userBySession(await acceptInvite(await createInvite(`h${suffix}${tag}@example.com`, `h${suffix}${tag}`), 'langes-passwort')))!;
const hostOf = (u: User, name: string) => `${name}--${u.name}.203-0-113-7.sslip.io`;

/** Neuer User mit ausgerollten Apps; jeder Test sieht nur seine eigenen. */
async function setup(tag: string, ...names: string[]) {
  store.clear();
  clock = start;
  const u = await newUser(tag);
  await sql`UPDATE users SET max_projects = 100 WHERE id = ${u.id}`;
  const ids: Record<string, number> = {};
  for (const name of names) {
    ids[name] = await createProject(u, name, 'https://github.com/a/b');
    await sql`INSERT INTO deployments (project_id, status, url) VALUES (${ids[name]}, 'done', ${`http://${hostOf(u, name)}`})`;
  }
  const state: State = { started: {}, again: {} };
  const asked: string[] = [];
  const key = (kind: keyof typeof kinds, name: string) => `shipli-u-${u.name}/${kinds[kind]}/${name}`;
  return {
    u, ids, state, asked, key,
    pass: async (reach: boolean | Error = true) => syncAppHttps(kc, sql, (await listApps(sql)).filter((a) => a.user === u.name), state,
      async (host) => { asked.push(host); if (reach instanceof Error) throw reach; return reach; }, clock),
    certs: () => [...store.keys()].filter((k) => k.includes('/certificates/')).map((k) => k.split('/')[2].replace('--https', '')).sort(),
    /** cert-manager: ausgestellt oder (valid: false) abgelaufen. */
    issue: (name: string, valid = true) => {
      store.get(key('Certificate', `${name}--https`))!.status = { notAfter: new Date(clock + (valid ? 90 : -1) * DAY).toISOString(), conditions: [{ type: 'Ready', status: valid ? 'True' : 'False' }] };
    },
    redirects: (name: string) => store.has(key('IngressRoute', `${name}--https-http`)),
    live: async (name: string) => (await listProjects(u.id)).find((p) => p.name === name)!.live!.split(':')[0],
  };
}

test('Weiterleitung gewinnt gegen die App, verliert gegen den Solver von cert-manager, und bleibt nicht im Browser hängen', () => {
  const [mw, route] = redirectManifests({ id: 1, name: 'blog', user: 'anna', quiet: false, url: null }, 'blog--anna.example.com') as unknown as { spec: any }[];
  const [r] = route.spec.routes;
  const app = 'Host(`blog--anna.example.com`)';
  assert.ok(r.priority > app.length && r.priority < `${app} && Path(\`/.well-known/acme-challenge/x\`)`.length);
  assert.equal(r.match, `${app} && !Header(\`X-Forwarded-Proto\`, \`https\`)`, 'wer schon per HTTPS bei einem Proxy davor ist, bleibt dort');
  assert.deepEqual(mw.spec.redirectScheme, { scheme: 'https', permanent: false });
});

test('https erst mit Zertifikat und offenem Port 443, nach dem Ablauf zurück auf http', db, async () => {
  const t = await setup('a', 'blog');
  await t.pass();
  const cert = store.get(t.key('Certificate', 'blog--https'))!;
  assert.deepEqual(cert.spec.dnsNames, [hostOf(t.u, 'blog')]);
  assert.ok(store.has(t.key('IngressRoute', 'blog--https')));
  await t.pass();
  assert.deepEqual([t.asked, t.redirects('blog'), await t.live('blog')], [[], false, 'http'], 'noch kein Zertifikat');

  t.issue('blog');
  await t.pass(false);
  assert.deepEqual([t.asked.length, t.redirects('blog'), await t.live('blog')], [1, false, 'http'], 'Port 443 zu');
  clock += MIN;
  await t.pass();
  assert.equal(t.asked.length, 1, 'höchstens ein Test pro Stunde');
  clock += HOUR;
  await t.pass(new Error('Globalping weg'));
  assert.deepEqual([t.asked.length, t.redirects('blog')], [2, false]);
  clock += HOUR;
  await t.pass();
  assert.deepEqual([t.redirects('blog'), await t.live('blog')], [true, 'https']);
  await t.pass();
  assert.equal(t.asked.length, 3, 'danach kein Test mehr');

  // ein Deploy, der vor der Umstellung begann, schreibt noch http
  await sql`INSERT INTO deployments (project_id, status, url) VALUES (${t.ids.blog}, 'done', ${`http://${hostOf(t.u, 'blog')}`})`;
  await t.pass();
  assert.equal(await t.live('blog'), 'https');

  t.issue('blog', false);
  await t.pass();
  assert.deepEqual([t.redirects('blog'), await t.live('blog'), t.certs()], [false, 'http', ['blog']], 'cert-manager versucht es weiter');
});

test('Nicht alle auf einmal: drei unterwegs, 20 pro User und Woche, neue zuerst; was nicht klappt, macht Platz', db, async () => {
  const t = await setup('b', ...Array.from({ length: 24 }, (_, i) => `app${i}`));
  await t.pass();
  await t.pass();
  assert.deepEqual(t.certs(), ['app21', 'app22', 'app23']);
  // Port 80 zu: nach einer Stunde kommen andere dran, diese erst am nächsten Tag wieder
  clock += HOUR;
  await t.pass();
  assert.deepEqual(t.certs(), ['app18', 'app19', 'app20']);
  assert.equal(Object.keys(t.state.started).length, 3, 'gescheiterte zählen nicht');
  for (let i = 0; i < 12; i++) {
    for (const name of t.certs()) t.issue(name);
    await t.pass();
  }
  assert.equal(t.certs().length, 20);
  // gelöschte Projekte zählen weiter, sonst bräuchte ein User mit Löschen und neu Anlegen das Limit aller auf
  await deleteProject(t.u, t.ids.app20, 'app20');
  clock += DAY + MIN;
  await t.pass();
  assert.equal(t.certs().length, 19);
  clock += 7 * DAY;
  await t.pass();
  assert.equal(t.certs().length, 22);
  // das Limit für alle zusammen
  t.state.started = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`x${i}`, { at: new Date(clock).toISOString(), user: 'andere' }]));
  for (const name of t.certs()) t.issue(name);
  await t.pass();
  assert.equal(t.certs().length, 22);
});

test('Ohne Zertifikat bleiben: nie deployt, gestoppt, Name mit zwei Zeichen', db, async () => {
  const t = await setup('c', 'ab', 'steht');
  await createProject(t.u, 'neu', 'https://github.com/a/b');
  await sql`UPDATE projects SET stopped = true WHERE id = ${t.ids.steht}`;
  await t.pass();
  assert.deepEqual(t.certs(), []);
});

test('Abgeschaltet, mit Proxy davor, Domain gewechselt, Projekt gelöscht: alles wird abgeräumt', db, async () => {
  const t = await setup('d', 'blog');
  const on = async () => {
    await t.pass();
    t.issue('blog');
    clock += HOUR;
    await t.pass();
    assert.deepEqual([t.redirects('blog'), await t.live('blog')], [true, 'https']);
  };
  for (const [name, value, live] of [['SHIPLI_DOMAIN_SCHEME', 'http-only', 'http'], ['SHIPLI_DOMAIN_SCHEME', 'https', 'https'], ['SHIPLI_HIDE_APP_URL', '1', undefined]] as const) {
    await on();
    process.env[name] = value;
    deleted.length = 0;
    try {
      await t.pass();
      assert.deepEqual([...store.keys()], [], value);
      assert.equal(deleted[0], t.key('IngressRoute', 'blog--https-http'), 'zuerst die Weiterleitung, sonst führt sie ins Leere');
      // mit Proxy davor gilt https weiter, sonst liefe die App ohne Weiterleitung unter einer Adresse ohne Zertifikat
      if (live) assert.equal(await t.live('blog'), live, value);
    } finally {
      delete process.env[name];
    }
    await t.pass();
  }
  await on();
  await sql`INSERT INTO deployments (project_id, status, url) VALUES (${t.ids.blog}, 'done', ${`http://blog--${t.u.name}.apps.example.com`})`;
  await t.pass();
  assert.deepEqual([...store.keys()], []);
  await t.pass();
  assert.deepEqual(store.get(t.key('Certificate', 'blog--https'))!.spec.dnsNames, [`blog--${t.u.name}.apps.example.com`]);

  await deleteProject(t.u, t.ids.blog, 'blog');
  assert.deepEqual([...store.keys()], []);
  // der Durchgang lief noch, während das Projekt gelöscht wurde
  store.set(t.key('Certificate', 'blog--https'), { metadata: { name: 'blog--https', namespace: `shipli-u-${t.u.name}` }, spec: {} });
  await t.pass();
  assert.deepEqual([...store.keys()], []);
});
