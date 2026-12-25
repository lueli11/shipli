import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { appJwt, manifest, signedBody, verifySignature } from './github.ts';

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

test('Manifest: private App pro User, nur Leserechte, Rückweg über /api/github/setup', () => {
  const m = manifest('https://shipli.example.com', 'x'.repeat(20));
  assert.equal(m.public, false);
  assert.equal(m.request_oauth_on_install, true);
  assert.deepEqual(m.default_permissions, { contents: 'read', metadata: 'read' });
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
