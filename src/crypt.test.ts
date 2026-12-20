import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { envAt, isSealed, seal, unseal } from './crypt.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const name = `k${randomBytes(3).toString('hex')}`;
// eigenes Schema: scripts/seal.ts wandelt alle Zeilen um, auch die der Tests, die gerade nebenher laufen
if (process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set('search_path', name);
  process.env.DATABASE_URL = url.href;
}
const { sql } = await import('./db.ts');
const { acceptInvite, createInvite, userBySession } = await import('./auth.ts');
const { githubApp, githubAppById } = await import('./github.ts');
const { createProject, setEnv } = await import('./projects.ts');

const before = process.env.SHIPLI_DATA_KEY;
after(async () => {
  if (before === undefined) delete process.env.SHIPLI_DATA_KEY; else process.env.SHIPLI_DATA_KEY = before;
  if (!process.env.DATABASE_URL) return;
  await sql`DROP SCHEMA IF EXISTS ${sql(name)} CASCADE`;
  await sql.end();
});

test('Verschlüsselte Werte: nur mit dem Schlüssel und nur an ihrer Stelle lesbar', () => {
  delete process.env.SHIPLI_DATA_KEY;
  assert.equal(seal('wert', 'a'), 'wert'); // ohne Schlüssel wie bisher
  process.env.SHIPLI_DATA_KEY = 'schluessel';
  for (const value of ['', 'wert', 'Zürich 🔑\nzweite Zeile', 'x'.repeat(32_768)]) {
    const sealed = seal(value, 'a');
    assert.ok(isSealed(sealed) && (value.length < 4 || !sealed.includes(value)));
    assert.notEqual(sealed, seal(value, 'a'), 'gleiche Werte sehen nicht gleich aus');
    assert.equal(unseal(sealed, 'a'), value);
    // in die Zeile eines anderen Projekts kopiert
    assert.throws(() => unseal(sealed, 'b'), /entschlüsseln/);
  }
  assert.equal(unseal('von früher', 'a'), 'von früher');
  const sealed = seal('wert', 'a');
  const raw = Buffer.from(sealed.slice('shipli-enc-v1:'.length), 'base64');
  raw[14] ^= 1;
  assert.throws(() => unseal(`shipli-enc-v1:${raw.toString('base64')}`, 'a'), /entschlüsseln/);
  for (const key of ['falsch', undefined]) {
    if (key) process.env.SHIPLI_DATA_KEY = key; else delete process.env.SHIPLI_DATA_KEY;
    assert.throws(() => unseal(sealed, 'a'), /SHIPLI_DATA_KEY/);
  }
});

test('Datenbank: Variablen und GitHub-Schlüssel verschlüsselt, alte Werte nach scripts/seal.ts auch, und zurück', db, async () => {
  process.env.SHIPLI_DATA_KEY = 'schluessel';
  await sql`CREATE SCHEMA ${sql(name)}`;
  await sql.file('db/schema.sql');
  const u = (await userBySession(await acceptInvite(await createInvite(`${name}@example.com`, name), 'langes-passwort')))!;
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const appId = randomBytes(4).readUInt32BE();
  await setEnv(u.id, id, 'NEU', 'geheim-neu');
  await sql`INSERT INTO project_env (project_id, key, value) VALUES (${id}, 'ALT', 'geheim-alt')`;
  await sql`INSERT INTO github_apps (user_id, app_id, slug, html_url, pem, webhook_secret) VALUES (${u.id}, ${appId}, 'x', 'x', 'geheim-pem', 'geheim-hook')`;
  const stored = async () => {
    const env = await sql<{ key: string; value: string }[]>`SELECT key, value FROM project_env WHERE project_id = ${id} ORDER BY key`;
    const [g] = await sql<{ pem: string; webhook_secret: string }[]>`SELECT pem, webhook_secret FROM github_apps WHERE user_id = ${u.id}`;
    return { env, all: [...env.map((e) => e.value), g.pem, g.webhook_secret] };
  };
  const run = (arg: string[], key = 'schluessel') => execFileSync(process.execPath, ['scripts/seal.ts', ...arg], { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, SHIPLI_DATA_KEY: key } });
  const check = async () => {
    const { env } = await stored();
    assert.deepEqual(env.map((e) => unseal(e.value, envAt(id, e.key))), ['geheim-alt', 'geheim-neu']);
    for (const app of [await githubApp(u.id), await githubAppById(appId)]) assert.deepEqual([app!.pem, app!.webhook_secret], ['geheim-pem', 'geheim-hook']);
  };
  assert.deepEqual((await stored()).all.map(isSealed), [false, true, false, false]);
  await check();
  run([]);
  assert.ok((await stored()).all.every(isSealed));
  await check();
  // nochmals ändert nichts, ein falscher Schlüssel bricht ab, statt doppelt zu verschlüsseln
  const same = await stored();
  run([]);
  assert.throws(() => run([], 'falsch'));
  assert.deepEqual(await stored(), same);
  run(['open']);
  assert.ok((await stored()).all.every((v) => v.startsWith('geheim-')));
  await check();
});
