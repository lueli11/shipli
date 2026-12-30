import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync, randomBytes } from 'node:crypto';
import { acceptInvite, createInvite, userBySession } from './auth.ts';
import { sql } from './db.ts';
import { appJwt, cloneToken, convertManifest, githubApp, githubAppById, linkInstallation, listRepos, manifest, setCommitStatus, signedBody, verifySignature } from './github.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
after(async () => {
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${`g${suffix}-%`}`;
  await sql`DELETE FROM invites WHERE name LIKE ${`g${suffix}-%`}`;
  await sql.end();
});

test('Webhook-Signatur: richtig, falsch, fehlt', () => {
  const body = '{"ref":"refs/heads/main"}';
  const good = `sha256=${createHmac('sha256', 'geheim').update(body).digest('hex')}`;
  assert.equal(verifySignature('geheim', body, good), true);
  assert.equal(verifySignature('anders', body, good), false);
  assert.equal(verifySignature('geheim', body + ' ', good), false);
  assert.equal(verifySignature('geheim', body, null), false);
  assert.equal(verifySignature('geheim', body, 'sha256=abc'), false);
});

// die Route ist von aussen ohne Konto erreichbar: 400 MB an eine erfundene App füllten vorher den Speicher des Pods
test('Webhook liest ohne bekannte App nichts und sonst höchstens so viel, wie GitHub schickt', async () => {
  let read = 0;
  const hook = (signature?: string, body?: string) => new Request('https://shipli.example.com/api/github/webhook', {
    method: 'POST',
    headers: signature ? { 'x-hub-signature-256': signature } : {},
    body: body ?? new ReadableStream({ pull(c) { read += 1024; c.enqueue(new Uint8Array(1024)); } }),
    duplex: 'half',
  } as RequestInit);
  assert.equal(await signedBody(hook('sha256=x'), undefined), undefined);
  assert.ok(read <= 1024, `${read} Bytes gelesen`);
  assert.equal(await signedBody(hook('sha256=x'), 'geheim', 10_000), undefined);
  assert.ok(read < 20_000, `${read} Bytes gelesen`);
  const body = '{"name":"Zürich"}';
  const good = `sha256=${createHmac('sha256', 'geheim').update(body).digest('hex')}`;
  assert.equal(await signedBody(hook(good, body), 'geheim'), body);
  assert.equal(await signedBody(hook(good, `${body} `), 'geheim'), undefined);
});

test('Webhook: zu gross angekündigt wird nicht gelesen, wer nichts mehr schickt, fliegt hinaus', async () => {
  let read = 0;
  const hook = (headers: Record<string, string>, pull: (c: ReadableStreamDefaultController) => void) => new Request('https://shipli.example.com/api/github/webhook', {
    method: 'POST', headers: { 'x-hub-signature-256': 'sha256=x', ...headers }, body: new ReadableStream({ pull }), duplex: 'half',
  } as RequestInit);
  assert.equal(await signedBody(hook({ 'content-length': '10001' }, (c) => { read += 1024; c.enqueue(new Uint8Array(1024)); }), 'geheim', 10_000), undefined);
  assert.ok(read <= 1024, `${read} Bytes gelesen`);
  // ein Stück, dann Stille
  const start = Date.now();
  assert.equal(await signedBody(hook({}, (c) => (read++ < 5000 ? c.enqueue(new Uint8Array(1)) : new Promise<void>(() => {})) as void), 'geheim', 10_000, 100), undefined);
  assert.ok(Date.now() - start < 5000);
});

test('App-JWT ist mit dem privaten Schlüssel signiert und kurz gültig', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwt = appJwt({ app_id: 42, pem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString() }, 1_000_000);
  const [head, body, sig] = jwt.split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${head}.${body}`).verify(publicKey, Buffer.from(sig, 'base64url')));
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  assert.deepEqual(claims, { iat: 999_940, exp: 1_000_540, iss: 42 });
});

test('Manifest: private App pro User, schreibt nur Commit-Status, Rückweg über /api/github/setup', () => {
  const m = manifest('https://shipli.example.com', 'x'.repeat(20));
  assert.equal(m.public, false);
  assert.equal(m.request_oauth_on_install, true);
  assert.deepEqual(m.default_permissions, { contents: 'read', metadata: 'read', statuses: 'write' });
  assert.equal(m.hook_attributes.url, 'https://shipli.example.com/api/github/webhook');
  assert.equal(m.redirect_url, 'https://shipli.example.com/api/github/setup');
  assert.deepEqual(m.callback_urls, ['https://shipli.example.com/api/github/setup']);
  // mit request_oauth_on_install verboten
  assert.ok(!('setup_url' in m));
  // GitHub erlaubt höchstens 34 Zeichen, auch beim längsten Usernamen bleibt der Zufallsteil ganz
  assert.match(m.name, /^Shipli-x{20}-[0-9a-f]{6}$/);
  assert.ok(m.name.length <= 34);
  assert.notEqual(manifest('https://a.ch', 'nino').name, manifest('https://a.ch', 'nino').name);
});

