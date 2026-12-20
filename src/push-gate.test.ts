import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { connect, createServer as createTcp, type AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PUSH_GATE, readGateLog } from './push-gate.ts';

// Der Wächter läuft wie im Build-Pod als eigener Prozess, dahinter ein nachgebautes zot
const sha = 'a'.repeat(40);
const seen: { method: string; url: string; auth?: string; bytes: number }[] = [];
const zot = createServer((req, res) => {
  const entry = { method: req.method!, url: req.url!, auth: req.headers.authorization, bytes: 0 };
  seen.push(entry);
  req.on('data', (c) => { entry.bytes += c.length; });
  req.on('error', () => {});
  req.on('end', () => res.writeHead(201, { Location: '/v2/nino/blog/blobs/uploads/x' }).end('da'));
});
await new Promise<void>((r) => zot.listen(0, '127.0.0.1', r));
const target = `127.0.0.1:${(zot.address() as AddressInfo).port}`;
const dir = mkdtempSync(join(tmpdir(), 'shipli-gate-'));
writeFileSync(join(dir, 'config.json'), JSON.stringify({ auths: { [target]: { auth: 'Z2VoZWlt' } } }));
const running: (() => void)[] = [];
after(() => {
  for (const stop of running) stop();
  zot.closeAllConnections();
  zot.close();
  rmSync(dir, { recursive: true });
});

async function gate(limit: number) {
  const free = createTcp().listen(0, '127.0.0.1');
  await new Promise((r) => free.once('listening', r));
  const { port } = free.address() as AddressInfo;
  await new Promise((r) => free.close(r));
  const script = PUSH_GATE.replace('/zot/config.json', join(dir, 'config.json')).replace('listen(5000 + i', `listen(${port} + i`);
  const child = spawn(process.execPath, ['-e', script], { env: { ...process.env, TARGETS: target, REPO: 'nino/blog', SHA: sha, LIMIT: String(limit) } });
  running.push(() => child.kill('SIGKILL'));
  let log = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (c) => { log += c; });
  for (let i = 0; ; i++) {
    if (await new Promise((r) => connect(port, '127.0.0.1', () => r(true)).on('error', () => r(false)))) break;
    if (i > 100) throw new Error(`Wächter startet nicht: ${log}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const send = (method: string, path: string, body?: Buffer, chunked = false) => new Promise<number>((resolve) => {
    const req = request({ port, host: '127.0.0.1', method, path, agent: false, headers: body && !chunked ? { 'Content-Length': body.length } : {} }, (res) => {
      res.resume();
      resolve(res.statusCode!);
    });
    req.on('error', () => resolve(0));
    req.end(body);
  });
  // wie der Kubelet am Ende des Builds
  const stop = () => new Promise<string>((r) => { child.once('close', () => r(log)); child.kill('SIGTERM'); });
  return { port, send, stop };
}

test('Wächter: nur das Repo des Projekts und die Tags dieses Deploys, das Passwort setzt er selbst', async () => {
  const g = await gate(1000);
  const blob = `sha256:${'b'.repeat(64)}`;
  for (const [method, path] of [
    ['GET', '/v2/'], ['HEAD', `/v2/nino/blog/blobs/${blob}`], ['POST', '/v2/nino/blog/blobs/uploads/'], ['POST', `/v2/nino/blog/blobs/uploads/?mount=${blob}&from=nino/blog`],
    ['PATCH', '/v2/nino/blog/blobs/uploads/1b-2_c?_state=x'], ['PUT', `/v2/nino/blog/manifests/${sha}`], ['PUT', '/v2/nino/blog/manifests/buildcache'], ['GET', `/v2/nino/blog/manifests/${blob}`],
  ]) assert.equal(await g.send(method, path), 201, `${method} ${path}`);
  assert.equal(seen.at(-1)!.auth, 'Basic Z2VoZWlt');
  const before = seen.length;
  for (const path of [
    '/v2/nino/shop/blobs/uploads/', '/v2/nino/blog2/blobs/uploads/', '/v2/anna/blog/manifests/buildcache', `/v2/nino/blog/manifests/${'c'.repeat(40)}`, '/v2/nino/blog/manifests/latest',
    '/v2/nino/blog/../shop/blobs/uploads/', '/v2/nino/blog/blobs/uploads/../../../shop/manifests/buildcache', '/v2/nino/blog%2f..%2fshop/blobs/uploads/', '/v2/_catalog', '/metrics', '/', '/v2/nino/blog/tags/list',
  ]) assert.equal(await g.send('PUT', path), 403, path);
  assert.equal(seen.length, before, 'nichts davon kommt bei zot an');
  await g.stop();
});

test('Wächter: über der Grenze ist Schluss, mit und ohne angekündigte Länge', async () => {
  const path = '/v2/nino/blog/blobs/uploads/x';
  const g = await gate(1_000_000);
  assert.equal(await g.send('PATCH', path, Buffer.alloc(600_000)), 201);
  const before = seen.length;
  assert.equal(await g.send('PATCH', path, Buffer.alloc(600_000)), 413);
  assert.equal(seen.length, before, 'zu gross angekündigt: kein Byte geht an zot');
  // ohne Länge merkt er es erst unterwegs; zot bekommt höchstens den Rest
  assert.notEqual(await g.send('PATCH', path, Buffer.alloc(5_000_000), true), 201);
  const log = await g.stop();
  assert.ok(readGateLog(log).full);
  assert.ok(seen.slice(before).reduce((n, s) => n + s.bytes, 0) <= 400_000);
  assert.ok(readGateLog(log).bytes >= 600_000, log);
});

test('Wächter: auch ein abgebrochener Upload zählt', async () => {
  const g = await gate(10_000_000);
  await new Promise<void>((resolve) => {
    const s = connect(g.port, '127.0.0.1', () => {
      s.write('PATCH /v2/nino/blog/blobs/uploads/x HTTP/1.1\r\nHost: x\r\nContent-Length: 5000000\r\n\r\n');
      s.write(Buffer.alloc(300_000), () => setTimeout(() => { s.destroy(); resolve(); }, 300));
    });
    s.on('error', () => {});
  });
  assert.equal(readGateLog(await g.stop()).bytes, 300_000);
});

test('Log des Wächters: die letzte, grösste Zahl gilt', () => {
  assert.deepEqual(readGateLog(''), { bytes: 0, full: false });
  assert.deepEqual(readGateLog('gesendet 10\ngesendet 25\nvoll\n'), { bytes: 25, full: true });
});
