import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { acceptInvite, createApiToken, createInvite, createSession, login, userByApiToken, userBySession, type User } from './auth.ts';
import { createProject, deleteAccount, deleteProject, deleteUser, getDeployment, getProject, listEnvKeys, setEnv, setStopped, setSuspended, startDeploy, startDeploysForPush } from './projects.ts';
import { countLostUploads, registryRoom } from './limits.ts';
import { imageBytes } from './deploy.ts';
import { sql } from './db.ts';

// Deploy von Anfang bis Ende gegen eine nachgebaute Kubernetes-API auf localhost, ohne Cluster und ohne GitHub
const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
const sha = 'f'.repeat(40);

const kinds: Record<string, string> = {
  Namespace: 'namespaces', ResourceQuota: 'resourcequotas', LimitRange: 'limitranges', Secret: 'secrets', Service: 'services',
  PersistentVolumeClaim: 'persistentvolumeclaims', NetworkPolicy: 'networkpolicies', Deployment: 'deployments',
  IngressRoute: 'ingressroutes', Cluster: 'clusters',
};
let buildLog: (res: ServerResponse) => void | Promise<void> = (res) => void res.end('gebaut\n');
let onDelete: (() => Promise<void>) | undefined;
let gateLog = '';
let buildStatus: { succeeded?: number; failed?: number } = { succeeded: 1 };
let zotMetrics = '';
let zotManifest: unknown = { layers: [{ size: 1000 }] };
// Projekt → Pods, wie es Shipli zuletzt verlangt hat
const pods = new Map<string, number>();

async function cluster(req: IncomingMessage, res: ServerResponse) {
  const { pathname } = new URL(req.url!, 'http://x');
  let body = '';
  for await (const chunk of req) body += chunk;
  if (req.method === 'DELETE') await onDelete?.();
  if (req.method === 'PATCH' && pathname.includes('/deployments/')) {
    const patch = JSON.parse(body);
    const replicas = Array.isArray(patch) ? patch.find((p) => p.path === '/spec/replicas')?.value : patch.spec.replicas;
    if (replicas !== undefined) pods.set(pathname.split('/').at(-1)!, replicas);
  }
  const json = (value: unknown, status = 200) => void res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  const last = pathname.split('/').at(-1)!;
  if (pathname === '/metrics') return void res.end(zotMetrics);
  if (pathname === '/v2/') return json({}, 401); // zot ohne Anmeldung: lebt
  if (pathname.startsWith('/v2/')) return json(zotManifest); // zot
  if (/^\/apis?\/([^/]+\/)?v1(alpha1)?$/.test(pathname)) {
    return json({ resources: Object.entries(kinds).map(([kind, name]) => ({ kind, name, namespaced: kind !== 'Namespace' })) });
  }
  if (pathname.endsWith('/log') && req.url!.includes('container=push')) return void res.writeHead(200, { 'Content-Type': 'text/plain' }).end(gateLog);
  if (pathname.endsWith('/log')) return req.url!.includes('container=build') ? buildLog(res) : void res.end('geholt\n');
  if (req.method === 'POST') return json({ ...JSON.parse(body), metadata: { name: 'b1', uid: 'u1' } });
  if (last === 'pods') return json({ items: pathname.includes('shipli-builds') ? [{ metadata: { name: 'b1-pod' } }] : [] });
  if (last === 'b1-pod') {
    const done = { terminated: { exitCode: 0, message: JSON.stringify({ 'containerimage.digest': `sha256:${'a'.repeat(64)}` }) } };
    return json({ metadata: { name: last }, status: { initContainerStatuses: ['clone', 'prepare'].map((name) => ({ name, state: done })), containerStatuses: [{ name: 'build', state: done }] } });
  }
  if (pathname.endsWith('/jobs/b1')) return json({ status: buildStatus });
  if (req.method === 'GET' && pathname.includes('/deployments/')) {
    return json({ metadata: { generation: 1 }, status: { observedGeneration: 1, updatedReplicas: 1, availableReplicas: 1 } });
  }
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

after(async () => {
  // zuerst: scheitert das Aufräumen in der Datenbank, hielte der Server den Testlauf sonst offen
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true });
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${'p' + suffix + '%'}`;
  await sql`DELETE FROM invites WHERE name LIKE ${'p' + suffix + '%'}`;
  await sql.end();
});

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

test('Logs alter Deploys werden geleert, die 20 neuesten bleiben', db, async () => {
  const u = await newUser('alt');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  buildLog = (res) => void res.end('gebaut\n');
  await sql`INSERT INTO deployments (project_id, status, log) SELECT ${id}, 'done', 'altes Log' FROM generate_series(1, 22)`;
  await (await startDeploy(u, id, sha)).run();
  const logs = await sql<{ log: string }[]>`SELECT log FROM deployments WHERE project_id = ${id} ORDER BY id DESC`;
  assert.deepEqual(logs.map((l) => l.log.length > 0), logs.map((_, i) => i < 20));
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
  assert.deepEqual(await startDeploysForPush(u.id, repo, sha), []);

  await setSuspended(admin, u.id, false);
  assert.deepEqual([pods.get('laeuft'), pods.get('steht')], [1, 0]);
  assert.ok(await login(u.email, 'langes-passwort'));
  assert.ok(await userByApiToken(token));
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