test('GitHub App: erstellen, installieren, Repos lesen; eine fremde Installation wird nicht übernommen', db, async (t) => {
  const user = (await userBySession(await acceptInvite(await createInvite(`g${suffix}-a@example.com`, `g${suffix}-a`), 'langes-passwort')))!;
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const appId = 2_000_000 + randomBytes(3).readUIntBE(0, 3);
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input));
    asked.push(`${init?.method ?? 'GET'} ${pathname}`);
    if (pathname === '/app-manifests/ein%2Fcode/conversions') return Response.json({ id: appId, slug: 'x', pem, webhook_secret: 'geheim', html_url: 'https://github.com/apps/x' });
    if (pathname === '/app/installations/7') return Response.json({});
    if (pathname === '/app/installations/7/access_tokens') return Response.json({ token: 'kurz' });
    if (pathname === '/installation/repositories') {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer kurz');
      const n = searchParams.get('page') === '1' ? 100 : 1;
      return Response.json({ repositories: Array.from({ length: n }, (_, i) => ({ full_name: `z/${n}-${i}`, html_url: '', private: true, default_branch: 'main' })) });
    }
    return new Response(null, { status: 404 });
  });

  await assert.rejects(linkInstallation(user.id, 7), /Zuerst die GitHub App erstellen/);
  await convertManifest(user.id, 'ein/code');
  await assert.rejects(listRepos((await githubApp(user.id))!), /noch nicht installiert/);
  // die Nummer steht in der URL und lässt sich fälschen: GitHub kennt 8 bei dieser App nicht
  await assert.rejects(linkInstallation(user.id, 8), /gehört nicht zu deiner GitHub App/);
  assert.equal((await githubApp(user.id))!.installation_id, null);
  await linkInstallation(user.id, 7);
  const app = (await githubAppById(appId))!;
  assert.deepEqual([app.user_id, app.installation_id, app.webhook_secret, app.pem], [user.id, 7, 'geheim', pem]);
  assert.equal((await listRepos(app)).length, 101, 'alle Seiten, nicht nur die erste');
  assert.ok(asked.includes('POST /app/installations/7/access_tokens'));

  // eine neue App ersetzt die alte, deren Installation gilt nicht für sie
  await convertManifest(user.id, 'ein/code');
  assert.equal((await githubApp(user.id))!.installation_id, null);
});

test('Commit-Status: nur mit dem Recht dazu, gefragt bei jedem Mal; der Token für den Build darf nie schreiben', db, async (t) => {
  const user = (await userBySession(await acceptInvite(await createInvite(`g${suffix}-b@example.com`, `g${suffix}-b`), 'langes-passwort')))!;
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const appId = 2_000_000 + randomBytes(3).readUIntBE(0, 3);
  let permissions: Record<string, string> = { contents: 'read', metadata: 'read' };
  const tokens: unknown[] = [];
  const statuses: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const { pathname } = new URL(String(input));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (pathname === '/app-manifests/code/conversions') return Response.json({ id: appId, slug: 'x', pem, webhook_secret: 'geheim', html_url: 'https://github.com/apps/x' });
    if (pathname === '/app/installations/7') return Response.json({ permissions });
    if (pathname === '/app/installations/7/access_tokens') {
      tokens.push(body);
      return Response.json({ token: body ? 'liest' : 'alles', permissions: body?.permissions ?? permissions });
    }
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer alles');
    statuses.push([init?.method, pathname, body]);
    return Response.json({}, { status: 201 });
  });
  const app = async () => (await githubApp(user.id))!;
  const status = { state: 'success', context: 'shipli/a/b', description: 'ok', target_url: 'https://shipli.example.com/projects/1' } as const;
  const set = async () => setCommitStatus(await app(), 'z/r', 'a'.repeat(40), status);

  await convertManifest(user.id, 'code');
  await linkInstallation(user.id, 7);
  await set();
  assert.deepEqual([(await app()).statuses, statuses], [false, []], 'eine App von früher');

  permissions = { ...permissions, statuses: 'write' };
  await set();
  assert.deepEqual([(await app()).statuses, statuses], [true, [['POST', `/repos/z/r/statuses/${'a'.repeat(40)}`, status]]], 'ohne Webhook bemerkt');

  tokens.length = 0;
  assert.equal(await cloneToken(await app()), 'liest');
  assert.deepEqual(tokens, [{ permissions: { contents: 'read' } }]);
  assert.equal((await app()).statuses, true, 'die Antwort auf den engen Token sagt nichts über die App');

  permissions = { contents: 'read', metadata: 'read', statuses: 'read' };
  await set();
  assert.deepEqual([(await app()).statuses, statuses.length], [false, 1], 'wieder entzogen');

  permissions = { contents: 'read', metadata: 'read', statuses: 'write' };
  await linkInstallation(user.id, 7);
  assert.equal((await app()).statuses, true, 'eine neue App hat es gleich');
  await convertManifest(user.id, 'code');
  assert.equal((await app()).statuses, false);
});
