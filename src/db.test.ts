import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { openDb } from './db.ts';

const url = process.env.DATABASE_URL!;
const db = { skip: !url && 'DATABASE_URL fehlt' };

test('Fällt der Server der Primary hart aus, hängen Abfragen nicht: Verbindung weg, die nächste nimmt eine neue', db, async () => {
  // Attrappe: Verbindungen von vor dem Ausfall bleiben offen, aber nichts kommt mehr an; neue erreichen die neue Primary
  const before = new Set<Socket>();
  const sockets: Socket[] = [];
  const target = new URL(url);
  const [host, port] = [target.hostname, Number(target.port || 5432)];
  let down = false;
  const proxy = createServer((client) => {
    const server = connect(port, host);
    sockets.push(client, server);
    if (!down) before.add(client);
    const dead = () => down && before.has(client);
    client.on('data', (d) => { if (!dead()) server.write(d); });
    server.on('data', (d) => { if (!dead()) client.write(d); });
    for (const [x, y] of [[client, server], [server, client]]) { x.on('error', () => {}); x.on('close', () => y.destroy()); }
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  target.port = String((proxy.address() as AddressInfo).port);
  const sql = openDb(target.href, 1);
  try {
    // mehrere Verbindungen im Vorrat, wie im Betrieb
    await Promise.all([1, 2, 3].map(() => sql`SELECT pg_sleep(0.2)`));
    down = true;
    const start = Date.now();
    // was gleich eine neue Verbindung bekommt, klappt; was auf einer toten landet, gibt auf
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => sql`SELECT 1`));
    const failed = results.flatMap((r) => (r.status === 'rejected' ? [r.reason.code] : []));
    assert.ok(failed.length && failed.every((c) => c === 'QUERY_TIMEOUT'), String(failed));
    assert.ok(Date.now() - start < 10_000, `${Date.now() - start} ms`);
    assert.equal((await sql`SELECT 1 AS n`)[0].n, 1, 'danach geht es wieder');
  } finally {
    await sql.end({ timeout: 0 });
    for (const s of sockets) s.destroy();
    proxy.close();
  }
});

test('Langsam ist nicht tot: eine zu lange Abfrage bricht Postgres ab, die Verbindung bleibt; ohne Grenze läuft sie durch', db, async () => {
  const [short, free] = [openDb(url, 1), openDb(url, 0)];
  try {
    const pid = async () => (await short<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
    const first = await pid();
    await assert.rejects(short`SELECT pg_sleep(5)`, { code: 'QUERY_TIMEOUT' });
    assert.equal(await pid(), first);
    await free`SELECT pg_sleep(1.5)`;
  } finally {
    await Promise.all([short.end({ timeout: 0 }), free.end({ timeout: 0 })]);
  }
});
