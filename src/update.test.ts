import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { acceptInvite, createInvite, enableSecondFactor, userBySession, type User } from './auth.ts';
import { sql } from './db.ts';
import { newTotpSecret, totp } from './totp.ts';
import { setAutoUpdate, startUpdate, updateState } from './update.ts';

// Aufträge und Einstellungen gibt es nur einmal pro Shipli. Nur diese Datei ändert sie in der gemeinsamen Datenbank
const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
const KEYS = ['updater', 'auto-update'];
const newest = async () => ({ tag: 'v0.5.2', url: 'x', small: true });
let admin: User;
let saved: { key: string; value: never }[] = [];
let last = 0;
before(async () => {
  if (!process.env.DATABASE_URL) return;
  const user = async (tag: string, isAdmin: boolean) => (await userBySession(await acceptInvite(await createInvite(`w${suffix}-${tag}@example.com`, `w${suffix}-${tag}`, isAdmin), 'langes-passwort')))!;
  admin = await user('chef', true);
  saved = await sql`SELECT key, value FROM settings WHERE key = ANY(${KEYS})`;
  [{ last }] = await sql<{ last: number }[]>`SELECT coalesce(max(id), 0) AS last FROM updates`;
  await sql`DELETE FROM settings WHERE key = ANY(${KEYS})`;
});
after(async () => {
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM updates WHERE id > ${last}`;
  await sql`DELETE FROM settings WHERE key = ANY(${KEYS})`;
  for (const s of saved) await sql`INSERT INTO settings ${sql({ key: s.key, value: sql.json(s.value) })}`;
  await sql`DELETE FROM users WHERE name LIKE ${`w${suffix}-%`}`;
  await sql`DELETE FROM invites WHERE name LIKE ${`w${suffix}-%`}`;
  await sql.end();
});
const seen = (ago: string) => sql`INSERT INTO settings (key, value) VALUES ('updater', to_jsonb(now() - ${ago}::interval)) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
const count = async () => (await sql`SELECT count(*)::int AS n FROM updates WHERE id > ${last}`)[0].n;

test('ein Auftrag braucht Admin, Passwort, ein neueres Release und einen Rechner, der sich meldet', db, async () => {
  await assert.rejects(startUpdate({ ...admin, is_admin: false }, 'langes-passwort', '', newest), /Nur Admins/);
  await seen('1 minute');
  await assert.rejects(startUpdate(admin, 'falsch', '', newest), /Passwort ist falsch/);
  await assert.rejects(startUpdate(admin, 'langes-passwort', '', async () => undefined), /keine neuere Version/);
  await seen('6 minutes');
  assert.equal((await updateState()).ready, false);
  await assert.rejects(startUpdate(admin, 'langes-passwort', '', newest), /meldet sich nicht/);
  assert.equal(await count(), 0);

  await seen('1 minute');
  const clicks = await Promise.allSettled([startUpdate(admin, 'langes-passwort', '', newest), startUpdate(admin, 'langes-passwort', '', newest)]);
  assert.deepEqual(clicks.map((c) => c.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(await count(), 1);
  const { run } = await updateState();
  // Version und Image wählt der Rechner mit dem Installer
  assert.deepEqual([run!.status, run!.version, run!.automatic, run!.stalled], ['waiting', null, false, false]);
});

test('mit zweitem Faktor verlangt ein Update auch den Code', db, async () => {
  const session = await acceptInvite(await createInvite(`w${suffix}-zwei@example.com`, `w${suffix}-zwei`, true), 'langes-passwort');
  const user = (await userBySession(session))!;
  const secret = newTotpSecret();
  const [code] = await enableSecondFactor(user, 'langes-passwort', secret, totp(secret, Math.floor(Date.now() / 30_000)), session);
  await assert.rejects(startUpdate(user, 'langes-passwort', '', newest), /Gib den Code/);
  await assert.rejects(startUpdate(user, 'langes-passwort', '000000', newest), /Code ist falsch/);
  // der Code stimmt: weiter kommt erst die nächste Prüfung
  await assert.rejects(startUpdate(user, 'langes-passwort', code, async () => undefined), /keine neuere Version/);
});

test('automatisch ist am Anfang aus, nur Admins stellen es um', db, async () => {
  assert.equal((await updateState()).auto, false);
  await assert.rejects(setAutoUpdate({ ...admin, is_admin: false }, true), /Nur Admins/);
  await setAutoUpdate(admin, true);
  assert.equal((await updateState()).auto, true);
  await setAutoUpdate(admin, false);
  assert.equal((await updateState()).auto, false);
});
