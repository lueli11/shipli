// Fragt jede Seite und jede Route unter app/ beim fertig gebauten Server ab: ohne Login, als User, als Admin und mit dem
// Projekt eines anderen Users. Eine neue Seite ist von selbst dabei. Aufruf: npm run test:pages (Postgres, kein Cluster)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptInvite, createInvite, enableSecondFactor, login, setAdminSecondFactor, userBySession } from '../src/auth.ts';
import { githubAt, seal } from '../src/crypt.ts';
import { sql } from '../src/db.ts';
import { createProject } from '../src/projects.ts';
import { newTotpSecret, totp } from '../src/totp.ts';

// ohne Login erreichbar. Wer hier etwas einträgt, macht es für das ganze Internet auf
const PUBLIC_PAGES = ['/invite/[token]', '/login', '/mails/[token]', '/passwort', '/passwort/[token]', '/registrieren'];
const PUBLIC_ROUTES = ['/api/google/[file]'];

const suffix = randomBytes(3).toString('hex');
const repo = `https://github.com/shipli-test/${suffix}`;
const urls = (pattern: string) => globSync(pattern, { cwd: 'app' }).map((f) => `/${f.replace(/\/?(page\.tsx|route\.ts)$/, '')}`).sort();
const pages = urls('**/page.tsx');
const routes = urls('**/route.ts').flatMap((path) =>
  [...readFileSync(`app${path}/route.ts`, 'utf8').matchAll(/^export (?:async function|const) (GET|POST|PUT|PATCH|DELETE)\b/gm)].map((m) => ({ path, method: m[1] })));

type Account = { id: number; cookie: string; project: number; deployment: number };
// ein leerer Cluster: nie der, der auf diesem Rechner eingerichtet ist
// down: die API antwortet mit einem Fehler oder gar nicht, wie wenn gerade ein Node ausfällt
let down: 'error' | 'silent' | undefined;
const cluster = createServer((_req, res) => {
  if (down === 'silent') return;
  res.writeHead(down ? 503 : 200, { 'Content-Type': 'application/json' }).end(down ? '{"kind":"Status","message":"geheimer-grund"}' : '{"items":[]}');
});
// zot antwortet erst, wenn der Test es sagt
let answer: (digest: string) => void;
const answered = new Promise<string>((r) => { answer = r; });
const zot = createServer(async (_req, res) => void res.writeHead(200, { 'docker-content-digest': await answered }).end());
// GitHub mit einem einzigen Repo; der Test bestimmt, wann und womit es antwortet
const github = { ready: Promise.resolve(), status: 200 };
const githubServer = createServer(async (req, res) => {
  await github.ready;
  res.writeHead(github.status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(req.url!.endsWith('/access_tokens') ? { token: 'x' } : { repositories: [{ full_name: 'shipli-test/privat', html_url: 'https://github.com/shipli-test/privat', private: true, default_branch: 'main' }] }));
});
const dir = mkdtempSync(join(tmpdir(), 'shipli-pages-'));
let base = '';
let server: ChildProcess;
let output = '';
let anna: Account;
let bruno: Account;
let admin: Account;

