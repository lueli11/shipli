import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTcpServer, type AddressInfo } from 'node:net';
import { KubeConfig, type V1Deployment, type V1Job } from '@kubernetes/client-node';
import { acceptInvite, createApiToken, createInvite, createSession, login, resetPassword, setMails, setUserLang, unsubscribe, userByApiToken, userBySession, type User } from './auth.ts';
import { createProject, deleteAccount, deleteProject, deleteUser, deploysAhead, getDeployment, getDeploymentState, getLogSince, getProject, listDeployments, listEnvKeys, listProjects, maybeTargets, resetUserPassword, setBranch, setBuild, setEnv, setEnvs, setReplicas, setStopped, setSuspended, setVolume, failStaleDeploys, rollbackTargets, startDeploy, startDeploysForPush, startPending, startRestart, startRollback, setChecks, undoFailedRollouts } from './projects.ts';
import { countLostUploads, registryRoom } from './limits.ts';
import { watchCrashes } from './alarm.ts';
import { reportDeploy } from './commit-status.ts';
import { createDatabase, deleteDatabase, refreshDatabases, refreshPolicies, setDatabaseEnv } from './databases.ts';
import { dumpDatabase } from './db-dump.ts';
import { envHash, imageBytes, runtimeLog } from './deploy.ts';
import { envSecretIn } from './rollout.ts';
import { envAt, githubAt, seal, unseal } from './crypt.ts';
import { sql } from './db.ts';

// Deploy von Anfang bis Ende gegen eine nachgebaute Kubernetes-API auf localhost, ohne Cluster und ohne GitHub
const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
const sha = 'f'.repeat(40);

const kinds: Record<string, string> = {
  Namespace: 'namespaces', ResourceQuota: 'resourcequotas', LimitRange: 'limitranges', Secret: 'secrets', Service: 'services',
  PersistentVolumeClaim: 'persistentvolumeclaims', NetworkPolicy: 'networkpolicies', Deployment: 'deployments',
  IngressRoute: 'ingressroutes', Middleware: 'middlewares', Certificate: 'certificates', Cluster: 'clusters',
};
let buildLog: (res: ServerResponse) => void | Promise<void> = (res) => void res.end('gebaut\n');
let onDelete: (() => Promise<void>) | undefined;
let onApply: (() => Promise<void>) | undefined; // kurz bevor ein Deployment ankommt
let gateLog = '';
let buildStatus: { succeeded?: number; failed?: number } = { succeeded: 1 };
let zotMetrics = '';
let zotManifest: unknown = { layers: [{ size: 1000 }] };
// Projekt → Pods und Image, wie es Shipli zuletzt verlangt hat
const pods = new Map<string, number>();
const images = new Map<string, string>();
// Vorlage der Pods und Inhalt der Secrets, wie zuletzt angelegt
const templates = new Map<string, { metadata: { annotations: Record<string, string> }; spec: { containers: { env: { name: string }[] }[] } }>();
const secrets = new Map<string, Record<string, string>>();
let jobs = 0;
// Deployments, wie sie im Cluster stehen; starts: wird eine Version bereit? Und was sich daran ändert, der Reihe nach
const deployments = new Map<string, V1Deployment>();
let starts = (_d: V1Deployment) => true;
let onApplied: (() => Promise<void>) | undefined;
let rolling = false; // angewendet, aber noch nicht bereit
let quotaFails = 0; // so oft meldet das Deployment noch, dass die Quota keinen Pod zulässt
const steps: string[] = [];
// Befehl vor dem Umschalten: der letzte Job, und wie er endet
let command: V1Job | undefined;
let onCommand: (() => Promise<void>) | undefined;
let commandEnd: { type: string; reason?: string; exitCode: number } = { type: 'Complete', exitCode: 0 };
const deletedSecrets: string[] = [];

/** JSON-Patch auf ein Deployment; false: ein test schlug fehl. */
function patchDeployment(target: V1Deployment, ops: { op: string; path: string; value?: unknown }[]): boolean {
  for (const { op, path, value } of ops) {
    const keys = path.split('/').slice(1).map((k) => k.replaceAll('~1', '/'));
    const last = keys.pop()!;
    const parent = keys.reduce((o, k) => (o as Record<string, unknown>)?.[k], target as unknown) as Record<string, unknown> | undefined;
    if (op === 'test' && parent?.[last] !== value) return false;
    if (op === 'replace') parent![last] = value;
    if (op === 'remove') delete parent![last];
  }
  return true;
}
// clone scheitert: bei der ersten Abfrage läuft er noch, danach ist er gescheitert und nichts nach ihm startet
let cloneFails: 'running' | 'terminated' | undefined;
// was der nächste Build liefert, und Tag → Digest, wie zot es kennt
let builtDigest = `sha256:${'a'.repeat(64)}`;
const tags = new Map<string, string>();
let onHead: (() => Promise<void>) | undefined;
let onScale: (() => Promise<number | void>) | undefined; // bevor nur die Anzahl Pods ankommt; eine Zahl ist der Fehler, der zurückkommt
let onRollout: (() => Promise<void>) | undefined; // bei jeder Abfrage, ob die App schon läuft
// Pods der App, und wie viele Abfragen lang der Controller die neue Vorlage noch nicht gesehen hat
let appPods: unknown[] = [];
let unobserved = 0;
const appLogs: string[] = [];
// Aussetzer der Kubernetes-API: nach skip passenden Anfragen scheitert eine, mit 503, abgerissener Verbindung, oder sie
// kommt an und nur ihre Antwort geht verloren
let outage: { at: RegExp; skip: number; kind: '503' | 'Abbruch' | 'Antwort verloren' } | undefined;
// Jobs und Secrets der Builds, und der Ordner der App, falls es ihn gibt, samt den Versuchen, ihn zu löschen
const created = new Set<string>();
let folder: string | undefined;
const folderDeletes: unknown[] = [];
// belegte Grenze des Users, sonst kennt die API sie nicht
// Namespaces, die es schon gibt, und jede NetworkPolicy, die ankam
const namespaces = new Set<string>();
const clusterPatches: unknown[] = [];
let quotaUsed: Record<string, string> | undefined;
const policies: { metadata: { name: string; namespace: string }; spec: { ingress: { from?: unknown }[] } }[] = [];
// Job eines Datenbank-Downloads; dumpJob startet ihn, oder meldet 409, wenn schon einer läuft
let dumpJob: ((job: V1Job) => number) | undefined;
const dbStatus = { spec: { instances: 1 }, status: { phase: 'Cluster in healthy state', readyInstances: 1 } };

async function cluster(req: IncomingMessage, res: ServerResponse) {
  const { pathname } = new URL(req.url!, 'http://x');
  let lost = false;
  if (outage?.at.test(`${req.method} ${req.url}`) && outage.skip-- === 0) {
    const { kind } = outage;
    outage = undefined;
    if (kind === 'Abbruch') return void req.socket.destroy();
    if (kind === '503') return void res.writeHead(503, { 'Content-Type': 'text/plain' }).end('apiserver not ready');
    lost = true;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.method === 'DELETE') await onDelete?.();
  if (req.method === 'PATCH' && pathname.includes('/deployments/') && body.startsWith('[') && !pods.has(pathname.split('/').at(-1)!)) {
    return void res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"kind":"Status","code":404}');
  }
  if (req.method === 'PATCH' && pathname.includes('/deployments/')) {
    const patch = JSON.parse(body);
    const code = await (Array.isArray(patch) ? onScale : onApply)?.();
    if (code) return void res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify({ kind: 'Status', code }));
    const env = Array.isArray(patch) && patch.find((p) => p.path === '/spec/template/spec/containers/0/env')?.value;
    const template = templates.get(pathname.split('/').at(-1)!);
    if (env && template) template.spec.containers[0].env = env;
    const replicas = Array.isArray(patch) ? patch.find((p) => p.path === '/spec/replicas')?.value : patch.spec.replicas;
    if (replicas !== undefined) pods.set(pathname.split('/').at(-1)!, replicas);
    if (!Array.isArray(patch)) images.set(pathname.split('/').at(-1)!, patch.spec.template.spec.containers[0].image);
    if (!Array.isArray(patch)) templates.set(pathname.split('/').at(-1)!, patch.spec.template);
  }
  if (req.method === 'DELETE' && pathname.includes('/secrets/')) deletedSecrets.push(pathname.split('/').at(-1)!);
  if (req.method === 'PATCH' && pathname.includes('/secrets/') && !body.startsWith('[')) secrets.set(pathname.split('/').at(-1)!, JSON.parse(body).stringData);
  if (req.method === 'PATCH' && pathname.includes('/networkpolicies/')) policies.push(JSON.parse(body));
  if (req.method === 'PATCH' && pathname.includes('/clusters/')) clusterPatches.push([pathname.split('/').slice(-3).join('/'), req.headers['content-type'], JSON.parse(body).spec]);
  const json = (value: unknown, status = 200) => void (lost ? req.socket.destroy() : res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)));
  const last = pathname.split('/').at(-1)!;
  if (pathname.includes('/deployments/') || pathname.endsWith('/v1/deployments')) {
    if (pathname.endsWith('/deployments')) return json({ items: [...deployments.values()].filter((d) => d.metadata!.labels?.['shipli/rollout']) });
    const key = `${pathname.split('/').at(-3)}/${last}`;
    const known = deployments.get(key);
    if (req.method === 'PATCH') {
      const patch = JSON.parse(body);
      if (Array.isArray(patch)) {
        if (known && !patchDeployment(known, patch)) return json({ kind: 'Status', code: 422 }, 422);
        return json(known ?? {});
      }
      steps.push(`Deployment ${patch.spec.template.spec.containers[0].image.split(':').at(-1)[0]}`);
      deployments.set(key, { ...patch, metadata: { ...patch.metadata, uid: 'd1', generation: 1 } });
      rolling = true;
      await onApplied?.();
      return json(deployments.get(key));
    }
    if (req.method === 'GET') {
      if (!known) return json({ kind: 'Status', code: 404 }, 404);
      if (rolling) await onRollout?.();
      const failing = !!known.metadata!.labels!['shipli/rollout'] && quotaFails-- > 0;
      const n = starts(known) && !failing ? known.spec!.replicas : 0;
      if (n === known.spec!.replicas && unobserved <= 0) rolling = false;
      return json({ ...known, status: { ...(failing && { conditions: [{ type: 'ReplicaFailure', status: 'True', message: 'exceeded quota: shipli-default' }] }), observedGeneration: unobserved-- > 0 ? 0 : 1, updatedReplicas: n, availableReplicas: n } });
    }
  }
  if (pathname.includes('/shipli-u-') && command && req.url!.includes('job-name%3Dc1')) return json({ items: [{ metadata: { name: 'c1-pod' }, status: { containerStatuses: [{ name: 'app', state: { terminated: commandEnd } }] } }] });
  if (last === 'c1-pod') return json({ metadata: { name: last }, status: { containerStatuses: [{ name: 'app', state: { terminated: commandEnd } }] } });
  if (pathname.endsWith('/c1-pod/log')) return void res.end('migriert\n');
  if (last === 'c1') return json({ status: { conditions: [{ ...commandEnd, status: 'True' }] } });
  if (!dumpJob && pathname.includes('/shipli-u-') && last === 'jobs') {
    if (req.method === 'GET') return json({ items: [] });
    command = JSON.parse(body);
    steps.push('Befehl');
    await onCommand?.();
    return json({ metadata: { name: 'c1', uid: 'c-uid' } });
  }
  if (pathname === '/metrics') return void res.end(zotMetrics);
  if (pathname === '/v2/') return json({}, 401); // zot ohne Anmeldung: lebt
  if (pathname.startsWith('/v2/') && req.method === 'HEAD') {
    await onHead?.();
    const digest = tags.get(last);
    return void res.writeHead(digest ? 200 : 404, digest ? { 'Docker-Content-Digest': digest } : {}).end();
  }
  if (pathname.startsWith('/v2/')) return json(zotManifest); // zot
  if (/^\/apis?\/([^/]+\/)?v1(alpha1)?$/.test(pathname)) {
    return json({ resources: Object.entries(kinds).map(([kind, name]) => ({ kind, name, namespaced: kind !== 'Namespace' })) });
  }
  if (cloneFails && pathname.endsWith('/log') && !req.url!.includes('container=clone')) return json({ kind: 'Status', code: 400 }, 400);
  if (pathname.endsWith('/log') && req.url!.includes('container=app')) {
    const line = `${pathname.split('/').slice(4, -1).join('/')}${req.url!.includes('previous=true') ? ' davor' : ''}`;
    appLogs.push(line);
    return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end(line);
  }
  if (pathname.endsWith('/log') && req.url!.includes('container=push')) return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end(gateLog);
  if (pathname.endsWith('/log')) return req.url!.includes('container=build') ? buildLog(res) : void res.end('geholt\n');
  if (quotaUsed && req.method === 'GET' && pathname.includes('/resourcequotas/')) return json({ status: { used: quotaUsed } });
  if (req.method === 'GET' && namespaces.has(last)) return json({});
  if (last === 'kubernetes') return json({ endpoints: [{ addresses: ['10.0.0.11'] }], ports: [{ port: 6443 }] });
  if (dumpJob && req.method === 'POST' && last === 'jobs') {
    const code = dumpJob(JSON.parse(body));
    return json(code === 201 ? { metadata: { name: 'd1', uid: 'dump-uid' } } : { kind: 'Status', code }, code);
  }
  if (dumpJob && req.url!.includes('controller-uid%3Ddump-uid')) return json({ items: [{ status: { podIP: '127.0.0.1' } }] });
  if (dumpJob && req.method === 'GET' && pathname.includes('/clusters/')) return json(dbStatus);
  if (req.method === 'POST' && pathname.includes('/shipli-builds/')) {
    const { name } = JSON.parse(body).metadata;
    const key = `${last}/${name}`;
    if (name && created.has(key)) return json({ kind: 'Status', code: 409 }, 409);
    created.add(key);
  }
  if (req.method === 'GET' && created.has(`jobs/${last}`)) return json({ metadata: { name: 'b1', uid: 'u1' } });
  if (folder && last.endsWith('-data')) {
    if (req.method === 'DELETE') {
      folderDeletes.push(body && JSON.parse(body).preconditions);
      folder = undefined;
    }
    return json({ metadata: { name: last, uid: 'ordner-1' } });
  }
  if (req.method === 'POST' && last === 'jobs') jobs++;
  if (req.method === 'POST') return json({ ...JSON.parse(body), metadata: { name: 'b1', uid: 'u1' } });
  if (last === 'pods') return json({ items: pathname.includes('shipli-builds') ? [{ metadata: { name: 'b1-pod' } }] : appPods });
  if (last === 'b1-pod' && cloneFails) {
    const state = cloneFails === 'running' ? { running: {} } : { terminated: { exitCode: 1 } };
    cloneFails = 'terminated';
    const waiting = { waiting: { reason: 'PodInitializing' } };
    return json({ metadata: { name: last }, status: { initContainerStatuses: [{ name: 'clone', state }, { name: 'push', state: waiting }], containerStatuses: [{ name: 'build', state: waiting }] } });
  }
  if (last === 'b1-pod') {
    const done = { terminated: { exitCode: 0, message: JSON.stringify({ 'containerimage.digest': builtDigest }) } };
    return json({ metadata: { name: last }, status: { initContainerStatuses: ['clone', 'prepare'].map((name) => ({ name, state: done })), containerStatuses: [{ name: 'build', state: done }] } });
  }
  if (pathname.endsWith('/jobs/b1')) return json({ status: buildStatus });
  if (req.method === 'GET' || req.method === 'DELETE') return json({ kind: 'Status', code: 404 }, 404);
  return json(JSON.parse(body));
}
const server = createServer((req, res) => void cluster(req, res));
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const dir = mkdtempSync(join(tmpdir(), 'shipli-test-'));
process.env.KUBECONFIG = join(dir, 'config');
process.env.SHIPLI_REGISTRY_API = url;
delete process.env.SHIPLI_REGISTRY_INSTANCES;
writeFileSync(process.env.KUBECONFIG, JSON.stringify({
  apiVersion: 'v1', kind: 'Config', 'current-context': 'test', users: [{ name: 'test', user: {} }],
  clusters: [{ name: 'test', cluster: { server: url, 'insecure-skip-tls-verify': true } }], contexts: [{ name: 'test', context: { cluster: 'test', user: 'test' } }],
}));