async function account(tag: string, isAdmin = false): Promise<Account> {
  const name = `s${suffix}-${tag}`;
  const session = await acceptInvite(await createInvite(`${name}@example.com`, name, isAdmin), 'langes-passwort');
  const user = (await userBySession(session))!;
  const project = await createProject(user, `app-${tag}`, repo);
  await sql`INSERT INTO project_env (project_id, key, value) VALUES (${project}, ${`KEY_${tag.toUpperCase()}`}, 'x')`;
  const [d] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, status, sha, log) VALUES (${project}, 'failed', ${'a'.repeat(40)}, ${`log-von-${tag}`}) RETURNING id`;
  return { id: user.id, cookie: `__Host-shipli_session=${session}`, project, deployment: d.id };
}

/** Setzt für [id] das Projekt oder den Deploy von owner ein, für andere Platzhalter einen Wert, den es nicht gibt. */
const fill = (path: string, owner: Account) => path
  .replace('/deployments/[id]', `/deployments/${owner.deployment}`).replace('[id]', String(owner.project)).replace(/\[\w+\]/g, 'gibt-es-nicht');

const get = (path: string, as?: Account, method = 'GET', lang = 'de') => fetch(base + path, {
  method, redirect: 'manual', headers: { cookie: [as?.cookie, `lang=${lang}`].filter(Boolean).join('; ') }, signal: AbortSignal.timeout(15_000),
});
const target = (res: Response) => new URL(res.headers.get('location') ?? '', base).pathname;

const listen = (s: Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

before(async () => {
  // der Server bekommt einen Port, der gerade noch frei war
  const probe = createServer();
  const port = await listen(probe);
  await new Promise((r) => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  const KUBECONFIG = join(dir, 'config');
  writeFileSync(KUBECONFIG, JSON.stringify({
    apiVersion: 'v1', kind: 'Config', 'current-context': 'test', users: [{ name: 'test', user: {} }],
    clusters: [{ name: 'test', cluster: { server: `http://127.0.0.1:${await listen(cluster)}`, 'insecure-skip-tls-verify': true } }], contexts: [{ name: 'test', context: { cluster: 'test', user: 'test' } }],
  }));
  const toFake = `const real = fetch; globalThis.fetch = (url, init) => real(typeof url === 'string' ? url.replace('https://api.github.com', 'http://127.0.0.1:${await listen(githubServer)}') : url, init);`;
  [anna, bruno, admin] = [await account('anna'), await account('bruno'), await account('chef', true)];
  server = spawn(process.execPath, ['.next/standalone/server.js'], {
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), HOSTNAME: '127.0.0.1', SHIPLI_METRICS: 'off', KUBECONFIG, SHIPLI_SMTP_URL: '', SHIPLI_REGISTRY_API: `http://127.0.0.1:${await listen(zot)}`, NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(toFake)}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [server.stdout!, server.stderr!]) stream.on('data', (chunk) => { output += chunk; });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${base}/login`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Der Server startet nicht:\n${output}`);
});

after(async () => {
  server?.kill();
  for (const s of [cluster, zot, githubServer]) { s.closeAllConnections(); s.close(); }
  rmSync(dir, { recursive: true });
  await sql`DELETE FROM users WHERE name LIKE ${`s${suffix}-%`}`;
  await sql`DELETE FROM invites WHERE name LIKE ${`s${suffix}-%`}`;
  await sql.end();
});

test('ohne Login: nur die öffentlichen Seiten, alles andere führt zum Login', async () => {
  assert.ok(pages.length >= 10 && routes.length >= 10, `${pages.length} Seiten, ${routes.length} Routen gefunden`);
  for (const page of pages) {
    const res = await get(fill(page, anna));
    if (PUBLIC_PAGES.includes(page)) assert.equal(res.status, 200, page);
    else assert.deepEqual([res.status, target(res)], [307, '/login'], page);
  }
  for (const { path, method } of routes) {
    if (PUBLIC_ROUTES.includes(path)) continue;
    const res = await get(fill(path, anna), undefined, method);
    const denied = [401, 403, 404].includes(res.status) || ([303, 307].includes(res.status) && target(res) === '/login');
    assert.ok(denied, `${method} ${path} antwortet ohne Login mit ${res.status}`);
  }
});

test('jede Seite lädt, auf Deutsch und Englisch', async () => {
  for (const [lang, locale] of [['de', 'de-CH'], ['en', 'en']]) {
    for (const page of pages) {
      // führt ohne state von GitHub weiter
      const path = fill(page, admin) + (page === '/github/erstellen' ? `?state=${'x'.repeat(32)}` : '');
      const res = await get(path, admin, 'GET', lang);
      assert.equal(res.status, 200, `${page} (${lang})\n${output.slice(-2000)}`);
      assert.match(await res.text(), new RegExp(`<html lang="${locale}`), page);
    }
  }
});