// Mailserver, der nur annimmt; smtpDown: legt gleich wieder auf
const mails: string[] = [];
let smtpDown = false;
const smtp = createTcpServer((socket) => {
  if (smtpDown) return void socket.destroy();
  let data = '';
  let body = false;
  socket.on('error', () => {});
  socket.write('220 test\r\n');
  socket.on('data', (chunk) => {
    data += chunk;
    for (let end; (end = data.indexOf(body ? '\r\n.\r\n' : '\r\n')) >= 0;) {
      const part = data.slice(0, end);
      data = data.slice(end + (body ? 5 : 2));
      if (body) mails.push(part.replaceAll('=\r\n', '').replaceAll('=3D', '='));
      body = !body && part === 'DATA';
      socket.write(body ? '354 los\r\n' : '250 ok\r\n');
    }
  });
});
await new Promise<void>((r) => smtp.listen(0, '127.0.0.1', r));

/** Mit Mailserver; gibt zurück, was in dieser Zeit ankam. Deploys warten nicht auf ihre Mail, darum die Pause am Ende. */
async function mailed(run: () => Promise<unknown>): Promise<string[]> {
  mails.length = 0;
  process.env.SHIPLI_SMTP_URL = `smtp://127.0.0.1:${(smtp.address() as AddressInfo).port}`;
  try {
    await run();
    // 300 ms nach der letzten Mail; kommt keine, erst nach 1,5 s aufgeben (auf einem ausgelasteten Rechner dauert die erste)
    for (let seen = 0, last = Date.now(); Date.now() - last < (seen ? 300 : 1500); await new Promise((r) => setTimeout(r, 20))) {
      if (mails.length !== seen) [seen, last] = [mails.length, Date.now()];
    }
    return [...mails];
  } finally {
    delete process.env.SHIPLI_SMTP_URL;
  }
}

after(async () => {
  smtp.close();
  // zuerst: scheitert das Aufräumen in der Datenbank, hielte der Server den Testlauf sonst offen
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true });
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${'p' + suffix + '%'}`;
  await sql`DELETE FROM invites WHERE name LIKE ${'p' + suffix + '%'}`;
  await sql`DELETE FROM login_failures WHERE key LIKE ${'mail:p' + suffix + '%'}`;
  await sql.end();
});

/** Webhook-Inhalt wie von GitHub; der Standard-Branch heisst main. */
const push = (repo: string, branch: string, c: string) => ({ ref: `refs/heads/${branch}`, after: c.repeat(40), repository: { full_name: repo, default_branch: 'main' } });

async function newUser(tag: string) {
  const name = `p${suffix}-${tag}`;
  return (await userBySession(await acceptInvite(await createInvite(`${name}@example.com`, name), 'langes-passwort')))!;
}

test('Deploy läuft durch, das ganze Log bleibt', db, async () => {
  const u = await newUser('normal');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const d = await startDeploy(u, id, sha);
  await d.run();
  const done = (await getDeployment(u.id, d.id))!;
  assert.equal(done.status, 'done', done.log);
  assert.match(done.log, /geholt[\s\S]*gebaut[\s\S]*Läuft nach/);
});

test('Vom Log kommt nur, was neu ist; passt der Stand des Browsers nicht mehr, das ganze', db, async () => {
  const u = await newUser('stueck');
  const project = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const text = `${'x'.repeat(100)}\n▸ Zürich 🚀\nab`;
  const all = Buffer.from(text);
  const [{ id }] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, log) VALUES (${project}, ${text}) RETURNING id`;
  const since = async (after?: number, mark?: string) => (await getLogSince(u.id, id, after, mark))!;
  const set = (log: string) => sql`UPDATE deployments SET log = ${log} WHERE id = ${id}`;

  const first = await since();
  assert.deepEqual(first, { id, status: 'building', url: null, from: 0, bytes: all.length, mark: first.mark, log: text });
  for (let after = 1; after <= all.length + 1; after++) {
    const r = await since(after);
    // hinter dem Ende oder mitten in ü oder 🚀: von vorne
    const from = after > all.length || (all[after] & 0xc0) === 0x80 ? 0 : after;
    assert.deepEqual([r.from, r.log, r.bytes], [from, all.subarray(from).toString(), all.length], `after=${after}`);
  }
  for (const bad of [NaN, -1, 1.5, 2 ** 31, 1e12, Infinity]) assert.equal((await since(bad)).log, text);

  await sql`UPDATE deployments SET log = log || ' neu', status = 'failed' WHERE id = ${id}`;
  const second = await since(first.bytes, first.mark);
  assert.deepEqual([second.from, second.log, second.status], [first.bytes, ' neu', 'failed']);
  assert.deepEqual(await since(second.bytes, second.mark), { ...second, from: second.bytes, log: '' });
  // der Stand hängt nur am Log, egal ob er aus einem Stück oder aus dem ganzen Log kommt
  assert.equal((await since()).mark, second.mark);

  // das Umschalten der Datenbank verlor „ neu“, danach kam anderes dazu: gleich viele Bytes davor, anderer Inhalt
  await set(`${text} und noch mehr`);
  const healed = await since(second.bytes, second.mark);
  assert.deepEqual([healed.from, healed.log], [0, `${text} und noch mehr`]);
  await set('');
  assert.deepEqual(await since(second.bytes, second.mark), { ...healed, bytes: 0, mark: (await since()).mark, log: '' });

  assert.equal((await getDeploymentState(u.id, id))!.status, 'failed');
  assert.ok(!('log' in (await getDeploymentState(u.id, id))!));
});

test('Scheitert schon das Holen (z. B. Dockerfile fehlt), endet der Deploy sofort und belegt keinen Platz', { ...db, timeout: 20_000 }, async () => {
  const u = await newUser('clone');
  const id = await createProject(u, 'clone', 'https://github.com/lueli11/webseite');
  const { left } = await registryRoom(u.id, u.name);
  cloneFails = 'running';
  buildStatus = { failed: 1 };
  try {
    const d = await startDeploy(u, id, sha);
    await d.run();
    const failed = (await getDeployment(u.id, d.id))!;
    assert.equal(failed.status, 'failed');
    assert.match(failed.log, /geholt[\s\S]*Build fehlgeschlagen, Details im Log oben/);
    assert.doesNotMatch(failed.log, /Image bauen/);
    assert.equal((await registryRoom(u.id, u.name)).left, left);
  } finally {
    [cloneFails, buildStatus] = [undefined, { succeeded: 1 }];
  }
});