test('ohne Kubernetes-API laden alle Seiten und Reiter trotzdem', async () => {
  const project = `/projects/${admin.project}`;
  const tabs = new Set([...(await (await get(project, admin)).text()).matchAll(/[?&](?:amp;)?tab=(\w+)/g)].map((m) => `${project}?tab=${m[1]}`));
  const paths = [...pages.filter((p) => p !== '/github/erstellen').map((p) => fill(p, admin)), ...tabs];
  await sql`INSERT INTO project_databases (project_id, size_mib) VALUES (${admin.project}, 512)`;
  try {
    for (const mode of ['error', 'silent'] as const) {
      down = mode;
      await Promise.all(paths.map(async (path) => {
        const res = await get(path, admin).catch((err) => assert.fail(`${path} (${mode}): ${err}`));
        const html = await res.text();
        assert.equal(res.status, 200, `${path} (${mode})\n${output.slice(-2000)}`);
        assert.doesNotMatch(html, /geheimer-grund/, path);
        // „0 von 0 Nodes bereit“ sähe aus wie ein Ergebnis
        if (path === '/admin/monitoring') assert.ok(html.includes('Der Cluster antwortet nicht') && !html.includes('Nodes bereit') && html.includes('Alle Nodes'), mode);
      }));
    }
  } finally {
    down = undefined;
    cluster.closeAllConnections();
    await sql`DELETE FROM project_databases WHERE project_id = ${admin.project}`;
  }
});

test('jeder Reiter eines Projekts lädt', async () => {
  const html = await (await get(`/projects/${anna.project}`, anna)).text();
  const tabs = new Set([...html.matchAll(/[?&](?:amp;)?tab=(\w+)/g)].map((m) => m[1]));
  assert.ok(tabs.size >= 5, [...tabs].join());
  for (const tab of tabs) {
    const res = await get(`/projects/${anna.project}?tab=${tab}`, anna);
    assert.equal(res.status, 200, `${tab}\n${output.slice(-2000)}`);
  }
});

test('Deployments: der Verlauf ist da, bevor zot antwortet, die Knöpfe zum Zurückrollen kommen nach', async () => {
  const digest = `sha256:${'b'.repeat(64)}`;
  const [old] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, status, sha, digest) VALUES (${anna.project}, 'done', ${'b'.repeat(40)}, ${digest}) RETURNING id`;
  const [now] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, status, sha, digest) VALUES (${anna.project}, 'done', ${'c'.repeat(40)}, ${digest}) RETURNING id`;
  const button = (id: number) => `aria-label="Auf Deploy #${id} zurückrollen"`;
  const res = await get(`/projects/${anna.project}?tab=deployments`, anna);
  const [reader, decoder] = [res.body!.getReader(), new TextDecoder()];
  let html = '';
  const readUntil = async (text?: string) => {
    for (;;) {
      if (text && html.includes(text)) return;
      const { done, value } = await reader.read();
      if (done) return assert.ok(!text, `${text} fehlt`);
      html += decoder.decode(value, { stream: true });
    }
  };
  // zot schweigt noch. Wartete die Seite darauf, gäbe sie nach 10 s auf, und unten fehlten die Knöpfe
  await readUntil('</main>');
  assert.match(html, new RegExp(`deployment=${old.id}"`));
  assert.ok(!html.includes(button(old.id)));
  answer(digest);
  await readUntil();
  assert.ok(html.includes(button(old.id)) && !html.includes(button(now.id)), 'nur der frühere bekommt einen Knopf');
  // der Test zum Webhook zählt die Deploys von anna
  await sql`DELETE FROM deployments WHERE id IN (${old.id}, ${now.id})`;
});

test('gestoppte App: nirgends „läuft“, der Deploy ist fertig', async () => {
  const emil = await account('emil');
  await sql`INSERT INTO deployments (project_id, status, sha) VALUES (${emil.project}, 'done', ${'b'.repeat(40)})`;
  const page = async (tab: string, lang?: string) => (await get(`/projects/${emil.project}?tab=${tab}`, emil, 'GET', lang)).text();
  assert.match(await page('uebersicht'), />läuft</);
  await sql`UPDATE projects SET stopped = true WHERE id = ${emil.project}`;
  for (const tab of ['uebersicht', 'deployments']) {
    const [de, en] = [await page(tab), await page(tab, 'en')];
    assert.ok(de.includes('>Gestoppt<') && de.includes('>fertig<') && !de.includes('>läuft<'), tab);
    assert.ok(en.includes('>Stopped<') && en.includes('>done<') && !en.includes('>running<'), `${tab} (en)`);
  }
  // baut sie gerade, steht beides da
  await sql`INSERT INTO deployments (project_id, status) VALUES (${emil.project}, 'building')`;
  const html = await page('domains');
  assert.ok(html.includes('>Gestoppt<') && html.includes('>baut …<'));
});