// ein einziges 503 beendete den Deploy als gescheitert, obwohl der Build weiterlief oder die neue Version schon lief
for (const [what, kind, at, skip] of [
  ['Pod des Builds suchen', '503', /^GET .*\/pods\?labelSelector=job-name/, 0],
  ['Secret anlegen', 'Antwort verloren', /^POST .*\/secrets/, 0],
  ['Job anlegen', 'Antwort verloren', /^POST .*\/jobs/, 0],
  ['Secret an den Job hängen', 'Abbruch', /^PATCH .*\/shipli-builds\/secrets\//, 0],
  ['Schritt des Builds', '503', /^GET .*\/pods\/b1-pod$/, 0],
  ['Ende des Builds', 'Abbruch', /^GET .*\/jobs\/b1$/, 3], // davor fragt followLog einmal pro Schritt
  ['Log des Wächters', '503', /^GET .*container=push/, 0],
  ['Digest', 'Abbruch', /^GET .*\/pods\/b1-pod$/, 8], // die letzte Abfrage des Pods
  ['Grenze des Users', 'Abbruch', /^GET .*\/resourcequotas\//, 0],
  ['App ausrollen', 'Antwort verloren', /^PATCH .*\/deployments\/app/, 0],
  ['Rollout', '503', /^GET .*\/deployments\/app$/, 0],
  ['Ordner suchen', 'Abbruch', /^GET .*\/persistentvolumeclaims\/app-data/, 0],
  ['Ordner löschen', 'Antwort verloren', /^DELETE .*\/persistentvolumeclaims\/app-data/, 0],
] as const) {
  test(`Kubernetes-API setzt kurz aus (${what}, ${kind}): der Deploy läuft trotzdem durch`, { ...db, timeout: 60_000 }, async () => {
    const u = await newUser(`aus${Buffer.from(what + kind).reduce((a, b) => (a * 31 + b) % 9999, 0)}`);
    const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
    const { left } = await registryRoom(u.id, u.name);
    quotaUsed = { pods: '1000' };
    outage = { at, skip, kind };
    folder = 'da';
    const before = [jobs, folderDeletes.length];
    try {
      const d = await startDeploy(u, id, sha);
      await d.run();
      const done = (await getDeployment(u.id, d.id))!;
      assert.equal(outage, undefined, 'der Aussetzer kam nie');
      assert.equal(done.status, 'done', done.log);
      // ohne die Grenze startete der neue Pod neben dem alten und scheiterte an ihr
      assert.match(done.log, /Kein Platz für einen zweiten Pod/);
      assert.equal(jobs, before[0] + 1, 'genau ein Build');
      assert.deepEqual([folder, folderDeletes.slice(before[1])], [undefined, [{ uid: 'ordner-1' }]]);
      // ohne Log des Wächters galt der ganze freie Platz als hochgeladen, der User konnte 3 h nicht mehr bauen
      assert.equal((await registryRoom(u.id, u.name)).left, left);
    } finally {
      [outage, quotaUsed, folder] = [undefined, undefined, undefined];
    }
  });
}

/** Baut einen Commit aus einem Zeichen, das Image bekommt dasselbe Zeichen als Digest. */
async function deployed(u: User, id: number, c: string, digest = c) {
  builtDigest = `sha256:${digest.repeat(64)}`;
  const d = await startDeploy(u, id, c.repeat(40));
  await d.run();
  tags.set(c.repeat(40), builtDigest);
  const done = (await getDeployment(u.id, d.id))!;
  assert.equal(done.status, 'done', done.log);
  return d.id;
}

test('Der letzte Deploy ist der mit der höchsten Nummer, und der Index dafür passt zu ORDER BY -id', db, async () => {
  const u = await newUser('neuester');
  const [id, never] = [await createProject(u, 'alt', 'https://github.com/lueli11/webseite'), await createProject(u, 'nie', 'https://github.com/lueli11/webseite')];
  // nach einem Failover kann die Uhr der Datenbank zurückspringen: created_at zählt nicht
  const add = async (status: string, url: string | null, hour: number) => (await sql<{ id: number }[]>`
    INSERT INTO deployments (project_id, status, url, created_at) VALUES (${id}, ${status}, ${url}, now() - ${hour} * interval '1 hour') RETURNING id`)[0].id;
  const ids = [await add('done', 'https://eins.example.com', 1), await add('done', 'https://zwei.example.com', 3), await add('failed', null, 2)];
  const seen = Object.fromEntries((await listProjects(u.id)).map((p) => [p.name, [p.deployment_id, p.status, p.live]]));
  assert.deepEqual(seen, { alt: [ids[2], 'failed', 'https://zwei.example.com'], nie: [null, null, null] });
  assert.equal((await getProject(u.id, id))!.url, 'https://zwei.example.com');
  assert.equal((await getProject(u.id, never))!.url, null);
  assert.deepEqual((await listDeployments(u.id, id)).map((d) => d.id), ids.toReversed());

  // die Testtabelle ist klein, da läse Postgres sie auch mit passendem Index ganz
  const plan = await sql.begin(async (tx) => {
    await tx`SET LOCAL enable_seqscan = off`;
    return tx<{ 'QUERY PLAN': string }[]>`EXPLAIN SELECT id FROM deployments WHERE project_id = ${id} ORDER BY -id LIMIT 1`;
  });
  assert.match(plan.map((r) => r['QUERY PLAN']).join('\n'), /^Limit.*\n +->  Index Scan using deployments_latest/);
});

test('Zurückrollen startet das Image von damals ohne Build, als eigener Eintrag', db, async () => {
  const u = await newUser('zurueck');
  const id = await createProject(u, 'zurueck', `https://github.com/lueli11/${u.name}`);
  const [one, two] = [await deployed(u, id, '1'), await deployed(u, id, '2')];
  assert.deepEqual(await rollbackTargets(u, id), [one], 'nicht der, der gerade läuft');

  // ein gemerkter Push von vorher höbe das Zurückrollen gleich wieder auf; voller Speicher hält es nicht auf
  await sql`UPDATE projects SET pending_sha = ${'9'.repeat(40)} WHERE id = ${id}`;
  await sql`UPDATE deployments SET image_bytes = ${2 ** 50} WHERE id = ${two}`;
  const before = jobs;
  const back = await startRollback(u, id, one);
  await assert.rejects(startRollback(u, id, one), /läuft schon ein Build/);
  await back.run();
  const d = (await getDeployment(u.id, back.id))!;
  assert.equal(d.status, 'done', d.log);
  assert.equal(d.sha, '1'.repeat(40));
  assert.match(d.log, /Zurück auf das frühere Image[\s\S]*Läuft nach/);
  assert.equal(jobs, before, 'kein Build');
  assert.match(images.get('zurueck')!, new RegExp(`:${'1'.repeat(40)}@sha256:${'1'.repeat(64)}$`));
  assert.deepEqual(await rollbackTargets(u, id), [two], 'jetzt geht es wieder vor, nicht auf dasselbe');

  // der nächste Push deployt normal, auch einer während des Zurückrollens
  const again = await startRollback(u, id, two);
  assert.deepEqual(await startDeploysForPush(u.id, push(`lueli11/${u.name}`, 'main', '3')), []);
  await sql`UPDATE deployments SET image_bytes = 0 WHERE project_id = ${id}`;
  await again.run();
  assert.equal(jobs, before + 1);
  assert.match(images.get('zurueck')!, new RegExp(`:${'3'.repeat(40)}@`));
});

// GitHub als Attrappe: Branch → Commit; jede Anfrage dorthin steht in asked
async function withGithub(branches: Record<string, string>, run: (asked: string[]) => Promise<void>, defaultName: string | undefined = 'main') {
  const real = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = async (input, init) => {
    const at = String(input instanceof Request ? input.url : input);
    if (!at.startsWith('https://api.github.com/')) return real(input, init);
    const path = at.slice('https://api.github.com/repos/'.length);
    asked.push(path);
    const [, , what, ref] = path.split('/');
    if (what === undefined) return defaultName ? Response.json({ default_branch: defaultName }) : new Response('', { status: 403 });
    assert.deepEqual([what, path.split('/').length], ['commits', 4], path);
    const c = ref === 'HEAD' ? branches.main : branches[decodeURIComponent(ref).replace(/^heads\//, '')];
    return c ? new Response(c.repeat(40)) : Response.json({ message: 'No commit found for SHA' }, { status: 422 });
  };
  try {
    await run(asked);
  } finally {
    globalThis.fetch = real;
  }
}

test('Webhook: zwei Projekte am selben Repo, jedes deployt nur seinen Branch', db, async () => {
  const [u, other] = [await newUser('zwei'), await newUser('drittes')];
  const repo = `lueli11/${u.name}`;
  const [live, next] = [await createProject(u, 'live', `https://github.com/${repo}`), await createProject(u, 'next', `https://github.com/${repo}`, 1, ' release/1.0 ')];
  await createProject(other, 'fremd', `https://github.com/${repo}`);
  /** Projekte, die dieser Push startet; ihre Deploys enden gleich wieder. */
  const starts = async (payload: Parameters<typeof startDeploysForPush>[1]) => {
    const ids = (await startDeploysForPush(u.id, payload)).map((d) => d.id);
    const rows = await sql<{ project_id: number; branch: string }[]>`UPDATE deployments SET status = 'failed' WHERE id = ANY(${ids}) RETURNING project_id, branch`;
    return rows.map((r) => [r.project_id, r.branch]).sort();
  };
  assert.deepEqual(await starts(push(repo, 'main', 'a')), [[live, 'main']]);
  assert.deepEqual(await starts(push(repo, 'release/1.0', 'a')), [[next, 'release/1.0']]);
  assert.deepEqual(await starts(push(repo.toUpperCase(), 'main', 'a')), [[live, 'main']]);
  for (const ref of ['refs/heads/release', 'refs/heads/1.0', 'refs/heads/Main', 'refs/heads/feature/main', 'refs/tags/main', 'refs/tags/release/1.0', 'main']) {
    assert.deepEqual(await starts({ ...push(repo, '', 'a'), ref }), [], ref);
  }
  for (const branch of ['main', 'release/1.0']) assert.deepEqual(await starts({ ...push(repo, branch, '0'), deleted: true }), []);
  // auf GitHub umbenannt: leer folgt dem neuen Namen
  const renamed = (branch: string) => ({ ...push(repo, branch, 'b'), repository: { full_name: repo, default_branch: 'trunk' } });
  assert.deepEqual(await starts(renamed('trunk')), [[live, 'trunk']]);
  assert.deepEqual(await starts(renamed('main')), []);
  // beide auf demselben Branch
  await setBranch(u.id, next, 'main');
  assert.deepEqual(await starts(push(repo, 'main', 'c')), [[live, 'main'], [next, 'main']].sort());
  assert.equal((await sql`SELECT 1 FROM projects WHERE user_id = ${u.id} AND pending_sha IS NOT NULL`).length, 0);
});

test('Deploy von Hand nimmt den Branch des Projekts, Liste und Log nennen ihn', db, async () => {
  const u = await newUser('branch');
  const id = await createProject(u, 'branch', 'https://github.com/lueli11/webseite', 1, 'release/1.0');
  const run = async () => {
    const d = await startDeploy(u, id);
    await d.run();
    return (await getDeployment(u.id, d.id))!;
  };
  await withGithub({ main: '1', 'release/1.0': '2' }, async (asked) => {
    const release = await run();
    assert.deepEqual([release.status, release.sha, release.branch], ['done', '2'.repeat(40), 'release/1.0'], release.log);
    assert.match(release.log, /^▸ Commit 2222222 von lueli11\/webseite, Branch release\/1\.0$/m);
    assert.deepEqual(asked, ['lueli11/webseite/commits/heads%2Frelease%2F1.0']);

    await setBranch(u.id, id, 'gibt/es-nicht');
    const missing = await run();
    assert.deepEqual([missing.status, missing.branch], ['failed', 'gibt/es-nicht']);
    assert.match(missing.log, /✖ Branch "gibt\/es-nicht" gibt es in lueli11\/webseite nicht/);

    await setBranch(u.id, id, '');
    const main = await run();
    assert.deepEqual([main.status, main.sha, main.branch], ['done', '1'.repeat(40), 'main']);
  });
  // GitHub nennt den Standard-Branch nicht: der Deploy geht trotzdem
  await withGithub({ main: '3' }, async (asked) => {
    const unknown = await run();
    assert.deepEqual([unknown.status, unknown.sha, unknown.branch], ['done', '3'.repeat(40), null]);
    assert.equal(asked.at(-1), 'lueli11/webseite/commits/HEAD');
  }, '');
  assert.deepEqual((await listDeployments(u.id, id)).map((d) => d.branch), [null, 'main', 'gibt/es-nicht', 'release/1.0']);
});

test('Branch-Name: geprüft beim Anlegen und Ändern, nur für den Besitzer', db, async () => {
  const [u, other] = [await newUser('bname'), await newUser('bname2')];
  await assert.rejects(createProject(u, 'app', 'https://github.com/lueli11/webseite', 1, 'a..b'), /kein gültiger Name/);
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite', 1, '  ');
  assert.equal((await getProject(u.id, id))!.branch, null);
  await assert.rejects(setBranch(u.id, id, '--upload-pack=x'), /kein gültiger Name/);
  await assert.rejects(setBranch(other.id, id, 'main'), /nicht gefunden/);
  await assert.rejects(setBranch(u.id, NaN, 'main'), /nicht gefunden/);
  assert.equal((await getProject(u.id, id))!.branch, null);
  await setBranch(u.id, id, 'dev');
  assert.equal((await listProjects(u.id))[0].branch, 'dev');
});

test('Branch während eines Builds gewechselt: der alte Stand geht nicht live, der gemerkte Push ist immer vom richtigen Branch', db, async () => {
  const u = await newUser('wechsel');
  const repo = `lueli11/${u.name}`;
  const id = await createProject(u, 'wechsel', `https://github.com/${repo}`);
  const pending = async () => (await sql<{ pending_sha: string | null }[]>`SELECT pending_sha FROM projects WHERE id = ${id}`)[0].pending_sha?.[0] ?? null;
  /** Push auf main startet einen Build, during läuft währenddessen; danach alle Deploys seither, der neuste zuerst. */
  const build = async (c: string, during: () => Promise<void>) => {
    const [d] = await startDeploysForPush(u.id, push(repo, (await getProject(u.id, id))!.branch ?? 'main', c));
    buildLog = async (res) => {
      buildLog = (next) => void next.end('gebaut\n');
      await during();
      res.end('gebaut\n');
    };
    try {
      await d.run();
    } finally {
      buildLog = (res) => void res.end('gebaut\n');
    }
    return (await listDeployments(u.id, id)).filter((x) => x.id >= d.id).map((x) => [x.status, x.branch, x.sha?.[0] ?? null]);
  };
  const live = () => images.get('wechsel')?.match(/:(\w)\w{39}@/)?.[1];

  // vom Standard-Branch auf seinen Namen: derselbe Branch, nichts bricht ab und kein Push geht verloren
  assert.deepEqual(await build('9', async () => {
    await startDeploysForPush(u.id, push(repo, 'main', 'a'));
    await setBranch(u.id, id, 'main');
    assert.equal(await pending(), 'a');
  }), [['done', 'main', 'a'], ['done', 'main', '9']]);
  await setBranch(u.id, id, null);

  assert.deepEqual(await build('1', async () => {}), [['done', 'main', '1']]);
  // Push auf main wartet, dann Wechsel: er fällt weg, auch weitere auf main, und Build 2 geht nicht live
  assert.deepEqual(await build('2', async () => {
    await startDeploysForPush(u.id, push(repo, 'main', '3'));
    assert.equal(await pending(), '3');
    await setBranch(u.id, id, 'release/1.0');
    assert.equal(await pending(), null);
    await startDeploysForPush(u.id, push(repo, 'main', '4'));
    assert.equal(await pending(), null);
  }), [['failed', 'main', '2']]);
  assert.equal(live(), '1');
  const [last] = await listDeployments(u.id, id);
  assert.match((await getDeployment(u.id, last.id))!.log, /✖ Das Projekt wurde inzwischen auf einen anderen Branch umgestellt/);

  // nach dem Wechsel kommt ein Push auf den neuen: der startet nach dem Build
  assert.deepEqual(await build('5', async () => {
    await setBranch(u.id, id, 'dev');
    await startDeploysForPush(u.id, push(repo, 'dev', '6'));
    await setBranch(u.id, id, 'dev'); // nochmals gespeichert, nichts geht verloren
    assert.equal(await pending(), '6');
  }), [['done', 'dev', '6'], ['failed', 'release/1.0', '5']]);
  assert.equal(live(), '6');

  // hin und zurück: der Build ist wieder vom richtigen Branch
  assert.deepEqual(await build('7', async () => {
    await setBranch(u.id, id, null);
    await setBranch(u.id, id, 'dev');
  }), [['done', 'dev', '7']]);

  // ein älteres Shipli merkte sich nur den Commit, und immer den vom Standard-Branch
  await sql`UPDATE projects SET pending_sha = ${'8'.repeat(40)} WHERE id = ${id}`;
  assert.equal(await startPending(id), undefined);
  assert.equal(await pending(), null);
});

test('Webhook und Wechsel des Branches gleichzeitig: nie ein Commit vom falschen Branch', db, async () => {
  const u = await newUser('rennen');
  const repo = `lueli11/${u.name}`;
  const id = await createProject(u, 'rennen', `https://github.com/${repo}`);
  const queued = () => new Promise((r) => setTimeout(r, 100));
  for (const building of [true, false]) {
    for (const pushFirst of [true, false]) {
      await setBranch(u.id, id, null);
      if (building) await sql`INSERT INTO deployments (project_id) VALUES (${id})`;
      const steps = [() => startDeploysForPush(u.id, push(repo, 'main', 'a')), () => setBranch(u.id, id, 'dev')];
      if (!pushFirst) steps.reverse();
      // beide warten auf die gesperrte Zeile und kommen in dieser Reihenfolge dran. Kommt der Push zuerst und läuft ein Build,
      // liegt der Wechsel genau zwischen „es läuft schon einer“ und dem Merken des Commits
      const waiting: Promise<unknown>[] = [];
      await sql.begin(async (tx) => {
        await tx`SELECT 1 FROM projects WHERE id = ${id} FOR UPDATE`;
        for (const step of steps) {
          waiting.push(step());
          await queued();
        }
      });
      await Promise.all(waiting);
      const what = JSON.stringify({ building, pushFirst });
      const [p] = await sql<{ branch: string; pending_sha: string | null }[]>`SELECT branch, pending_sha FROM projects WHERE id = ${id}`;
      assert.deepEqual([p.branch, p.pending_sha], ['dev', null], what);
      assert.equal((await sql`DELETE FROM deployments WHERE project_id = ${id} RETURNING id`).length, building || pushFirst ? 1 : 0, what);
    }
  }
});

test('Vor dem Wechsel gelesen, danach gestartet: der Push startet nichts', db, async () => {
  const u = await newUser('spaet');
  const id = await createProject(u, 'spaet', 'https://github.com/lueli11/webseite', 1, 'dev');
  await assert.rejects(startDeploy(u, id, sha, undefined, { branch: 'main', setting: null }), /anderen Branch/);
  assert.equal((await listDeployments(u.id, id)).length, 0);
});

test('Zurückrollen auf den Deploy eines anderen Branches: geht, das Projekt behält seinen', db, async () => {
  const u = await newUser('quer');
  const repo = `lueli11/${u.name}`;
  const id = await createProject(u, 'quer', `https://github.com/${repo}`);
  const deployPush = async (branch: string, c: string) => {
    builtDigest = `sha256:${c.repeat(64)}`;
    const [d] = await startDeploysForPush(u.id, push(repo, branch, c));
    await d.run();
    tags.set(c.repeat(40), builtDigest);
    return d.id;
  };
  const main = await deployPush('main', 'b');
  await setBranch(u.id, id, 'dev');
  await deployPush('dev', 'c');
  assert.deepEqual(await rollbackTargets(u, id), [main]);
  const back = await startRollback(u, id, main);
  await setBranch(u.id, id, 'release/1.0'); // hält das Zurückrollen nicht auf
  await back.run();
  const d = (await getDeployment(u.id, back.id))!;
  assert.deepEqual([d.status, d.branch, d.sha], ['done', 'main', 'b'.repeat(40)], d.log);
  assert.match(d.log, /, Branch main\n/);
  assert.equal((await getProject(u.id, id))!.branch, 'release/1.0');
  assert.deepEqual(await startDeploysForPush(u.id, push(repo, 'main', 'd')), []);
  assert.equal((await startDeploysForPush(u.id, push(repo, 'release/1.0', 'd'))).length, 1);
  // nie ausgeführt: offen hielte er die Deploys der anderen Tests auf
  await sql`UPDATE deployments SET status = 'failed' WHERE project_id = ${id} AND status = 'building'`;
});

test('Neustart ohne Build: gleiches Image, neue Variablen, auch wenn sich Branch und Build-Art geändert haben', db, async () => {
  const u = await newUser('restart');
  const repo = `lueli11/${u.name}`;
  const id = await createProject(u, 'restart', `https://github.com/${repo}`, 1, 'main');
  await assert.rejects(startRestart(u, id), /läuft noch nicht, zuerst deployen/);
  await setEnv(u.id, id, 'MODE', 'alt');
  await deployed(u, id, '1');
  const [image, before] = [images.get('restart'), jobs];
  const restart = () => templates.get('restart')!.metadata.annotations['shipli/restart'];
  assert.equal(restart(), undefined);

  await setEnv(u.id, id, 'MODE', 'neu');
  await setBranch(u.id, id, 'dev');
  await setBuild(u.id, id, { type: 'dockerfile', file: 'Dockerfile', context: '.' });
  // voller Speicher und ein gescheiterter Deploy dazwischen halten ihn nicht auf, und dessen Commit startet nicht
  await sql`UPDATE deployments SET image_bytes = ${2 ** 50} WHERE project_id = ${id}`;
  await sql`INSERT INTO deployments (project_id, status, sha) VALUES (${id}, 'failed', ${'2'.repeat(40)})`;
  const r = await startRestart(u, id);
  await assert.rejects(startRestart(u, id), /läuft schon ein Build/);
  await setBranch(u.id, id, 'release/1.0');
  await r.run();
  const d = (await getDeployment(u.id, r.id))!;
  assert.deepEqual([d.status, d.sha, d.branch], ['done', '1'.repeat(40), 'main'], d.log);
  assert.match(d.log, /▸ Neustart ohne Build, App starten[\s\S]*Läuft nach/);
  assert.doesNotMatch(d.log, /Zurück/);
  assert.deepEqual([jobs, images.get('restart'), secrets.get(envSecretIn(deployments.get(`shipli-u-${u.name}/restart`)!.spec)!)], [before, image, { MODE: 'neu' }]);
  assert.equal(restart(), String(r.id));
  assert.equal((await getProject(u.id, id))!.branch, 'release/1.0');

  // ohne geänderte Variablen ist nur diese Angabe anders, sonst liefen die Pods einfach weiter; ein Neustart startet ein gestopptes Projekt
  await setStopped(u, id, true);
  assert.equal(pods.get('restart'), 0);
  const again = await startRestart(u, id);
  await again.run();
  assert.deepEqual([restart(), pods.get('restart'), (await getProject(u.id, id))!.stopped], [String(again.id), 1, false]);
  await sql`UPDATE users SET suspended_at = now() WHERE id = ${u.id}`;
  await assert.rejects(startRestart(u, id), /gesperrt/);
});

test('Neustart ohne Build: ein gemerkter Push geht nicht verloren', db, async () => {
  const u = await newUser('gemerkt');
  const id = await createProject(u, 'gemerkt', `https://github.com/lueli11/${u.name}`);
  await deployed(u, id, '1');
  const before = jobs;
  // liegt hier, wenn die Replika mitten im Build davor starb
  await sql`UPDATE projects SET pending_sha = ${'2'.repeat(40)}, pending_branch = 'main' WHERE id = ${id}`;
  await (await startRestart(u, id)).run();
  assert.deepEqual((await listDeployments(u.id, id)).map((d) => [d.sha![0], d.status]), [['2', 'done'], ['1', 'done'], ['1', 'done']]);
  assert.equal(jobs, before + 1);
});

test('Neustart ohne Build: nur solange das Image da ist, und nie auf eine ältere Version', db, async () => {
  const u = await newUser('image');
  const id = await createProject(u, 'image', 'https://github.com/lueli11/webseite');
  await deployed(u, id, '1');
  // während der Prüfung des Images endet ein Build
  onHead = async () => {
    onHead = undefined;
    await sql`INSERT INTO deployments (project_id, status, sha, digest) VALUES (${id}, 'done', ${'2'.repeat(40)}, ${`sha256:${'2'.repeat(64)}`})`;
  };
  await assert.rejects(startRestart(u, id), /neuere Version/);
  assert.equal((await listDeployments(u.id, id)).length, 2, 'kein Eintrag, der das Projekt sperrt');
  tags.delete('2'.repeat(40));
  await assert.rejects(startRestart(u, id), /gibt es nicht mehr.*Jetzt deployen/, 'aufgeräumt');
  // derselbe Commit nochmals gebaut, aber nicht gestartet: der Tag zeigt auf das neue Image
  tags.set('2'.repeat(40), `sha256:${'e'.repeat(64)}`);
  await assert.rejects(startRestart(u, id), /gibt es nicht mehr/);
  tags.set('2'.repeat(40), `sha256:${'2'.repeat(64)}`);
  await sql`UPDATE deployments SET digest = NULL WHERE project_id = ${id}`; // aus der Zeit vor den Digests
  await assert.rejects(startRestart(u, id), /gibt es nicht mehr/);
});

test('Zurückrollen nur auf eigene, geglückte Deploys, deren Image es noch gibt', db, async () => {
  const [u, other] = [await newUser('ziel'), await newUser('fremd')];
  const id = await createProject(u, 'ziel', 'https://github.com/lueli11/webseite');
  const foreign = await createProject(other, 'ziel', 'https://github.com/lueli11/webseite');
  const [weg, neu, da] = [await deployed(u, id, '4'), await deployed(u, id, '5'), await deployed(u, id, '6')];
  await deployed(u, id, '7');
  tags.delete('4'.repeat(40)); // aufgeräumt
  tags.set('5'.repeat(40), `sha256:${'e'.repeat(64)}`); // derselbe Commit nochmals gebaut, das alte Image hängt an keinem Tag mehr
  assert.deepEqual(await rollbackTargets(u, id), [da]);
  for (const gone of [weg, neu]) await assert.rejects(startRollback(u, id, gone), /gibt es nicht mehr/);

  assert.deepEqual(await rollbackTargets(other, id), []);
  await assert.rejects(startRollback(other, id, da), /nicht gefunden/);
  await assert.rejects(startRollback(other, foreign, da), /nicht gefunden/);
  await assert.rejects(startRollback(u, id, NaN), /nicht gefunden/);
  const [{ id: failed }] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, status, sha, digest) VALUES (${id}, 'failed', ${'6'.repeat(40)}, ${`sha256:${'6'.repeat(64)}`}) RETURNING id`;
  await assert.rejects(startRollback(u, id, failed), /nicht gefunden/);
  // der letzte Deploy ist gescheitert: dann geht es auch auf den davor zurück, der vielleicht noch läuft
  const targets = await rollbackTargets(u, id);
  assert.equal(targets.length, 2);
  // die Seite hält den Knöpfen schon Platz frei, bevor zot antwortet: keiner darf fehlen
  const maybe = maybeTargets(await listDeployments(u.id, id));
  assert.ok(targets.every((d) => maybe.includes(d)), `${targets} in ${maybe}`);

  await sql`UPDATE users SET suspended_at = now() WHERE id = ${u.id}`;
  await assert.rejects(startRollback(u, id, da), /gesperrt/);
});

test('Platz für den Knopf hat pro Commit nur der neueste geglückte Deploy, nicht der letzte', () => {
  const list = [['c', 'done'], ['b', 'failed'], ['c', 'done'], ['b', 'done'], ['a', 'done'], ['b', 'done'], [null, 'building']] as const;
  const rows = list.map(([sha, status], i) => ({ id: 100 - i, sha, status }));
  assert.deepEqual(maybeTargets(rows), [97, 96]);
  assert.deepEqual(maybeTargets(rows.slice(1)), [98, 97, 96], 'der letzte ist gescheitert: auch zurück auf den davor');
  assert.deepEqual(maybeTargets([]), []);
});

// nach einem gescheiterten Deploy läuft der Pod der alten Version oft noch, und Zurückrollen trifft genau auf ihn
test('Zurückrollen: ein früherer Neustart des laufenden Pods gilt nicht als Absturz', db, async () => {
  const u = await newUser('neustart');
  const id = await createProject(u, 'neustart', 'https://github.com/lueli11/webseite');
  const old = await deployed(u, id, '8');
  await deployed(u, id, '9');
  const pod = (ready: boolean) => ({
    metadata: { name: 'alt', annotations: { 'shipli/env-hash': envHash({}) } },
    spec: { containers: [{ name: 'app', image: images.get('neustart')!.replace(/:9+@.*/, `:${'8'.repeat(40)}@sha256:${'8'.repeat(64)}`) }] },
    status: { containerStatuses: [{ name: 'app', ready, state: { running: {} }, lastState: { terminated: { exitCode: 137, reason: 'OOMKilled' } } }] },
  });
  try {
    for (const [ready, status] of [[false, 'failed'], [true, 'done']] as const) {
      [appPods, unobserved] = [[pod(ready)], 2];
      const d = await startRollback(u, id, old);
      await d.run();
      assert.equal((await getDeployment(u.id, d.id))!.status, status);
    }
    // Neustart, weil die App abstürzt: ihr alter Pod hat dasselbe Image und dieselben Variablen, zählt aber nicht
    [appPods, unobserved] = [[pod(false)], 2];
    const d = await startRestart(u, id);
    await d.run();
    assert.equal((await getDeployment(u.id, d.id))!.status, 'done');
  } finally {
    [appPods, unobserved] = [[], 0];
  }
});

/** Die neue Version mit diesem Zeichen stürzt ab, jede andere läuft. */
function crashes(c: string) {
  starts = (d) => !d.spec!.template.spec!.containers[0].image!.includes(`:${c.repeat(40)}`);
  onApplied = async () => {
    appPods = [...deployments.values()].filter((d) => !starts(d)).map((d) => ({
      metadata: { name: 'neu-1', annotations: d.spec!.template.metadata!.annotations }, spec: d.spec!.template.spec,
      status: { containerStatuses: [{ name: 'app', ready: false, restartCount: 1, state: { waiting: {} }, lastState: { terminated: { exitCode: 3 } } }] },
    }));
  };
}
function allStart() {
  [starts, onApplied, appPods] = [() => true, undefined, []];
}

test('Neue Version stürzt ab: die bisherige steht wieder da, mit ihrem Image, ihren Variablen und so vielen Kopien', db, async () => {
  const u = await newUser('schlecht');
  const id = await createProject(u, 'schlecht', 'https://github.com/lueli11/webseite');
  const key = `shipli-u-${u.name}/schlecht`;
  await setEnv(u.id, id, 'MODE', 'gut');
  await deployed(u, id, '1');
  const good = structuredClone(deployments.get(key)!);
  assert.equal(good.metadata!.labels!['shipli/rollout'], undefined, 'nach einem geglückten Deploy ist nichts offen');
  const goodSecret = envSecretIn(good.spec)!;
  try {
    crashes('2');
    await setEnv(u.id, id, 'MODE', 'kaputt');
    deletedSecrets.length = 0;
    const d = await startDeploy(u, id, '2'.repeat(40));
    await d.run();
    const failed = (await getDeployment(u.id, d.id))!;
    assert.equal(failed.status, 'failed');
    assert.match(failed.log, /▸ Log der neuen Version\n.*davor[\s\S]*▸ Zurück auf die bisherige Version\n▸ Die bisherige Version läuft\n\n✖ Die App stürzt beim Start ab \(Exit-Code 3\)/);
    const now = deployments.get(key)!;
    assert.deepEqual([now.spec!.template, now.spec!.replicas], [good.spec!.template, 1]);
    assert.deepEqual([now.metadata!.labels!['shipli/rollout'], now.metadata!.annotations], [undefined, undefined]);
    assert.deepEqual(secrets.get(goodSecret), { MODE: 'gut' });
    assert.ok(deletedSecrets.length === 1 && !deletedSecrets.includes(goodSecret), 'nur das der kaputten Version');

    // ein älteres Shipli liess das kaputte Image stehen: zurück geht es trotzdem auf das letzte gute
    now.spec!.template.spec!.containers[0].image = good.spec!.template.spec!.containers[0].image!.replace(/:1+@.*/, `:${'5'.repeat(40)}`);
    await (await startDeploy(u, id, '2'.repeat(40))).run();
    assert.deepEqual(deployments.get(key)!.spec!.template, good.spec!.template);

    // ein Deploy von Hand startet eine gestoppte App: scheitert er, läuft die alte Version, und die Anzeige sagt das auch
    await setStopped(u, id, true);
    await (await startDeploy(u, id, '2'.repeat(40))).run();
    assert.deepEqual([deployments.get(key)!.spec!.replicas, (await getProject(u.id, id))!.stopped], [1, false]);
  } finally {
    allStart();
  }
});

// Die alte Vorlage kennt nur die Datenbank von damals, der Befehl bekam die vom Start des Deploys
test('Datenbank während eines Deploys geändert: der Befehl und die zurückgestellte Version haben die Variable von jetzt', db, async () => {
  const u = await newUser('dbzurueck');
  const id = await createProject(u, 'dbzurueck', 'https://github.com/lueli11/webseite');
  const key = `shipli-u-${u.name}/dbzurueck`;
  const names = (d: V1Deployment | V1Job) => d.spec!.template.spec!.containers[0].env!.map((e) => e.name);
  await createDatabase(u, id, 512, 'DATABASE_URL');
  await deployed(u, id, '1');
  assert.deepEqual(names(deployments.get(key)!), ['PORT', 'DATABASE_URL']);
  try {
    await setChecks(u.id, id, null, 'npm run migrate');
    buildLog = async (res) => { await setDatabaseEnv(u, id, 'IM_BUILD'); res.end('gebaut\n'); };
    crashes('2');
    const bad = onApplied!;
    onApplied = async () => { onApplied = bad; await bad(); await setDatabaseEnv(u, id, 'IM_ROLLOUT'); };
    const d = await startDeploy(u, id, '2'.repeat(40));
    await d.run();
    assert.match((await getDeployment(u.id, d.id))!.log, /Zurück auf die bisherige Version/);
    assert.deepEqual(names(command!), ['PORT', 'IM_BUILD']);
    assert.match(deployments.get(key)!.spec!.template.spec!.containers[0].image!, /:1+@/);
    assert.deepEqual(names(deployments.get(key)!), ['PORT', 'IM_ROLLOUT']);

    // dasselbe, wenn eine andere Replika zurückstellt
    allStart();
    buildLog = (res) => void res.end('gebaut\n');
    let undone: string[] | undefined;
    const dead = await startDeploy(u, id, '2'.repeat(40));
    onApplied = async () => {
      onApplied = undefined;
      await setDatabaseEnv(u, id, 'ANDERE_REPLIKA');
      await sql`UPDATE deployments SET status = 'failed' WHERE id = ${dead.id}`;
      await undoFailedRollouts();
      undone = names(deployments.get(key)!); // danach gleicht der tote Deploy hier selbst noch ab
    };
    await dead.run();
    assert.deepEqual(undone, ['PORT', 'ANDERE_REPLIKA']);
  } finally {
    allStart();
    buildLog = (res) => void res.end('gebaut\n');
    command = undefined;
  }
});

test('Replika stirbt mitten im Rollout: eine andere stellt zurück, aber nie unter einem laufenden Deploy', db, async () => {
  const u = await newUser('tot');
  const id = await createProject(u, 'tot', 'https://github.com/lueli11/webseite');
  const key = `shipli-u-${u.name}/tot`;
  await deployed(u, id, '1');
  const good = structuredClone(deployments.get(key)!.spec!.template);
  const d = await startDeploy(u, id, '2'.repeat(40));
  let open: V1Deployment | undefined;
  onApplied = async () => {
    onApplied = undefined;
    await undoFailedRollouts();
    open = structuredClone(deployments.get(key));
    // gilt als abgebrochen, und die andere Replika räumt auf, während diese hier doch noch weitermacht
    await sql`UPDATE deployments SET status = 'failed' WHERE id = ${d.id}`;
    await undoFailedRollouts();
  };
  await d.run();
  assert.equal(open!.metadata!.labels!['shipli/rollout'], String(d.id));
  assert.match(open!.spec!.template.spec!.containers[0].image!, /:2+@/, 'während des Deploys bleibt alles');
  assert.deepEqual(deployments.get(key)!.spec!.template, good);
  const after = (await getDeployment(u.id, d.id))!;
  assert.equal(after.status, 'failed');
  assert.match(after.log, /inzwischen abgebrochen/);
});

test('Befehl vor dem Umschalten: einmal nach dem Build, davor ändert sich an der App nichts, scheitert er, bleibt alles', db, async () => {
  const u = await newUser('befehl');
  const id = await createProject(u, 'befehl', 'https://github.com/lueli11/webseite');
  await setEnv(u.id, id, 'MODE', 'x');
  const first = await deployed(u, id, '1');
  await setChecks(u.id, id, ' /health ', ' npm run migrate ');
  const reset = () => { [onCommand, command, steps.length, commandEnd] = [undefined, undefined, 0, { type: 'Complete', exitCode: 0 }]; };
  try {
    reset();
    let ahead: number[] | undefined; // welche Builds der nächste Deploy abwarten müsste, während der Befehl läuft
    onCommand = async () => { ahead = await deploysAhead(2 ** 31 - 1); };
    const ok = (await getDeployment(u.id, await deployed(u, id, '2')))!;
    assert.ok(ahead && !ahead.includes(ok.id), 'der Befehl hält niemand anderen auf');
    assert.match(ok.log, /gebaut[\s\S]*▸ Befehl vor dem Umschalten: npm run migrate\nmigriert\n[\s\S]*App starten/);
    assert.deepEqual(steps, ['Befehl', 'Deployment 2']);
    const { command: cmd, image } = command!.spec!.template.spec!.containers[0];
    assert.deepEqual([cmd![0], cmd!.at(-1)], ['/bin/sh', 'npm run migrate']);
    assert.match(image!, /:2+@sha256:2+$/);
    assert.ok(!JSON.stringify(command).includes('shipli/project'), 'sonst schickte der Service der App Besucher hierhin');

    for (const [end, reason] of [
      [{ type: 'Failed', exitCode: 1 }, /gescheitert \(Exit-Code 1\)/], [{ type: 'Failed', reason: 'DeadlineExceeded', exitCode: 137 }, /nach 10 Minuten nicht fertig/],
    ] as const) {
      reset();
      commandEnd = end;
      const d = await startDeploy(u, id, '3'.repeat(40));
      await d.run();
      const failed = (await getDeployment(u.id, d.id))!;
      assert.equal(failed.status, 'failed');
      assert.match(failed.log, reason);
      assert.match(failed.log, /migriert/);
      assert.deepEqual(steps, ['Befehl']);
    }

    // während des Builds gesperrt
    reset();
    buildLog = async (res) => { await sql`UPDATE users SET suspended_at = now() WHERE id = ${u.id}`; res.end('gebaut\n'); };
    await (await startDeploy(u, id, '3'.repeat(40))).run();
    buildLog = (res) => void res.end('gebaut\n');
    await sql`UPDATE users SET suspended_at = NULL WHERE id = ${u.id}`;
    assert.deepEqual([command, steps], [undefined, []]);

    // weder beim Zurückrollen noch beim Neustart
    reset();
    await (await startRollback(u, id, first)).run();
    await (await startRestart(u, id)).run();
    assert.deepEqual([command, steps], [undefined, ['Deployment 1', 'Deployment 1']]);

    // kein Platz: der Befehl startet nicht, und die App bleibt
    reset();
    await sql`UPDATE users SET memory_limit = 128 WHERE id = ${u.id}`;
    namespaces.add('shipli-default');
    quotaUsed = { 'limits.memory': '128Mi' };
    const full = await startDeploy(u, id, '4'.repeat(40));
    await full.run();
    assert.match((await getDeployment(u.id, full.id))!.log, /in deiner Grenze kein Platz/);
    assert.deepEqual(steps, []);
  } finally {
    reset();
    quotaUsed = undefined;
    namespaces.delete('shipli-default');
  }
});

// ausprobiert in k3d am 02.01.2027: bei voller Quota meldete Kubernetes den Fehler noch, als der alte Pod schon weg war, und jede gute Version ging zurück
test('Volle Quota: ein Quota-Fehler gleich nach dem Ende des alten Pods stellt eine gute Version nicht zurück', db, async () => {
  const u = await newUser('randvoll');
  const id = await createProject(u, 'randvoll', 'https://github.com/lueli11/webseite');
  await deployed(u, id, '1');
  try {
    await sql`UPDATE users SET memory_limit = 128 WHERE id = ${u.id}`;
    namespaces.add('shipli-default');
    [quotaUsed, quotaFails] = [{ 'limits.memory': '128Mi' }, 1];
    const d = await startDeploy(u, id, '2'.repeat(40));
    await d.run();
    const { status, log } = (await getDeployment(u.id, d.id))!;
    assert.match(log, /die alte Version stoppt zuerst/);
    assert.equal(status, 'done', log);
    assert.equal(quotaFails < 1, true, 'der Fehler kam vor');
  } finally {
    [quotaUsed, quotaFails] = [undefined, 0];
    namespaces.delete('shipli-default');
  }
});

test('Healthcheck und Befehl: geprüft, leer heisst ohne', db, async () => {
  const u = await newUser('pruefen');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const now = async () => { const p = (await getProject(u.id, id))!; return [p.health_path, p.pre_deploy_command]; };
  await setChecks(u.id, id, '/api/health?full=1', 'npm run migrate && echo $HOME');
  for (const bad of ['health', 'http://x/', '/a b', '/a#b', '/a\nb', '/ü', `/${'a'.repeat(200)}`]) await assert.rejects(setChecks(u.id, id, bad, null), /Healthcheck/, bad);
  for (const bad of ['a\nb', 'a\0b', 'a\ud800', 'x'.repeat(501)]) await assert.rejects(setChecks(u.id, id, null, bad), /eine Zeile/, bad);
  assert.deepEqual(await now(), ['/api/health?full=1', 'npm run migrate && echo $HOME']);
  await setChecks(u.id, id, ' ', '');
  assert.deepEqual(await now(), [null, null]);
});

test('Gescheiterter Deploy: genau eine Mail an den Besitzer, höchstens fünf in 15 Minuten', db, async () => {
  const u = await newUser('mail');
  const id = await createProject(u, 'mail', 'https://github.com/lueli11/webseite');
  assert.deepEqual(await mailed(() => deployed(u, id, 'a')), [], 'geglückt: keine Mail');
  const fail = async () => {
    const d = await startDeploy(u, id, sha);
    await d.run();
    return d.id;
  };
  buildStatus = { failed: 1 };
  try {
    let dep = 0;
    const [first, ...more] = await mailed(async () => { dep = await fail(); });
    assert.equal(more.length, 0);
    assert.match(first, new RegExp(`^To: ${u.email}\r$`, 'm'));
    assert.match(first, /^Subject: Shipli: deployment of mail failed\r$/m);
    assert.ok(first.includes(`/projects/${id}?tab=deployments&deployment=${dep}`), first);
    await setUserLang(u.id, 'de');

    // Replika kurz weg: failStaleDeploys gibt den Deploy auf, während er noch läuft; auch dann nur eine
    const lost = await mailed(async () => {
      const d = await startDeploy(u, id, sha);
      buildLog = async (res) => {
        await sql`UPDATE deployments SET alive_at = now() - interval '3 minutes' WHERE id = ${d.id}`;
        await failStaleDeploys();
        res.end('gebaut\n');
      };
      await d.run();
    });
    buildLog = (res) => void res.end('gebaut\n');
    assert.equal(lost.length, 1);
    const [, token] = /Keine solchen Mails mehr: \S+\/mails\/(\w{32})/.exec(lost[0])!;
    assert.match(lost[0], /^Subject: Shipli: Deploy von mail fehlgeschlagen\r$/m);

    assert.equal((await mailed(async () => { for (let i = 0; i < 5; i++) await fail(); })).length, 3);
    await sql`DELETE FROM login_failures WHERE key = ${`mail:${u.email}`}`;
    await assert.rejects(unsubscribe('erfunden'), /ungültig/);
    await unsubscribe(token);
    assert.deepEqual(await mailed(fail), [], 'abbestellt');
    await setMails(u.id, true);
    // ein kaputter Mailserver hält keinen Deploy auf
    smtpDown = true;
    assert.deepEqual(await mailed(fail), []);
    smtpDown = false;
    await sql`UPDATE users SET suspended_at = now() WHERE id = ${u.id}`;
    const [{ id: open }] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, alive_at) VALUES (${id}, now() - interval '3 minutes') RETURNING id`;
    assert.deepEqual(await mailed(failStaleDeploys), [], 'gesperrt: keine Mail');
    assert.equal((await sql`SELECT 1 FROM deployments WHERE id = ${open} AND status = 'failed'`).length, 1);
  } finally {
    [buildStatus, smtpDown] = [{ succeeded: 1 }, false];
    buildLog = (res) => void res.end('gebaut\n');
  }
});

type Status = { sha: string; state: string; context: string; description: string; target_url: string };

/** Mit einer GitHub App für u, GitHub als Attrappe; answer gibt die Antwort auf jeden Commit-Status. */
async function withApp(u: User, run: (github: { statuses: Status[]; answer: () => Response | Promise<Response>; until: (n: number) => Promise<Status[]> }) => Promise<void>) {
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  await sql`INSERT INTO github_apps (user_id, app_id, slug, html_url, pem, webhook_secret, installation_id)
    VALUES (${u.id}, ${3_000_000_000 + randomBytes(3).readUIntBE(0, 3)}, 'x', 'https://github.com/apps/x', ${seal(pem, githubAt(u.id, 'pem'))}, ${seal('geheim', githubAt(u.id, 'webhook_secret'))}, 7)`;
  const statuses: Status[] = [];
  const github = {
    statuses,
    answer: (): Response | Promise<Response> => Response.json({}, { status: 201 }),
    /** Deploys warten nicht auf GitHub, darum hier bis zum n-ten Status. */
    until: async (n: number) => {
      for (const end = Date.now() + 10_000; statuses.length < n && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
      assert.equal(statuses.length, n);
      return statuses.splice(0);
    },
  };
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const at = String(input instanceof Request ? input.url : input);
    if (!at.startsWith('https://api.github.com/')) return real(input, init);
    const path = new URL(at).pathname;
    if (path === '/app/installations/7/access_tokens') return Response.json({ token: 'kurz', permissions: { contents: 'read', statuses: 'write' } });
    const [, commit] = /^\/repos\/lueli11\/[\w-]+\/statuses\/(\w{40})$/.exec(path) ?? [];
    if (commit) {
      const res = await github.answer();
      statuses.push({ sha: commit[0], ...JSON.parse(String(init!.body)) });
      return res;
    }
    return path.includes('/commits/') ? new Response('e'.repeat(40)) : Response.json({ default_branch: 'main' });
  };
  try {
    await run(github);
  } finally {
    globalThis.fetch = real;
  }
}

// der Webhook nennt nach dem Umbenennen den neuen Namen, am Projekt stand der alte: kein Push startete mehr etwas, ohne Meldung
test('Repo auf GitHub umbenannt: der Push deployt weiter, das Projekt bekommt den neuen Namen', db, async (t) => {
  const [u, other] = [await newUser('umbenannt'), await newUser('umbenannt2')];
  const warnings = t.mock.method(console, 'warn', () => {});
  const owner = `lueli11/${u.name}`;
  const url = (name: string) => `https://github.com/${owner}-${name}`;
  // GitHub: Name → Repo, das man dort heute findet, alte Namen eingeschlossen
  const repos: Record<string, { id: number; now: string }> = {};
  let github: 'up' | 'down' | 'silent' = 'up';
  const asked: string[] = [];
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  for (const x of [u, other]) {
    await sql`INSERT INTO github_apps (user_id, app_id, slug, html_url, pem, webhook_secret, installation_id)
      VALUES (${x.id}, ${3_000_000_000 + randomBytes(3).readUIntBE(0, 3)}, 'x', 'x', ${seal(pem, githubAt(x.id, 'pem'))}, ${seal('geheim', githubAt(x.id, 'webhook_secret'))}, 7)`;
  }
  const real = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const at = String(input instanceof Request ? input.url : input);
    if (!at.startsWith('https://api.github.com/')) return real(input, init);
    const path = new URL(at).pathname;
    if (path.includes('/statuses/')) return Response.json({}, { status: 201 });
    if (github === 'down') throw new TypeError('fetch failed');
    if (github === 'silent') return new Promise<Response>(() => {});
    if (path.endsWith('/access_tokens')) return Response.json({ token: 'kurz' });
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer kurz');
    const name = path.slice(`/repos/${owner}-`.length);
    asked.push(name);
    const r = repos[name];
    return r ? Response.json({ id: r.id, full_name: `${owner}-${r.now}` }) : Response.json({}, { status: 404 });
  });
  /** Projekte, die ein Push startet, und wonach GitHub dabei gefragt wurde. */
  const starts = async (name: string, id: number, branch = 'main', ms = 60_000) => {
    asked.length = 0;
    const p = push(`${owner}-${name}`, branch, 'a');
    const ids = (await startDeploysForPush(u.id, { ...p, repository: { ...p.repository, id } }, ms)).map((d) => d.id);
    const rows = await sql<{ project_id: number }[]>`UPDATE deployments SET status = 'failed' WHERE id = ANY(${ids}) RETURNING project_id`;
    return [rows.map((r) => r.project_id).sort((a, b) => a - b), [...asked].sort()];
  };
  const repoOf = async (id: number, x = u) => (await getProject(x.id, id))!.repo;

  // noch nie ein Push seit der Nummer: GitHub kennt das Repo unter dem alten Namen. Alle Projekte daran ziehen um, auch das
  // gestoppte und das auf einem anderen Branch, das fremde mit demselben Repo nicht
  await sql`UPDATE users SET max_projects = 10 WHERE id = ${u.id}`;
  const main = await createProject(u, 'main', url('alt'));
  const [dev, stopped] = [await createProject(u, 'dev', url('alt'), 1, 'dev'), await createProject(u, 'steht', url('alt'))];
  const foreign = await createProject(other, 'fremd', url('alt'));
  await sql`UPDATE projects SET stopped = true WHERE id = ${stopped}`;
  repos.alt = repos.neu = { id: 1, now: 'neu' };
  assert.deepEqual(await starts('neu', 1), [[main], ['alt', 'alt', 'alt']]);
  assert.deepEqual(await Promise.all([main, dev, stopped].map((id) => repoOf(id))), [url('neu'), url('neu'), url('neu')]);
  assert.equal(await repoOf(foreign, other), url('alt'));
  assert.deepEqual(await starts('neu', 1, 'dev'), [[dev], []], 'danach ohne Anfrage an GitHub');

  // Push auf ein Repo ohne Projekt, der Normalfall: nach jedem Projekt wird höchstens einmal gefragt
  const second = await createProject(u, 'zweites', url('zwei'));
  repos.zwei = { id: 2, now: 'zwei' };
  assert.deepEqual(await starts('ohne', 99), [[], ['zwei']]);
  assert.deepEqual(await starts('ohne', 99), [[], []]);
  assert.deepEqual(await starts('ohne2', 98), [[], []]);

  // nochmals umbenannt, und den alten Namen hat jetzt ein fremdes Repo: die Nummer führt trotzdem zum richtigen
  repos.zwei = { id: 666, now: 'zwei' };
  repos.drei = { id: 2, now: 'drei' };
  assert.deepEqual(await starts('drei', 2), [[second], ['drei']]);
  assert.equal(await repoOf(second), url('drei'));
  // ein alter Webhook, nochmals zugestellt, nennt den Namen, der jetzt dem fremden gehört
  assert.deepEqual(await starts('zwei', 2), [[], ['zwei']]);
  assert.equal(await repoOf(second), url('drei'));
  assert.deepEqual(await starts('drei', 2), [[second], []]);

  // den alten Namen hatte schon ein fremdes Repo, bevor Shipli die Nummer kannte: das Projekt bleibt, wie es ist
  const taken = await createProject(u, 'weg', url('weg'));
  repos.weg = { id: 667, now: 'weg' };
  repos.hier = { id: 3, now: 'hier' };
  assert.deepEqual(await starts('hier', 3), [[], ['weg']]);
  assert.equal(await repoOf(taken), url('weg'));

  // GitHub weg oder stumm: nichts geschieht ausser einer Zeile im Log, ein Push unter dem eingetragenen Namen geht trotzdem
  const late = await createProject(u, 'spaeter', url('vier'));
  repos.vier = repos.fuenf = { id: 4, now: 'fuenf' };
  assert.equal(warnings.mock.callCount(), 0);
  for (const [state, text, ms] of [['down', /fetch failed/, undefined], ['silent', /GitHub antwortet nicht/, 200]] as const) {
    github = state;
    assert.deepEqual(await starts('fuenf', 4, 'main', ms), [[], []], state);
    assert.deepEqual(await starts('neu', 1, 'main', ms), [[main], []], state);
    // der Commit-Status meldet sein Scheitern selbst
    assert.deepEqual(warnings.mock.calls.map((c) => String(c.arguments[0])).filter((w) => w.startsWith('Push von')).map((w) => text.test(w)), [true, true], state);
    warnings.mock.resetCalls();
    assert.equal(await repoOf(late), url('vier'));
  }
  github = 'up';
  assert.deepEqual(await starts('fuenf', 4), [[late], ['vier']]);
  assert.equal(await repoOf(late), url('fuenf'));

  // ein gelöschtes Repo hält die anderen nicht auf und wird nur einmal gesucht; wieder angelegt, deployt es
  const gone = await createProject(u, 'geloescht', url('geloescht'));
  repos.sechs = { id: 4, now: 'sechs' };
  assert.deepEqual(await starts('sechs', 4), [[late], ['geloescht', 'sechs']]);
  assert.deepEqual(await starts('sechs', 4), [[late], []]);
  assert.deepEqual(await starts('geloescht', 5), [[gone], []]);
  repos.sieben = { id: 5, now: 'sieben' };
  assert.deepEqual(await starts('sieben', 5), [[gone], ['sieben']]);
});

test('Commit-Status: jeder Deploy beginnt und endet am Commit, pro Projekt eine Zeile, nie mit dem Grund', db, async () => {
  const u = await newUser('status');
  const repo = `lueli11/${u.name}`;
  const [one, two] = [await createProject(u, 'eins', `https://github.com/${repo}`), await createProject(u, 'zwei', `https://github.com/${repo}`)];
  await withApp(u, async ({ until }) => {
    // schon beim Push, bevor einer an der Reihe ist
    const started = await startDeploysForPush(u.id, push(repo, 'main', '1'));
    const pending = (await until(2)).sort((a, b) => a.context.localeCompare(b.context));
    assert.deepEqual(pending.map((s) => [s.sha, s.state, s.context, s.description]), [
      ['1', 'pending', 'shipli/eins', 'Deploying'], ['1', 'pending', 'shipli/zwei', 'Deploying']]);
    const [first] = await listDeployments(u.id, one);
    assert.ok(pending[0].target_url.endsWith(`/projects/${one}?tab=deployments&deployment=${first.id}`), pending[0].target_url);

    // der zweite stirbt mit seiner Replika
    await sql`UPDATE deployments SET alive_at = now() - interval '3 minutes' WHERE project_id = ${two} AND status = 'building'`;
    await failStaleDeploys();
    assert.deepEqual((await until(1)).map((s) => [s.sha, s.state, s.context, s.description]), [['1', 'failure', 'shipli/zwei', 'Deployment failed']]);

    builtDigest = `sha256:${'1'.repeat(64)}`;
    await started.find((d) => d.id === first.id)!.run();
    tags.set('1'.repeat(40), builtDigest);
    assert.deepEqual((await until(1)).map((s) => [s.state, s.context, s.description]), [['success', 'shipli/eins', 'Deployment is live']]);

    // von Hand: der Commit steht erst fest, wenn der Deploy an der Reihe ist
    await setUserLang(u.id, 'de');
    buildStatus = { failed: 1 };
    try {
      const d = await startDeploy(u, one);
      await d.run();
      assert.deepEqual((await until(2)).map((s) => [s.sha, s.state, s.description]), [['e', 'pending', 'Deploy läuft'], ['e', 'failure', 'Deploy fehlgeschlagen']]);
      assert.equal((await getDeployment(u.id, d.id))!.sha, 'e'.repeat(40));
    } finally {
      buildStatus = { succeeded: 1 };
    }

    // währenddessen gestoppt: fertig, aber nicht online
    const stopped = await startRollback(u, one, first.id);
    await setStopped(u, one, true);
    await stopped.run();
    assert.deepEqual((await until(2)).map((s) => [s.sha, s.description]), [['1', 'Deploy läuft'], ['1', 'Deploy ist fertig, die App ist gestoppt']]);
    await (await startRestart(u, one)).run();
    assert.deepEqual((await until(2)).map((s) => [s.sha, s.state]), [['1', 'pending'], ['1', 'success']]);
    // ein später Versuch des ersten Deploys überschreibt den neueren desselben Commits nicht
    await reportDeploy(first.id);
    await until(0);
  });

  // gleicher Name am selben Repo, aber ein anderer User: eine eigene Zeile, die nicht sagt, wessen sie ist
  const other = await newUser('status-zwei');
  const twin = await createProject(other, 'eins', `https://github.com/${repo}`);
  await withApp(other, async ({ until }) => {
    await deployed(other, twin, '3');
    assert.deepEqual((await until(2)).map((s) => s.context), [`shipli/eins#${twin}`, `shipli/eins#${twin}`]);
  });
});