test('Startseite: die Projekte warten nicht auf GitHub, die Repos kommen nach', async () => {
  const dora = await account('dora');
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey;
  await sql`INSERT INTO github_apps (user_id, app_id, slug, html_url, pem, webhook_secret, installation_id)
    VALUES (${dora.id}, ${1_000_000 + randomBytes(3).readUIntBE(0, 3)}, 'x', 'https://github.com/apps/x', ${seal(pem, githubAt(dora.id, 'pem'))}, ${seal('geheim', githubAt(dora.id, 'webhook_secret'))}, 7)`;
  const option = '<option value="https://github.com/shipli-test/privat"';
  const { promise, resolve } = Promise.withResolvers<void>();
  github.ready = promise;
  let html = '';
  for await (const part of (await get('/', dora)).body!.pipeThrough(new TextDecoderStream())) {
    html += part;
    // GitHub hat noch nicht geantwortet, und das Formular ist schon da
    if (html.includes('app-dora') && html.includes('Lädt …') && html.includes('name="mode"')) resolve();
    else assert.ok(!html.includes(option), 'die Liste kam vor den Projekten');
  }
  assert.ok(html.includes(option), 'die Repos kommen nach');

  // ohne JavaScript setzt niemand die Liste ein: sie steht gleich im Formular
  const nojs = await (await get('/?nojs=1', dora)).text();
  assert.ok(nojs.includes(option) && nojs.indexOf(option) < nojs.indexOf('name="mode"') && !nojs.includes('Lädt …'));

  github.status = 503;
  const down = await (await get('/', dora)).text();
  assert.match(down, /GitHub 503 bei/);
  assert.match(down, /<input[^>]*name="repo"/, 'die Adresse lässt sich tippen');
  github.status = 200;
});

test('die Karten gleiten nur beim ersten Besuch herein, nicht nach einem Klick in Shipli', async () => {
  for (const [site, entrance] of [['none', true], ['cross-site', true], ['same-origin', false]] as const) {
    const res = await fetch(`${base}/`, { headers: { cookie: anna.cookie, 'sec-fetch-site': site } });
    assert.equal(/<body class="[^"]*\bentrance\b/.test(await res.text()), entrance, site);
  }
});

test('Konto: ohne Mailserver steht das dort, der Weg zum Einrichten nur für Admins', async () => {
  for (const [who, link] of [[anna, false], [admin, true]] as const) {
    const html = await (await get('/konto', who)).text();
    assert.match(html, /noch kein Mailserver eingerichtet/);
    assert.equal(html.includes('Mailserver einrichten'), link);
  }
});

test('Zweiter Faktor: nach dem Passwort gibt es nur das Feld für den Code, Admins ohne einen richten ihn ein', async () => {
  const [gian, chefin] = [await account('gian', true), await account('chefin', true)];
  const users = Object.fromEntries((await sql`SELECT id, email, name, is_admin FROM users WHERE id IN (${gian.id}, ${chefin.id})`).map((u) => [u.id, u]));
  const withCookie = async (a: Account) => ({ ...a, cookie: `__Host-shipli_session=${await login(users[a.id].email, 'langes-passwort')}` });
  const closed = async (a: Account) => {
    for (const page of pages.filter((p) => !PUBLIC_PAGES.includes(p))) assert.deepEqual([(await get(fill(page, a), a)).status, target(await get(fill(page, a), a))], [307, '/login'], page);
    for (const { path, method } of routes.filter((r) => !PUBLIC_ROUTES.includes(r.path))) {
      const res = await get(fill(path, a), a, method);
      assert.ok([401, 403, 404].includes(res.status) || target(res) === '/login', `${method} ${path}: ${res.status}`);
    }
  };
  assert.match(await (await get('/konto?setup=1', gian)).text(), /QR-Code für die Authenticator-App/);
  const secret = newTotpSecret();
  await enableSecondFactor(users[gian.id] as never, 'langes-passwort', secret, totp(secret, Math.floor(Date.now() / 30_000)), gian.cookie.split('=')[1]);
  const html = await (await get('/konto', gian)).text();
  assert.ok(html.includes('Unbenutzte Wiederherstellungscodes: 10') && !html.includes(secret));

  const pending = await withCookie(gian);
  const form = await (await get('/login', pending)).text();
  assert.ok(form.includes('name="code"') && !form.includes('name="password"') && !form.includes('name="secret"'));
  await closed(pending);

  // setzt alle Admins ohne zweiten Faktor vor die Tür, auch den von den anderen Tests: danach meldet er sich neu an
  await setAdminSecondFactor(users[gian.id] as never, true);
  try {
    const setup = await withCookie(chefin);
    const page = await (await get('/login', setup)).text();
    assert.ok(page.includes('name="secret"') && page.includes('QR-Code') && !page.includes('name="password"'));
    await closed(setup);
  } finally {
    await setAdminSecondFactor(users[gian.id] as never, false);
    admin.cookie = (await withCookie({ ...admin, id: (users[admin.id] = (await sql`SELECT id, email FROM users WHERE id = ${admin.id}`)[0]).id as number })).cookie;
  }
});