test('Commit-Status: GitHub hält keinen Deploy auf, das Ergebnis kommt nach', db, async () => {
  const u = await newUser('stumm');
  const id = await createProject(u, 'stumm', `https://github.com/lueli11/${u.name}`);
  await withApp(u, async (github) => {
    // GitHub antwortet auf „läuft“ erst, wenn der Deploy fertig ist, auf alles danach sofort
    const ok = github.answer;
    const { promise, resolve } = Promise.withResolvers<Response>();
    github.answer = () => {
      github.answer = ok;
      return promise;
    };
    const done = await deployed(u, id, '2');
    await new Promise((r) => setTimeout(r, 200)); // Zeit für ein Ergebnis, das nicht wartet
    assert.deepEqual(github.statuses, []);
    resolve(await ok());
    assert.deepEqual((await github.until(2)).map((s) => s.state), ['pending', 'success'], 'nie in der falschen Reihenfolge');

    const tries = async (...codes: number[]) => {
      github.answer = () => Response.json({}, { status: codes.shift() ?? 201 });
      await reportDeploy(done, [1, 1]);
      return github.statuses.splice(0).length;
    };
    assert.equal(await tries(502, 503), 3);
    assert.equal(await tries(500, 500, 500, 500), 3, 'nicht ewig');
    assert.equal(await tries(404), 1, 'Repo nicht freigegeben: nochmals fragen bringt nichts');
  });
});

test('Laufzeit-Log: jeder Pod des Projekts, das Log von vor dem Neustart, nie ein fremder Pod', db, async () => {
  const last = { terminated: { exitCode: 3, reason: 'Error', finishedAt: '2026-12-28T10:00:00Z' } };
  const pod = (name: string, minute: number, status: object) => ({ metadata: { name, creationTimestamp: `2026-12-28T10:0${minute}:00Z` }, status: { containerStatuses: [{ name: 'app', restartCount: 0, ...status }] } });
  const get = async (wanted?: string) => ({ asked: appLogs.splice(0) && await runtimeLog('nino', 'blog', wanted), urls: appLogs.splice(0) });
  try {
    assert.equal((await get()).asked, undefined);
    appPods = [
      pod('blog-alt', 1, { state: { running: {} }, lastState: last, restartCount: 2 }),
      pod('blog-neu', 2, { state: { running: {} } }),
    ];
    const newest = (await get()).asked!;
    assert.deepEqual(newest, {
      pods: [{ name: 'blog-neu', state: 'läuft', restarts: 0 }, { name: 'blog-alt', state: 'läuft', restarts: 2 }],
      pod: 'blog-neu', log: 'shipli-u-nino/pods/blog-neu', before: undefined,
    });
    const old = (await get('blog-alt')).asked!;
    assert.deepEqual([old.log, old.before], ['shipli-u-nino/pods/blog-alt', { log: 'shipli-u-nino/pods/blog-alt davor', exitCode: 3, oom: false, at: new Date('2026-12-28T10:00:00Z') }]);

    // der Name steht in der URL: was nicht zum Projekt gehört, kommt nie bei der API an
    for (const evil of ['shop-1', '../../shipli-u-mia/pods/shop-1', 'blog-neu/../../../shipli-u-mia/pods/x', '']) {
      const { asked, urls } = await get(evil);
      assert.equal(asked!.pod, 'blog-neu');
      assert.deepEqual(urls, ['shipli-u-nino/pods/blog-neu']);
    }

    // zwischen zwei Abstürzen gibt es nur das alte Log, und es steht nicht doppelt da
    appPods = [pod('blog-neu', 2, { state: { waiting: { reason: 'CrashLoopBackOff' } }, lastState: last, restartCount: 5 })];
    const loop = await get();
    assert.deepEqual([loop.asked!.pods[0].state, loop.asked!.log, loop.urls], ['beendet', '', ['shipli-u-nino/pods/blog-neu davor']]);
    // eben beendet, noch nicht neu gestartet: zählt als letzter Lauf, der davor ist dann oft schon weggeräumt
    appPods = [pod('blog-neu', 2, { state: { terminated: { exitCode: 1, reason: 'OOMKilled' } }, lastState: last, restartCount: 1 })];
    const ended = await get();
    assert.deepEqual([ended.asked!.log, ended.asked!.before!.exitCode, ended.asked!.before!.oom, ended.urls], ['', 1, true, ['shipli-u-nino/pods/blog-neu']]);
    // Image wird noch geholt
    appPods = [pod('blog-neu', 2, { state: { waiting: { reason: 'ContainerCreating' } } })];
    const starting = await get();
    assert.deepEqual([starting.asked!.pods[0].state, starting.asked!.log, starting.urls], ['startet', '', []]);
  } finally {
    appPods = [];
  }
});

test('Beim Start: bestehende Namespaces bekommen die heutigen Policies, mit Herkunft', db, async () => {
  const [app, withDb] = [await newUser('pol'), await newUser('poldb')];
  await newUser('polneu'); // nie deployt, also kein Namespace
  await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${await createProject(withDb, 'poldb', 'https://github.com/lueli11/webseite')}, 512)`;
  for (const u of [app, withDb]) namespaces.add(`shipli-u-${u.name}`);
  policies.length = 0;
  await refreshPolicies();
  assert.deepEqual(policies.map((p) => `${p.metadata.namespace}/${p.metadata.name}`).sort(), [
    `shipli-u-${app.name}/shipli-default`, `shipli-u-${withDb.name}/shipli-db`, `shipli-u-${withDb.name}/shipli-default`,
  ].sort());
  assert.ok(policies.every((p) => p.spec.ingress.every((rule) => rule.from)), JSON.stringify(policies));
});

test('Beim Start: Datenbanken im Cluster-Modus stellen auf die synchrone Kopie um, einzelne nicht', db, async () => {
  const u = await newUser('sync');
  for (const [name, replicas] of [['zwei', 2], ['eine', 1]] as const) {
    await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${await createProject(u, name, 'https://github.com/lueli11/webseite', replicas)}, 512)`;
  }
  clusterPatches.length = 0;
  await refreshDatabases();
  assert.deepEqual(clusterPatches.filter((p) => JSON.stringify(p).includes(`shipli-u-${u.name}/`)), [
    [`shipli-u-${u.name}/clusters/zwei-db`, 'application/merge-patch+json', { postgresql: { synchronous: { method: 'any', number: 1, dataDurability: 'preferred' } } }],
  ]);
});

test('Kopien ändern: App und Datenbank ohne neuen Build, höchstens zwei Instanzen, nichts über die Grenzen', db, async () => {
  const u = await newUser('kopien');
  const id = await createProject(u, 'kopien', 'https://github.com/lueli11/webseite');
  const saved = async () => (await getProject(u.id, id))!.replicas;
  const patches = () => clusterPatches.splice(0);
  const two = { instances: 2, postgresql: { synchronous: { method: 'any', number: 1, dataDurability: 'preferred' } } };
  const one = { instances: 1, postgresql: { synchronous: null } };
  const change = (spec: object) => [[`shipli-u-${u.name}/clusters/kopien-db`, 'application/merge-patch+json', spec]];
  patches();

  // noch nie deployt: nur merken
  await setReplicas(u, id, 2);
  assert.deepEqual([await saved(), pods.has('kopien')], [2, false]);
  await setReplicas(u, id, 1);

  await deployed(u, id, 'c');
  await sql`UPDATE users SET volume_limit = 1024 WHERE id = ${u.id}`;
  await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${id}, 512)`;
  namespaces.add('shipli-default'); // die Quota gibt es seit dem ersten Deploy
  const before = jobs;
  try {
    for (const [n, spec] of [[3, two], [2, two], [1, one]] as const) {
      await setReplicas(u, id, n);
      // auf eine Instanz geht es vor dem Speichern und danach nochmals, falls jemand dazwischenkam
      assert.deepEqual([await saved(), pods.get('kopien'), patches()], [n, n, n === 1 ? [...change(spec), ...change(spec)] : change(spec)]);
    }
    assert.equal(jobs, before, 'kein Build');
    for (const bad of [0, 4, 1.5, NaN]) await assert.rejects(setReplicas(u, id, bad), /Kopien/);

    const refused = async (why: RegExp) => {
      await assert.rejects(setReplicas(u, id, 3), why);
      assert.deepEqual([await saved(), pods.get('kopien'), patches()], [1, 1, []]);
    };
    await sql`UPDATE project_databases SET size_mib = 1024 WHERE project_id = ${id}`;
    await refused(/zählt die Datenbank doppelt/);
    await sql`UPDATE project_databases SET size_mib = 512 WHERE project_id = ${id}`;
    // zwei Kopien mehr und eine Instanz mehr brauchen 3 × 512 MiB
    await sql`UPDATE users SET memory_limit = 1500 WHERE id = ${u.id}`;
    await refused(/Für 3 Kopien reicht dein RAM nicht/);
    await sql`UPDATE users SET memory_limit = 2048 WHERE id = ${u.id}`;
    await sql`UPDATE projects SET volume_path = '/app/data', volume_mib = 100 WHERE id = ${id}`;
    namespaces.add('kopien-data');
    await refused(/Ein dauerhafter Ordner/);
    // entfernt, aber noch nicht deployt: der Pod hält ihn noch
    await sql`UPDATE projects SET volume_path = NULL, volume_mib = NULL WHERE id = ${id}`;
    await refused(/hängt noch an der App/);
    namespaces.delete('kopien-data');
    const [d] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id) VALUES (${id}) RETURNING id`;
    await refused(/läuft noch ein Build/);
    await sql`UPDATE deployments SET status = 'failed' WHERE id = ${d.id}`;

    // gestoppt bleibt gestoppt, erst das Starten nimmt die neue Zahl
    await setStopped(u, id, true);
    await setReplicas(u, id, 3);
    assert.equal(pods.get('kopien'), 0);
    await setStopped(u, id, false);
    assert.equal(pods.get('kopien'), 3);
  } finally {
    namespaces.delete('shipli-default');
    namespaces.delete('kopien-data');
  }
});

// alles lief in einer Transaktion: bei einer stummen Kubernetes-API blieb das ganze Konto gesperrt, und ein paar Klicks belegten alle Verbindungen
test('Kopien ändern, während die Kubernetes-API stumm bleibt: nichts ist gesperrt, nochmals speichern holt es nach', db, async () => {
  const u = await newUser('stumm3');
  const id = await createProject(u, 'stumm3', 'https://github.com/lueli11/webseite');
  await deployed(u, id, 'd');
  const now = async () => [(await getProject(u.id, id))!.replicas, pods.get('stumm3')];
  let onScale: (() => Promise<unknown>) | undefined;
  let onInstances: (() => Promise<number>) | undefined;
  let onQuota: (() => Promise<void>) | undefined;
  const slow = createServer(async (req, res) => {
    if (req.method === 'PATCH' && req.url!.includes('/deployments/')) await onScale?.();
    if (req.url!.includes('/resourcequotas/')) await onQuota?.();
    const code = req.method === 'PATCH' && req.url!.includes('/clusters/') && await onInstances?.();
    if (code) return void res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify({ kind: 'Status', code }));
    await cluster(req, res);
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
  const config = process.env.KUBECONFIG!;
  process.env.KUBECONFIG = `${config}-stumm`;
  writeFileSync(process.env.KUBECONFIG, readFileSync(config, 'utf8').replace(url, `http://127.0.0.1:${(slow.address() as AddressInfo).port}`));
  namespaces.add('shipli-default');
  try {
    const waiting = Promise.withResolvers<void>();
    onScale = () => (waiting.resolve(), new Promise(() => {}));
    const change = assert.rejects(setReplicas(u, id, 3), /ist gespeichert, aber im Cluster noch nicht überall umgesetzt/);
    await Promise.race([waiting.promise, change]);
    await sql`SELECT 1 FROM users u JOIN projects p ON p.user_id = u.id WHERE p.id = ${id} FOR UPDATE NOWAIT`;
    slow.closeAllConnections();
    await change;
    assert.deepEqual(await now(), [3, 1]);

    onScale = undefined;
    await setReplicas(u, id, 3);
    assert.deepEqual(await now(), [3, 3]);

    // inzwischen gestoppt: die App geht nicht wieder an
    onScale = () => (onScale = undefined, setStopped(u, id, true));
    await setReplicas(u, id, 2);
    assert.deepEqual(await now(), [2, 0]);

    // solange die zweite Instanz der Datenbank läuft, zählt sie auch: sonst bekäme ein anderer Ordner ihren Platz
    await sql`UPDATE users SET volume_limit = 1024, max_projects = 2 WHERE id = ${u.id}`;
    await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${id}, 512)`;
    const other = await createProject(u, 'stumm3b', 'https://github.com/lueli11/webseite');
    for (const [code, why] of [[500, /500/], [404, /gerade angelegt oder gelöscht/]] as const) {
      onInstances = async () => code;
      await assert.rejects(setReplicas(u, id, 1), why);
      assert.equal((await now())[0], 2);
      await assert.rejects(setVolume(u.id, other, '/app/data', 512), /frei sind noch 0 GB/);
    }
    // läuft ein Build, kommt es gar nicht bis zur Datenbank (die antwortet noch mit 404)
    const [d] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id) VALUES (${id}) RETURNING id`;
    await assert.rejects(setReplicas(u, id, 1), /läuft noch ein Build/);
    await sql`DELETE FROM deployments WHERE id = ${d.id}`;
    onInstances = undefined;
    await setReplicas(u, id, 1);
    await setVolume(u.id, other, '/app/data', 512);

    // die Datenbank kam erst nach dem Nachschauen dazu: ihre Instanzen sind noch nicht gesenkt
    await sql`DELETE FROM project_databases WHERE project_id = ${id}`;
    await setReplicas(u, id, 2);
    await sql`UPDATE users SET volume_limit = 2048 WHERE id = ${u.id}`;
    onQuota = async () => void await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${id}, 512)`;
    await assert.rejects(setReplicas(u, id, 1), /gerade angelegt oder gelöscht/);
    assert.equal((await now())[0], 2);
  } finally {
    process.env.KUBECONFIG = config;
    namespaces.delete('shipli-default');
    slow.closeAllConnections();
    slow.close();
  }
});

test('Datenbank-Download: nur für den Besitzer, einer aufs Mal, die Datei kommt aus dem Job', { skip: db.skip || (process.platform !== 'linux' && 'nur Linux') }, async () => {
  const owner = await newUser('dump');
  const other = await newUser('dumpx');
  const id = await createProject(owner, 'dump', 'https://github.com/lueli11/webseite');
  const { signal } = new AbortController();
  const started: V1Job[] = [];
  const bin = mkdtempSync(join(dir, 'bin-'));
  writeFileSync(join(bin, 'pg_dump'), '#!/bin/sh\necho "$PGHOST"\n', { mode: 0o755 });
  dumpJob = (job) => {
    started.push(job);
    const { command, env } = job.spec!.template.spec!.containers[0];
    const child = spawn(command![0], command!.slice(1), { stdio: 'ignore', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...Object.fromEntries(env!.map((e) => [e.name, e.value ?? ''])) } });
    after(() => child.kill('SIGKILL'));
    return 201;
  };
  try {
    await assert.rejects(dumpDatabase(owner, id, signal), /keine Datenbank/);
    await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${id}, 512)`;
    await assert.rejects(dumpDatabase(other, id, signal), /Projekt nicht gefunden/);
    assert.equal(started.length, 0);
    const { file, body } = await dumpDatabase(owner, id, signal);
    assert.match(file, /^dump-\d{4}-\d\d-\d\d\.sql\.gz$/);
    assert.equal(await new Response(body).text(), 'dump-db-rw\n');
    assert.equal(started[0].metadata!.namespace, `shipli-u-${owner.name}`);
    dumpJob = () => 409;
    await assert.rejects(dumpDatabase(owner, id, signal), /läuft schon ein Download/);
    // 256 MiB passen nicht mehr: kein Job, dessen Pod nie käme
    dumpJob = () => assert.fail('kein Job ohne Platz');
    await sql`UPDATE users SET memory_limit = 128 WHERE id = ${owner.id}`;
    await assert.rejects(dumpDatabase(owner, id, signal), /256 MiB RAM/);
  } finally {
    dumpJob = undefined;
  }
});

test('Abgestürzte App: eine Mail am Tag, nach einem neuen Deploy wieder', db, async () => {
  const u = await newUser('crash');
  const id = await createProject(u, 'crash', 'https://github.com/lueli11/webseite');
  await deployed(u, id, 'b');
  const kc = new KubeConfig();
  kc.loadFromDefault();
  const pod = (state: unknown, more = {}) => ({
    metadata: { name: 'crash-1', labels: { 'shipli/user': u.name, 'shipli/project': 'crash' }, ...more },
    status: { containerStatuses: [{ name: 'app', state, lastState: { terminated: { exitCode: 137, reason: 'OOMKilled' } } }] },
  });
  const looping = pod({ waiting: { reason: 'CrashLoopBackOff' } });
  const round = () => mailed(() => watchCrashes(kc));
  const again = () => sql`UPDATE projects SET crash_mailed_at = NULL WHERE id = ${id}`;
  try {
    // einmal neu gestartet und läuft, oder wird gerade ersetzt: kein Alarm
    appPods = [pod({ running: {} }), pod({ waiting: { reason: 'CrashLoopBackOff' } }, { deletionTimestamp: new Date().toISOString() })];
    assert.deepEqual(await round(), []);

    appPods = [looping, looping]; // Cluster-Modus
    smtpDown = true;
    assert.deepEqual(await round(), []);
    smtpDown = false;
    const [first, ...more] = await round();
    assert.equal(more.length, 0);
    assert.match(first, new RegExp(`^To: ${u.email}\r$`, 'm'));
    assert.match(first, /^Subject: Shipli: crash keeps crashing\r$/m);
    assert.match(first, /more RAM than allowed/);
    assert.ok(first.includes(`/projects/${id}?tab=logs&pod=crash-1`), first);
    assert.deepEqual(await round(), []);
    await sql`UPDATE projects SET crash_mailed_at = now() - interval '25 hours' WHERE id = ${id}`;
    assert.equal((await round()).length, 1);

    appPods = [];
    await deployed(u, id, 'c');
    appPods = [looping];
    await setUserLang(u.id, 'de');
    assert.match((await round()).join(), /^Subject: .*crash.*\r\n[\s\S]*mehr RAM als erlaubt/m);

    // gestoppt, gesperrt oder der letzte Deploy schon als gescheitert gemeldet
    for (const [off, on] of [
      [sql`UPDATE projects SET stopped = true WHERE id = ${id}`, sql`UPDATE projects SET stopped = false WHERE id = ${id}`],
      [sql`UPDATE users SET suspended_at = now() WHERE id = ${u.id}`, sql`UPDATE users SET suspended_at = NULL WHERE id = ${u.id}`],
      [sql`UPDATE users SET mails = false WHERE id = ${u.id}`, sql`UPDATE users SET mails = true WHERE id = ${u.id}`],
      [sql`INSERT INTO deployments (project_id, status) VALUES (${id}, 'failed')`, sql`SELECT 1`],
    ]) {
      await again();
      await off;
      assert.deepEqual(await round(), []);
      await on;
    }
  } finally {
    [appPods, smtpDown] = [[], false];
  }
});