test('Admin-Seiten gibt es für andere User nicht', async () => {
  for (const page of pages.filter((p) => p.startsWith('/admin'))) assert.equal((await get(page, anna)).status, 404, page);
  for (const path of ['/api/metrics/nodes', '/api/update']) {
    assert.equal((await get(path, anna)).status, 404, path);
    assert.equal((await get(path, admin)).status, 200, path);
  }
});

test('das Projekt eines anderen Users ist über keine Adresse zu sehen', async () => {
  const mine = [...pages.map((path) => ({ path, method: 'GET' })), ...routes].filter((r) => r.path.includes('[id]'));
  assert.ok(mine.length >= 4);
  for (const { path, method } of mine) {
    const res = await get(fill(path, bruno), anna, method);
    const text = await res.text();
    // null: der Import antwortet so, wenn es keinen gibt. 400 und 413: ohne Inhalt nimmt er nichts an
    assert.ok([303, 307, 400, 404, 413].includes(res.status) || text === 'null', `${method} ${path} antwortet mit ${res.status}`);
    assert.doesNotMatch(text + res.headers.get('location'), /bruno/i, path);
  }
  // Gegenprobe: dem Besitzer zeigen dieselben Adressen etwas
  const page = await (await get(`/projects/${bruno.project}`, bruno)).text();
  assert.match(page, /app-bruno/);
  // die Seite trägt nur Schritte und Fehler, das ganze Log holt erst Debug
  assert.doesNotMatch(page, /log-von-bruno/);
  assert.match(await (await get(`/api/deployments/${bruno.deployment}`, bruno)).text(), /log-von-bruno/);
});

test('Webhook: nur mit Signatur, nur der Standard-Branch, nur Projekte des Users dieser App', async () => {
  const appId = 1_000_000 + randomBytes(3).readUIntBE(0, 3);
  await sql`INSERT INTO github_apps (user_id, app_id, slug, html_url, pem, webhook_secret)
    VALUES (${anna.id}, ${appId}, 'x', 'https://github.com/apps/x', ${seal('x', githubAt(anna.id, 'pem'))}, ${seal('geheim', githubAt(anna.id, 'webhook_secret'))})`;
  const hook = (event: string, payload: unknown, secret = 'geheim') => {
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    return fetch(`${base}/api/github/webhook`, { method: 'POST', body, headers: { 'x-github-event': event, 'x-github-hook-installation-target-id': String(appId), 'x-hub-signature-256': signature } });
  };
  const push = (branch: string, secret?: string) =>
    hook('push', { ref: `refs/heads/${branch}`, after: 'b'.repeat(40), repository: { full_name: `shipli-test/${suffix}`, default_branch: 'main' } }, secret);
  const deploys = async (a: Account) => (await sql`SELECT count(*)::int AS n FROM deployments WHERE project_id = ${a.project}`)[0].n;
  assert.equal((await push('main', 'falsch')).status, 401);
  assert.deepEqual((await (await push('anderer')).json()).deployments, []);
  assert.equal(await deploys(anna), 1);
  const res = await push('main');
  assert.equal(res.status, 202);
  assert.equal((await res.json()).deployments.length, 1);
  assert.deepEqual([await deploys(anna), await deploys(bruno)], [2, 1]);

  // „Konto“ nennt das fehlende Recht, bis der User es auf GitHub angenommen hat
  await sql`UPDATE github_apps SET installation_id = 7 WHERE app_id = ${appId}`;
  const hint = async () => (await (await get('/konto', anna)).text()).includes('https://github.com/settings/installations/7');
  assert.equal(await hint(), true);
  assert.equal((await hook('installation', { action: 'new_permissions_accepted', installation: { permissions: { statuses: 'write' } } })).status, 204);
  assert.equal(await hint(), false);
});