// das Log schreibt der Code im Repo: ohne Grenze füllte ein Build den Speicher und die Datenbank von Shipli
test('Build-Log: Anfang und Ende bleiben, ein endloses Log füllt die Datenbank nicht', db, async () => {
  const u = await newUser('log');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  buildLog = async (res) => {
    res.write('erste Zeile\n');
    const line = Buffer.from(`${'x'.repeat(1023)}\n`.repeat(1024));
    for (let mb = 0; mb < 30; mb++) if (!res.write(line)) await new Promise((r) => res.once('drain', r));
    // ein Nullzeichen lehnt Postgres ab, der Deploy bliebe ohne Log und ohne Ende stehen
    res.end('Nullzeichen \0 hier\nletzte Zeile mit der Ursache\n');
  };
  const d = await startDeploy(u, id, sha);
  await d.run();
  const done = (await getDeployment(u.id, d.id))!;
  assert.equal(done.status, 'done');
  assert.ok(done.log.length < 2 * 2 ** 20, `${done.log.length} Zeichen gespeichert`);
  assert.match(done.log, /^[\s\S]*erste Zeile\n/);
  assert.match(done.log, /\n▸ Log gekürzt, 29 MB ausgelassen\n/);
  assert.match(done.log, /letzte Zeile mit der Ursache\n[\s\S]*Läuft nach/);
});

/** Sperrt die Zeile dieses Deploys und trennt die erste Verbindung, die darauf wartet, wie beim Umschalten der Datenbank. */
const cutOff = (id: number, ending = false) => sql.begin(async (tx) => {
  // FOR KEY SHARE hält nur das Beenden auf, nicht die Stücke des Logs
  const [{ pid }] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM deployments WHERE id = ${id} ${ending ? sql`FOR KEY SHARE` : sql`FOR UPDATE`}`;
  for (const until = Date.now() + 10_000; Date.now() < until; await new Promise((r) => setTimeout(r, 20))) {
    if ((await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`).length) return true;
  }
  return false;
});

// ein gescheitertes Anhängen beendete das Log und liess den Deploy auf „building“ stehen, obwohl die App lief
test('Datenbank während des Builds und am Ende kurz weg: das Log bleibt ganz und der Deploy wird fertig', { ...db, timeout: 60_000 }, async () => {
  const u = await newUser('ausfall');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const d = await startDeploy(u, id, sha);
  const cut: Promise<boolean>[] = [];
  buildLog = async (res) => {
    res.write('eins\n');
    cut.push(cutOff(d.id));
    await cut[0];
    res.end('zwei\n');
    cut.push(cutOff(d.id, true));
  };
  try {
    await d.run();
  } finally {
    buildLog = (res) => void res.end('gebaut\n');
  }
  assert.deepEqual(await Promise.all(cut), [true, true]);
  const done = (await getDeployment(u.id, d.id))!;
  assert.equal(done.status, 'done', done.log);
  assert.match(done.log, /^▸ Commit [^]*geholt\n[^]*Image bauen\neins\nzwei\n[^]*Läuft nach/);
  assert.equal(done.log.match(/^(eins|zwei|.*Läuft nach.*)$/gm)!.length, 3, done.log);
  assert.equal((await sql`SELECT 1 FROM deployment_log_chunks WHERE deployment_id = ${d.id}`).length, 0);
});

test('Umlaute im Build-Log bleiben ganz, auch wenn ein Paket mitten im Zeichen endet', db, async () => {
  const u = await newUser('umlaut');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  buildLog = async (res) => {
    for (const byte of Buffer.from('Größe ✓\n')) {
      res.write(Buffer.from([byte]));
      await new Promise((r) => setTimeout(r, 5));
    }
    res.end();
  };
  const d = await startDeploy(u, id, sha);
  try {
    await d.run();
  } finally {
    buildLog = (res) => void res.end('gebaut\n');
  }
  assert.match((await getDeployment(u.id, d.id))!.log, /\nGröße ✓\n/);
});

test('Als abgebrochen markiert, obwohl der Deploy noch läuft: nichts vom Log fehlt, die Reihenfolge stimmt', db, async () => {
  const u = await newUser('lebt');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const chunks = async (d: number) => (await sql`SELECT 1 FROM deployment_log_chunks WHERE deployment_id = ${d}`).length;
  // so macht es eine Replika von vor deployment_log_chunks; die Stücke bleiben liegen
  const old = (d: number) => sql`UPDATE deployments SET status = 'failed', finished_at = now(), log = log || ${'\nAbgebrochen: alt\n'} WHERE id = ${d}`;
  for (const [mark, left] of [[failStaleDeploys, 0], [old, 1]] as const) {
    const d = await startDeploy(u, id, sha);
    let seen = '';
    buildLog = async (res) => {
      res.write('davor\n');
      while (!(await getDeployment(u.id, d.id))!.log.includes('davor')) await new Promise((r) => setTimeout(r, 50));
      await sql`UPDATE deployments SET alive_at = now() - interval '3 minutes' WHERE id = ${d.id}`;
      await mark(d.id);
      assert.equal(Math.min(1, await chunks(d.id)), left);
      seen = (await getDeployment(u.id, d.id))!.log;
      res.end('danach\n');
    };
    try {
      await d.run();
    } finally {
      buildLog = (res) => void res.end('gebaut\n');
    }
    assert.match(seen, /^▸ Commit [^]*\ndavor\n\nAbgebrochen: .*\n$/);
    const { status, log } = (await getDeployment(u.id, d.id))!;
    assert.deepEqual([status, log.startsWith(seen), await chunks(d.id)], ['failed', true, 0], log);
    assert.match(log.slice(seen.length), /^danach\n[^]*\n✖ Der Deploy wurde inzwischen abgebrochen\n$/);
  }
});

test('Log ab einem Byte: aus den Stücken, am Stück und beides gemischt gleich', db, async () => {
  const u = await newUser('byte');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const all = Buffer.from('▸ Größe\nzwei ✓\ndrei\n');
  const parts = ['▸ Grö', 'ße\nzwei ', '✓\n', 'drei\n'];
  for (const n of [0, 2, 4]) {
    const [d] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, status, log) VALUES (${id}, 'failed', ${parts.slice(n).join('')}) RETURNING id`;
    for (let i = 0; i < n; i++) await sql`INSERT INTO deployment_log_chunks VALUES (${d.id}, ${Buffer.byteLength(parts.slice(0, i).join(''))}, ${parts[i]})`;
    assert.equal((await getDeployment(u.id, d.id))!.log, all.toString());
    for (let after = 0; after <= all.length + 1; after++) {
      const r = (await getLogSince(u.id, d.id, after))!;
      // hinter dem Ende oder mitten in einem Zeichen: von vorne
      const from = after > all.length || (all[after] & 0xc0) === 0x80 ? 0 : after;
      assert.deepEqual([r.from, r.bytes, r.log], [from, all.length, all.subarray(from).toString()], `${n} Stücke, ab ${after}`);
    }
  }
});

test('Live-Log eines laufenden Builds: jede Antwort bringt nur das Neue, auch wenn das Log am Ende umzieht', db, async () => {
  const u = await newUser('live');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const d = await startDeploy(u, id, sha);
  buildLog = async (res) => {
    for (let i = 0; i < 4; i++) {
      res.write(`Zeile ${i} mit Ü und 🚀, länger als die Marke von 64 Bytes: ${'ü'.repeat(60)}\n`);
      await new Promise((r) => setTimeout(r, 1100)); // ein Stück pro Sekunde
    }
    res.end();
  };
  const run = d.run();
  let seen = '';
  const lengths: number[] = [];
  try {
    for (let last = { status: 'building', bytes: 0, mark: '' }; last.status === 'building'; await new Promise((r) => setTimeout(r, 100))) {
      const r = (await getLogSince(u.id, d.id, last.bytes, last.mark))!;
      assert.equal(r.from, last.bytes, 'das ganze Log kam nochmals');
      seen += r.log;
      if (r.log) lengths.push(r.log.length);
      last = r;
    }
    await run;
  } finally {
    buildLog = (res) => void res.end('gebaut\n');
  }
  const { status, log } = (await getDeployment(u.id, d.id))!;
  assert.equal(status, 'done', log);
  assert.equal(seen, log);
  assert.ok(lengths.length >= 4, `nur ${lengths.length} Stücke`);
  assert.equal((await sql`SELECT 1 FROM deployment_log_chunks WHERE deployment_id = ${d.id}`).length, 0);
});

test('Logs alter Deploys werden geleert, die 20 neuesten bleiben', db, async () => {
  const u = await newUser('alt');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  buildLog = (res) => void res.end('gebaut\n');
  // Stücke eines fertigen Deploys gibt es nur, wenn eine Replika mit altem Stand ihn abgebrochen hat
  await sql`WITH d AS (INSERT INTO deployments (project_id, status, log) SELECT ${id}, 'done', 'altes Log' FROM generate_series(1, 22) RETURNING id)
    INSERT INTO deployment_log_chunks SELECT id, 0, 'Stück' FROM d`;
  await (await startDeploy(u, id, sha)).run();
  const logs = await sql<{ log: string; chunks: number }[]>`SELECT log, (SELECT count(*)::int FROM deployment_log_chunks WHERE deployment_id = d.id) AS chunks FROM deployments d WHERE project_id = ${id} ORDER BY id DESC`;
  assert.deepEqual(logs.map((l) => l.log.length > 0), logs.map((_, i) => i < 20));
  assert.deepEqual(logs.map((l) => l.chunks), logs.map((_, i) => (i > 0 && i < 20 ? 1 : 0)));
});

test('Variablen eines Projekts: zusammen höchstens 1 MiB, auch bei gleichzeitigen Anfragen', db, async () => {
  const u = await newUser('env');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const value = 'ü'.repeat(32_768); // 64 KiB
  const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => setEnv(u.id, id, `K${i}`, value)));
  assert.equal((await listEnvKeys(u.id, id)).length, 15); // Namen zählen mit, der 16. passt nicht mehr ganz
  assert.ok(results.every((r) => r.status === 'fulfilled' || /höchstens 1 MB/.test(r.reason.message)));
  // ändern und kleinere Werte gehen weiter
  const [key] = await listEnvKeys(u.id, id);
  await setEnv(u.id, id, key, value);
  await setEnv(u.id, id, 'KLEIN', 'wert');
  assert.equal((await listEnvKeys(u.id, id)).length, 16);
  await assert.rejects(createProject(u, 'lang', `https://github.com/lueli11/${'x'.repeat(1000)}`), /Repo/);
});

test('Viele Variablen auf einmal: alle oder keine, die anderen bleiben', db, async () => {
  const u = await newUser('envs');
  const other = await newUser('envsx');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const values = async () => Object.fromEntries((await sql`SELECT key, value FROM project_env WHERE project_id = ${id}`).map((r) => [r.key, unseal(r.value, envAt(id, r.key))]));
  await setEnv(u.id, id, 'BLEIBT', 'ja');
  await setEnvs(u.id, id, { A: '1', B: 'x\ny' });
  await setEnvs(u.id, id, { A: '2' });
  const before = { BLEIBT: 'ja', A: '2', B: 'x\ny' };
  assert.deepEqual(await values(), before);
  const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`K${i}`, 'x'.repeat(32_000)]));
  for (const [env, why] of [[{}, /Keine Variablen/], [{ C: '1', PORT: '1' }, /setzt Shipli selbst/], [{ C: '1', D: 'x'.repeat(32_769) }, /Wert von D ist zu lang/], [big, /höchstens 1 MB/]] as const) {
    await assert.rejects(setEnvs(u.id, id, env), why);
  }
  await assert.rejects(setEnvs(other.id, id, { A: '3' }), /Projekt nicht gefunden/);
  assert.deepEqual(await values(), before);
});

test('Platz in zot: die Grenze gilt für den Build, abgebrochene Uploads zählen mit, voll heisst kein Build', db, async () => {
  const u = await newUser('platz');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const mib = 2 ** 20;
  await sql`UPDATE users SET storage_limit = 1000 WHERE id = ${u.id}`;
  const metrics = (n: number) => `# TYPE zot_repo_storage_bytes gauge\nzot_repo_storage_bytes{repo="${u.name}/app"} ${n * mib}\nzot_repo_storage_bytes{repo="${u.name}-2/app"} 9e+12\nzot_repo_storage_bytes{repo="shipli/app"} 5\n`;
  process.env.SHIPLI_REGISTRY_INSTANCES = new URL(url).host;
  try {
    zotMetrics = metrics(300);
    assert.deepEqual(await registryRoom(u.id, u.name), { stored: 300 * mib, left: 700 * mib });
    // der Build lädt 600 MiB hoch und scheitert, zot misst davon noch nichts
    gateLog = `gesendet ${600 * mib}\nvoll\n`;
    buildStatus = { failed: 1 };
    const d = await startDeploy(u, id, sha);
    await d.run();
    const failed = (await getDeployment(u.id, d.id))!;
    assert.equal(failed.status, 'failed');
    assert.match(failed.log, /mehr Platz, als du noch frei hast \(0\.7 GiB\)/);
    assert.equal((await registryRoom(u.id, u.name)).left, 100 * mib);
    // was als Image ankam, misst zot selbst und zählt nicht doppelt
    await sql`DELETE FROM registry_uploads WHERE user_id = ${u.id}`;
    await countLostUploads(u.id, u.name, 0, 300 * mib);
    assert.equal((await registryRoom(u.id, u.name)).left, 700 * mib);
    zotMetrics = metrics(1000);
    const full = await startDeploy(u, id, sha);
    await full.run();
    assert.match((await getDeployment(u.id, full.id))!.log, /Platz für Images ist voll \(1\.0 von 1\.0 GiB/);
  } finally {
    delete process.env.SHIPLI_REGISTRY_INSTANCES;
    [gateLog, buildStatus, zotMetrics] = ['', { succeeded: 1 }, ''];
  }
});

// das Löschen im Cluster dauert; ein Deploy, der in dieser Zeit beginnt (Push, zweiter Tab, MCP), legte die App sonst nach
// dem Löschen wieder an, und niemand sähe sie mehr
test('Löschen bricht ab, wenn inzwischen ein Deploy begonnen hat', db, async () => {
  const u = await newUser('geist');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  for (const remove of [() => deleteProject(u, id, 'app'), () => deleteAccount(u, 'langes-passwort', u.name)]) {
    let deploy: Awaited<ReturnType<typeof startDeploy>> | undefined;
    onDelete = async () => {
      onDelete = undefined;
      deploy = await startDeploy(u, id, sha);
    };
    await assert.rejects(remove(), /Es läuft noch ein Build/);
    assert.ok(await getProject(u.id, id));
    await deploy!.run();
    assert.equal((await getDeployment(u.id, deploy!.id))!.status, 'done');
  }
  // ohne Deploy dazwischen klappt beides
  await deleteProject(u, id, 'app');
  assert.equal(await getProject(u.id, id), undefined);
  await deleteAccount(u, 'langes-passwort', u.name);
  assert.equal((await sql`SELECT 1 FROM users WHERE id = ${u.id}`).length, 0);
  await sql`DELETE FROM deleted_names WHERE name = ${u.name}`;
});

async function newAdmin(tag: string): Promise<User> {
  const u = await newUser(tag);
  await sql`UPDATE users SET is_admin = true WHERE id = ${u.id}`;
  return { ...u, is_admin: true };
}

test('Admin sperrt ein Konto: kein Zugang, kein Deploy, Apps stehen; entsperrt läuft wieder, was vorher lief', db, async () => {
  const [admin, u] = [await newAdmin('chef'), await newUser('gast')];
  const repo = `lueli11/${u.name}`;
  const [a, b] = [await createProject(u, 'laeuft', `https://github.com/${repo}`), await createProject(u, 'steht', `https://github.com/${repo}`)];
  for (const id of [a, b]) await (await startDeploy(u, id, sha)).run();
  await setStopped(u, b, true);
  const session = await createSession(u.id);
  const token = `Bearer ${await createApiToken(u.id, 'agent')}`;
  assert.ok(await userByApiToken(token));

  await setSuspended(admin, u.id, true);
  assert.deepEqual([pods.get('laeuft'), pods.get('steht')], [0, 0]);
  assert.equal(await userBySession(session), undefined);
  assert.equal(await userByApiToken(token), undefined);
  await assert.rejects(login(u.email, 'langes-passwort'), /gesperrt/);
  // ohne das richtige Passwort keine Auskunft über das Konto
  assert.equal(await login(u.email, 'falsches-passwort'), undefined);
  await assert.rejects(startDeploy(u, a, sha), /gesperrt/);
  assert.deepEqual(await startDeploysForPush(u.id, push(repo, 'main', 'f')), []);

  await setSuspended(admin, u.id, false);
  assert.deepEqual([pods.get('laeuft'), pods.get('steht')], [1, 0]);
  assert.ok(await login(u.email, 'langes-passwort'));
  assert.ok(await userByApiToken(token));
});

test('Link für ein neues Passwort erzeugen nur Admins, nie für sich selbst oder ein gesperrtes Konto', db, async () => {
  const [admin, u, other] = [await newAdmin('chef3'), await newUser('vergesslich'), await newUser('neugierig')];
  await assert.rejects(resetUserPassword(other, u.id), /nur ein Admin/);
  await assert.rejects(resetUserPassword(admin, admin.id), /eigenes Konto/);
  await assert.rejects(resetUserPassword(admin, NaN), /nicht gefunden/);
  await resetPassword(await resetUserPassword(admin, u.id), 'neues-passwort');
  assert.ok(await login(u.email, 'neues-passwort'));
  await setSuspended(admin, u.id, true);
  await assert.rejects(resetUserPassword(admin, u.id), /gesperrt/);
});

// Der Deploy nahm die Datenbank vom Start: danach fehlte der App die Variable, oder sie zeigte auf ein gelöschtes Secret
test('Datenbank während eines Deploys angelegt, geändert oder gelöscht: die App hat danach die Variable von jetzt', db, async () => {
  const u = await newUser('dbmitten');
  const id = await createProject(u, 'dbmitten', 'https://github.com/lueli11/webseite');
  const env = () => templates.get('dbmitten')!.spec.containers[0].env.map((e) => e.name);
  const create = () => createDatabase(u, id, 512, 'DATABASE_URL');
  const rename = () => setDatabaseEnv(u, id, 'POSTGRES_URL');
  const remove = () => deleteDatabase(u, id, 'dbmitten');
  const build = async () => {
    const d = await startDeploy(u, id, sha);
    await d.run();
    assert.equal((await getDeployment(u.id, d.id))!.status, 'done');
  };
  const got: Record<string, string[]> = {};
  try {
    for (const [what, change] of Object.entries({ angelegt: create, geändert: rename, gelöscht: remove })) {
      buildLog = async (res) => { await change(); res.end('gebaut\n'); };
      await build();
      buildLog = (res) => void res.end('gebaut\n');
      got[`im Build ${what}`] = env();
    }
    // nach dem letzten Lesen, bevor das Deployment im Cluster ist
    for (const [what, change] of Object.entries({ angelegt: create, geändert: rename, gelöscht: remove })) {
      onApply = async () => { onApply = undefined; await change(); };
      await build();
      got[`beim Ausrollen ${what}`] = env();
    }
    const queued = await startDeploy(u, id, sha);
    await create();
    await queued.run();
    got['in der Warteschlange angelegt'] = env();
    // ein ganzer Deploy, während der Cluster der Datenbank verschwindet
    onDelete = async () => { onDelete = undefined; await build(); };
    await remove();
    got['Deploy während des Löschens'] = env();
  } finally {
    buildLog = (res) => void res.end('gebaut\n');
    onApply = onDelete = undefined;
  }
  assert.deepEqual(got, {
    'im Build angelegt': ['PORT', 'DATABASE_URL'], 'im Build geändert': ['PORT', 'POSTGRES_URL'], 'im Build gelöscht': ['PORT'],
    'beim Ausrollen angelegt': ['PORT', 'DATABASE_URL'], 'beim Ausrollen geändert': ['PORT', 'POSTGRES_URL'], 'beim Ausrollen gelöscht': ['PORT'],
    'in der Warteschlange angelegt': ['PORT', 'DATABASE_URL'], 'Deploy während des Löschens': ['PORT'],
  });
});

test('Während eines Builds gesperrt: die App bleibt danach nicht laufen', db, async () => {
  const [admin, u] = [await newAdmin('chef2'), await newUser('mitten')];
  const id = await createProject(u, 'mitten', 'https://github.com/lueli11/webseite');
  const d = await startDeploy(u, id, sha);
  buildLog = async (res) => {
    await setSuspended(admin, u.id, true);
    res.end('gebaut\n');
  };
  await d.run();
  buildLog = (res) => void res.end('gebaut\n');
  assert.equal(pods.get('mitten'), 0);
  await setSuspended(admin, u.id, false);
  assert.equal(pods.get('mitten'), 1);

  // mitten im Rollout: der Deploy wartet nicht auf Pods, und nach dem Entsperren läuft die App wieder
  const later = await startDeploy(u, id, sha);
  unobserved = 1;
  await during(later, 'rollout', () => setSuspended(admin, u.id, true));
  assert.deepEqual([pods.get('mitten'), (await getDeployment(u.id, later.id))!.status], [0, 'done']);
  await setSuspended(admin, u.id, false);
  assert.deepEqual([pods.get('mitten'), (await getProject(u.id, id))!.stopped], [1, false]);
});

/** Führt den Deploy aus und macht beim ersten Mal, wenn er an dieser Stelle ist, das hier. */
async function during(d: { run: () => Promise<void> }, at: 'build' | 'apply' | 'rollout', click: () => Promise<unknown>) {
  let clicked: Promise<unknown> | undefined;
  // scheitert der Klick, soll es der Test sagen, nicht die Attrappe abbrechen
  const once = async () => void await (clicked ??= click().catch((err) => { failed = err; }));
  let failed: unknown;
  if (at === 'build') buildLog = async (res) => { await once(); res.end('gebaut\n'); };
  else if (at === 'apply') onApply = once;
  else onRollout = once;
  try {
    await d.run();
  } finally {
    [buildLog, onApply, onRollout] = [(res) => void res.end('gebaut\n'), undefined, undefined];
  }
  assert.ok(clicked, at);
  assert.ifError(failed);
}

// der Deploy rollte am Ende mit voller Pod-Zahl aus und setzte stopped zurück: der Klick auf „Stoppen“ war wirkungslos
test('Während eines Deploys gestoppt: die App bleibt stehen, bis jemand sie startet', { ...db, timeout: 60_000 }, async () => {
  const u = await newUser('halt');
  const repo = `lueli11/${u.name}`;
  const id = await createProject(u, 'halt', `https://github.com/${repo}`);
  const now = async () => [pods.get('halt'), (await getProject(u.id, id))!.stopped];
  const ended = async (d: { id: number }, c: string) => {
    const done = (await getDeployment(u.id, d.id))!;
    assert.equal(done.status, 'done', done.log);
    assert.match(done.log, /\n▸ Fertig, die App ist gestoppt\. „Starten“ startet diese Version\n$/);
    assert.doesNotMatch(done.log, /Läuft nach/);
    assert.match(images.get('halt')!, new RegExp(`:${c.repeat(40)}@`));
  };
  await deployed(u, id, '1');

  // wartet noch
  let d = await startDeploy(u, id, '2'.repeat(40));
  await setStopped(u, id, true);
  await d.run();
  await ended(d, '2');
  assert.deepEqual(await now(), [0, true]);
  await setStopped(u, id, false);
  assert.deepEqual(await now(), [1, false]);

  // mitten im Build, samt einem Push, der auf sein Ende wartet: auch der startet nichts
  d = await startDeploy(u, id, '3'.repeat(40));
  assert.deepEqual(await startDeploysForPush(u.id, push(repo, 'main', '4')), []);
  await during(d, 'build', () => setStopped(u, id, true));
  await ended(d, '3');
  assert.deepEqual(await now(), [0, true]);
  assert.equal((await listDeployments(u.id, id))[0].id, d.id, 'der gemerkte Push deployt nicht');
  await setStopped(u, id, false);

  // der Rollout läuft schon: er wartet nicht auf Pods, die es nicht geben soll
  d = await startDeploy(u, id, '5'.repeat(40));
  unobserved = 1;
  await during(d, 'rollout', () => setStopped(u, id, true));
  await ended(d, '5');
  assert.deepEqual(await now(), [0, true]);
  await setStopped(u, id, false);

  // genau während Shipli die Objekte anlegt: das Deployment kommt nach dem Klick an und überschreibt ihn nicht
  d = await startDeploy(u, id, '6'.repeat(40));
  await during(d, 'apply', async () => {
    await setStopped(u, id, true);
    // bleibt Kubernetes hier stumm, hält der Deploy weder das Projekt noch eine Verbindung zur Datenbank fest
    assert.equal((await sql`SELECT 1 FROM projects WHERE id = ${id} FOR UPDATE NOWAIT`).length, 1);
  });
  await ended(d, '6');
  assert.deepEqual(await now(), [0, true]);
});

test('Starten, während Kubernetes noch am Stoppen ist: der letzte Klick gilt, und nichts bleibt gesperrt', db, async () => {
  const u = await newUser('eile');
  const id = await createProject(u, 'eile', 'https://github.com/lueli11/webseite');
  await deployed(u, id, '1');
  onScale = async () => {
    onScale = undefined;
    await sql`SELECT 1 FROM projects WHERE id = ${id} FOR UPDATE NOWAIT`;
    await setStopped(u, id, false);
  };
  await setStopped(u, id, true);
  assert.deepEqual([pods.get('eile'), (await getProject(u.id, id))!.stopped], [1, false]);

  onScale = async () => 500;
  try {
    await assert.rejects(setStopped(u, id, true));
  } finally {
    onScale = undefined;
  }
  assert.deepEqual([pods.get('eile'), (await getProject(u.id, id))!.stopped], [1, false], 'die Anzeige stimmt weiter');
});

// der Deploy startete das Projekt, stopped blieb aber stehen: die Seite zeigte „Gestoppt“, während die Pods abstürzten
test('Deploy von Hand auf ein gestopptes Projekt scheitert: gestoppt ist es nur, wenn keine Pods da sind', db, async () => {
  const u = await newUser('kaputt');
  const id = await createProject(u, 'kaputt', 'https://github.com/lueli11/webseite');
  const now = async () => [pods.get('kaputt'), (await getProject(u.id, id))!.stopped];
  await deployed(u, id, '1');
  await setStopped(u, id, true);
  buildStatus = { failed: 1 };
  try {
    const d = await startDeploy(u, id, '2'.repeat(40));
    await d.run();
    assert.equal((await getDeployment(u.id, d.id))!.status, 'failed');
    assert.deepEqual(await now(), [0, true], 'nie ausgerollt');
  } finally {
    buildStatus = { succeeded: 1 };
  }
  const d = await startDeploy(u, id, '2'.repeat(40));
  try {
    await during(d, 'rollout', async () => {
      [unobserved, appPods] = [1, [{
        metadata: { name: 'neu', annotations: templates.get('kaputt')!.metadata.annotations }, spec: { containers: [{ name: 'app', image: images.get('kaputt') }] },
        status: { containerStatuses: [{ name: 'app', ready: false, state: { terminated: { exitCode: 1 } } }] },
      }]];
    });
  } finally {
    [unobserved, appPods] = [0, []];
  }
  assert.equal((await getDeployment(u.id, d.id))!.status, 'failed');
  assert.deepEqual(await now(), [1, false]);
});

test('Gestoppt und im selben Deploy wieder gestartet: die App läuft; von Hand startet ein Deploy sie immer', { ...db, timeout: 60_000 }, async () => {
  const u = await newUser('doch');
  const id = await createProject(u, 'doch', `https://github.com/lueli11/${u.name}`);
  const now = async () => [pods.get('doch'), (await getProject(u.id, id))!.stopped];
  const first = await deployed(u, id, '1');
  for (const at of ['build', 'rollout'] as const) {
    unobserved = at === 'rollout' ? 1 : 0;
    await during(await startDeploy(u, id, '2'.repeat(40)), at, async () => {
      await setStopped(u, id, true);
      await setStopped(u, id, false);
    });
    assert.deepEqual(await now(), [1, false], at);
  }
  tags.set('2'.repeat(40), builtDigest);

  for (const start of [() => startDeploy(u, id, '2'.repeat(40)), () => startRestart(u, id), () => startRollback(u, id, first)]) {
    await setStopped(u, id, true);
    await (await start()).run();
    assert.deepEqual(await now(), [1, false]);
    // stand sie schon davor, gilt ein Stoppen während des Deploys trotzdem
    await setStopped(u, id, true);
    const d = await start();
    await setStopped(u, id, true);
    await d.run();
    assert.deepEqual(await now(), [0, true]);
  }

  // der Push kam vor dem Klick an, sein Deploy beginnt danach
  await (await startDeploy(u, id, '3'.repeat(40), undefined, { branch: 'main', setting: null })).run();
  assert.deepEqual(await now(), [0, true]);
});

test('Schon während des ersten Builds gestoppt: die App geht nicht an, ohne Deploy gibt es nichts zu stoppen', db, async () => {
  const u = await newUser('erst');
  const id = await createProject(u, 'erst', 'https://github.com/lueli11/webseite');
  await assert.rejects(setStopped(u, id, true), /läuft noch nicht, zuerst deployen/);
  assert.equal((await getProject(u.id, id))!.stopped, false);
  await during(await startDeploy(u, id, sha), 'build', () => setStopped(u, id, true));
  assert.deepEqual([pods.get('erst'), (await getProject(u.id, id))!.stopped], [0, true]);
  await setStopped(u, id, false);
  assert.deepEqual([pods.get('erst'), (await getProject(u.id, id))!.stopped], [1, false]);
});

test('Während des Builds abgebrochen: die App wird nicht mehr ausgerollt', db, async () => {
  const u = await newUser('weg');
  const id = await createProject(u, 'weg', 'https://github.com/lueli11/webseite');
  const d = await startDeploy(u, id, sha);
  buildLog = async (res) => {
    await sql`UPDATE deployments SET status = 'failed' WHERE id = ${d.id}`;
    res.end('gebaut\n');
  };
  await d.run().finally(() => { buildLog = (res) => void res.end('gebaut\n'); });
  assert.equal(pods.has('weg'), false);
});

test('Grösse eines Images: negative Zahlen und endlose Indexe zählen nicht', async () => {
  try {
    assert.equal(await imageBytes('nino', 'blog', sha), 1000);
    zotManifest = { layers: [{ size: 1000 }, { size: -5000 }] };
    await assert.rejects(imageBytes('nino', 'blog', sha), /Ungültige Grösse/);
    zotManifest = { manifests: Array.from({ length: 51 }, () => ({ digest: `sha256:${'a'.repeat(64)}` })) };
    await assert.rejects(imageBytes('nino', 'blog', sha), /Zu viele Einträge/);
  } finally {
    zotManifest = { layers: [{ size: 1000 }] };
  }
});

test('Der letzte Admin kann sein Konto nicht löschen', db, async () => {
  await sql`UPDATE users SET is_admin = false WHERE name LIKE ${`p${suffix}-%`}`;
  const others = await sql`SELECT 1 FROM users WHERE is_admin AND suspended_at IS NULL`;
  const admin = await newAdmin('letzter');
  if (!others.length) await assert.rejects(deleteAccount(admin, 'langes-passwort', admin.name), /letzte Admin/);
  await newAdmin('zweiter');
  await deleteAccount(admin, 'langes-passwort', admin.name);
  assert.equal((await sql`SELECT 1 FROM users WHERE id = ${admin.id}`).length, 0);
});

test('Konten verwalten nur Admins, nie das eigene, und es bleibt immer einer übrig', db, async () => {
  const [one, two, u] = [await newAdmin('admin1'), await newAdmin('admin2'), await newUser('normal2')];
  await assert.rejects(setSuspended(u, one.id, true), /nur ein Admin/);
  await assert.rejects(deleteUser(u, one.id, 'langes-passwort', one.name), /nur ein Admin/);
  await assert.rejects(setSuspended(one, one.id, true), /eigenes Konto/);
  // beide gleichzeitig: nur einer kommt durch
  const results = await Promise.allSettled([setSuspended(one, two.id, true), setSuspended(two, one.id, true)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  const admin = results[0].status === 'fulfilled' ? one : two;

  await assert.rejects(deleteUser(admin, u.id, 'langes-passwort', 'jemand-anders'), /eintippen/);
  await assert.rejects(deleteUser(admin, u.id, 'falsches-passwort', u.name), /Passwort ist falsch/);
  assert.ok((await sql`SELECT 1 FROM users WHERE id = ${u.id}`).length);
  await deleteUser(admin, u.id, 'langes-passwort', u.name);
  assert.equal((await sql`SELECT 1 FROM users WHERE id = ${u.id}`).length, 0);
  assert.equal((await sql`DELETE FROM deleted_names WHERE name = ${u.name} RETURNING name`).length, 1);
});
