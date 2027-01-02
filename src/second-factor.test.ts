import { test, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import { isSealed, seal, totpAt, unseal } from './crypt.ts';
import { newTotpSecret, totp } from './totp.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const name = `f${randomBytes(3).toString('hex')}`;
// eigenes Schema: die Pflicht gilt für alle Admins und meldete sonst die aus den Tests nebenher ab
if (process.env.DATABASE_URL) {
  const url = new URL(process.env.DATABASE_URL);
  url.searchParams.set('search_path', name);
  process.env.DATABASE_URL = url.href;
}
process.env.SHIPLI_DATA_KEY = 'schluessel';
const { sql } = await import('./db.ts');
const { acceptInvite, changePassword, checkPassword, createApiToken, createFirstAdmin, createInvite, createPasswordReset, createSession, disableSecondFactor, enableSecondFactor, finishLogin, login, newRecoveryCodes, pendingLogin, register, removeSecondFactor, resetPassword, secondFactor, setAdminSecondFactor, setRegistration, setupAtLogin, userByApiToken, userBySession } = await import('./auth.ts');
const { deleteAccount, deleteUser, removeUserSecondFactor } = await import('./projects.ts');
if (process.env.DATABASE_URL) {
  await sql`CREATE SCHEMA ${sql(name)}`;
  await sql.file('db/schema.sql');
}
after(async () => {
  if (!process.env.DATABASE_URL) return;
  await sql`DROP SCHEMA IF EXISTS ${sql(name)} CASCADE`;
  await sql.end();
});

const PASSWORD = 'langes-passwort';
// die Uhr steht: sonst wechselt der Code ab und zu genau zwischen zwei Zeilen
mock.timers.enable({ apis: ['Date'], now: Date.now() });
/** Code aus der App. Jeder gilt nur einmal, darum nimmt jeder Test einen anderen Zeitschritt (-1, 0, 1), aufsteigend. */
const app = (secret: string, step = 0) => totp(secret, Math.floor(Date.now() / 30_000) + step);

async function account(tag: string, admin = false) {
  const session = await acceptInvite(await createInvite(`${tag}@example.com`, tag, admin), PASSWORD);
  return { session, user: (await userBySession(session))! };
}

/** Mit eingeschaltetem zweitem Faktor; der Code dafür ist der von vor 30 Sekunden, die Tests haben noch zwei. */
async function protectedAccount(tag: string, admin = false) {
  const { session, user } = await account(tag, admin);
  const secret = newTotpSecret();
  const codes = await enableSecondFactor(user, PASSWORD, secret, app(secret, -1), session);
  return { session, user, secret, codes };
}

const wrong = (secret: string) => String((Number(app(secret)) + 500_000) % 1_000_000).padStart(6, '0');

test('Einschalten: erst mit Passwort und gültigem Code, das Geheimnis verschlüsselt, andere Geräte abgemeldet', db, async () => {
  const { session, user } = await account('ein');
  const other = (await login(user.email, PASSWORD))!;
  const token = `Bearer ${await createApiToken(user.id, 'agent')}`;
  const secret = newTotpSecret();
  await assert.rejects(enableSecondFactor(user, 'falsches-passwort', secret, app(secret), session), /Passwort ist falsch/);
  await assert.rejects(enableSecondFactor(user, PASSWORD, secret, wrong(secret), session), /passt nicht/);
  await assert.rejects(enableSecondFactor(user, PASSWORD, 'KURZ', '123456', session), /passt nicht/);
  assert.deepEqual(await secondFactor(user.id), { on: false, codes: 0 });
  assert.ok(await userBySession(other), 'bis dahin ändert sich nichts');

  const codes = await enableSecondFactor(user, PASSWORD, secret, app(secret), session);
  assert.equal(new Set(codes).size, 10);
  assert.ok(codes.every((c) => /^([a-z2-7]{4}-){3}[a-z2-7]{4}$/.test(c)));
  assert.deepEqual(await secondFactor(user.id), { on: true, codes: 10 });
  assert.ok(await userBySession(session), 'das eigene Gerät bleibt angemeldet');
  assert.equal(await userBySession(other), undefined);
  assert.equal(await pendingLogin(other), undefined, 'und kommt auch mit einem Code allein nicht zurück');
  assert.ok(await userByApiToken(token), 'Tokens laufen weiter');

  const [row] = await sql<{ secret: string }[]>`SELECT secret FROM second_factors WHERE user_id = ${user.id}`;
  assert.ok(isSealed(row.secret) && unseal(row.secret, totpAt(user.id)) === secret);
  const hashes = JSON.stringify(await sql`SELECT code_hash FROM recovery_codes WHERE user_id = ${user.id}`).toLowerCase();
  assert.ok(codes.every((c) => !hashes.includes(c) && !hashes.includes(c.replaceAll('-', ''))));
  await assert.rejects(enableSecondFactor(user, PASSWORD, newTotpSecret(), app(secret), session), /passt nicht/);
  const second = newTotpSecret();
  await assert.rejects(enableSecondFactor(user, PASSWORD, second, app(second), session), /schon eingeschaltet/);
});

test('Login: nach dem Passwort gilt noch nichts, erst nach dem Code', db, async () => {
  const { user, secret } = await protectedAccount('login');
  const session = (await login(user.email, PASSWORD))!;
  assert.equal(await userBySession(session), undefined);
  assert.deepEqual({ ...(await pendingLogin(session)) }, { id: user.id, name: 'login', on: true });
  const minutes = async () => (await sql<{ m: number }[]>`SELECT round(extract(epoch FROM max(expires_at) - now()) / 60)::int AS m FROM sessions WHERE user_id = ${user.id} AND NOT second_factor`)[0].m;
  assert.equal(await minutes(), 10);
  await assert.rejects(finishLogin(session, ''), /Gib den Code/);
  await assert.rejects(finishLogin(session, wrong(secret)), /falsch/);
  assert.equal(await userBySession(session), undefined);
  // einrichten geht hier nicht: sonst ersetzte, wer nur das Passwort hat, den zweiten Faktor durch seinen
  const own = newTotpSecret();
  await assert.rejects(setupAtLogin(session, own, app(own)), /schon eingeschaltet/);

  await finishLogin(session, ` ${app(secret).slice(0, 3)} ${app(secret).slice(3)} `);
  assert.equal((await userBySession(session))?.id, user.id);
  assert.equal(await pendingLogin(session), undefined);
});

test('Login: der Zwischenstand läuft ab und endet mit Sperre oder neuem Passwort', db, async () => {
  const { user, secret, codes } = await protectedAccount('ablauf');
  const session = (await login(user.email, PASSWORD))!;
  await sql`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = ${user.id} AND NOT second_factor`;
  await assert.rejects(finishLogin(session, app(secret)), /abgelaufen/);

  const suspended = (await login(user.email, PASSWORD))!;
  await sql`UPDATE users SET suspended_at = now() WHERE id = ${user.id}`;
  await assert.rejects(finishLogin(suspended, codes[0]), /abgelaufen/);
  await sql`UPDATE users SET suspended_at = NULL WHERE id = ${user.id}`;

  const thief = (await login(user.email, PASSWORD))!;
  await changePassword(user, PASSWORD, 'neues-passwort', 'andere-session');
  await assert.rejects(finishLogin(thief, codes[0]), /abgelaufen/);
  await assert.rejects(finishLogin('', codes[0]), /abgelaufen/);
  assert.equal((await secondFactor(user.id)).codes, 10, 'kein Code ging dabei verloren');
});

test('Link für ein neues Passwort: der zweite Faktor bleibt nötig', db, async () => {
  const { user, secret } = await protectedAccount('link');
  const session = await resetPassword(await createPasswordReset(user.id), 'neues-passwort');
  assert.equal(await userBySession(session), undefined);
  await finishLogin(session, app(secret));
  assert.ok(await userBySession(session));
});

test('ein Code gilt nur einmal, auch gleichzeitig, und danach auch kein älterer', db, async () => {
  const { user, secret } = await protectedAccount('einmal');
  const sessions = await Promise.all([1, 2, 3].map(() => login(user.email, PASSWORD)));
  const code = app(secret);
  const results = await Promise.allSettled(sessions.map((s) => finishLogin(s!, code)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await Promise.all(sessions.map((s) => userBySession(s!)))).filter(Boolean).length, 1);
  await assert.rejects(checkPassword(user, PASSWORD, code), /schon benutzt/);
  await assert.rejects(checkPassword(user, PASSWORD, app(secret, -1)), /schon benutzt/);
  await checkPassword(user, PASSWORD, app(secret, 1));
});

test('Wiederherstellungscode: jeder einmal, auch gleichzeitig; neue ersetzen die alten', db, async () => {
  const { user, secret, codes } = await protectedAccount('wieder');
  const sessions = await Promise.all([1, 2, 3].map(() => login(user.email, PASSWORD)));
  const results = await Promise.allSettled(sessions.map((s) => finishLogin(s!, codes[0].toUpperCase())));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await secondFactor(user.id)).codes, 9);

  await assert.rejects(newRecoveryCodes(user, PASSWORD, codes[0]), /schon benutzt/);
  const fresh = await newRecoveryCodes(user, PASSWORD, codes[1]);
  assert.deepEqual(await secondFactor(user.id), { on: true, codes: 10 });
  await sql`DELETE FROM login_failures WHERE key = ${`code:${user.id}`}`;
  await assert.rejects(checkPassword(user, PASSWORD, codes[2]), /falsch/);
  await checkPassword(user, PASSWORD, fresh[0].replaceAll('-', ''));
  await checkPassword(user, PASSWORD, app(secret));
  // der Code eines anderen Users
  const other = await protectedAccount('wieder-b');
  await assert.rejects(checkPassword(other.user, PASSWORD, fresh[1]), /falsch/);
});

test('Sperre: fünf falsche Codes, auch gleichzeitig und über mehrere Logins, dann auch der richtige nicht', db, async () => {
  const { user, secret } = await protectedAccount('sperre');
  const sessions = await Promise.all([1, 2, 3, 4].map(() => login(user.email, PASSWORD)));
  const tried = await Promise.allSettled(Array.from({ length: 30 }, (_, i) => finishLogin(sessions[i % 4]!, wrong(secret))));
  assert.ok(tried.filter((r) => r.status === 'rejected' && /falsch/.test(r.reason.message)).length <= 5);
  for (let i = 0; i < 5; i++) await finishLogin(sessions[0]!, wrong(secret)).catch(() => {});
  await assert.rejects(finishLogin(sessions[0]!, app(secret)), /Zu viele/);
  // das Passwort lässt sich trotzdem ändern, und wer es kannte, ist draussen
  await changePassword(user, PASSWORD, 'neues-passwort', 'andere-session');
  assert.equal(await login(user.email, PASSWORD), undefined);
  // nach 15 Minuten geht es wieder
  await sql`UPDATE login_failures SET at = at - interval '16 minutes' WHERE key = ${`code:${user.id}`}`;
  const later = (await login(user.email, 'neues-passwort'))!;
  await finishLogin(later, app(secret));
});

test('Ausschalten und heikle Aktionen verlangen auch den Code', db, async () => {
  const { session, user, secret, codes } = await protectedAccount('aus');
  await assert.rejects(disableSecondFactor(user, 'falsches-passwort', app(secret)), /Passwort ist falsch/);
  await assert.rejects(disableSecondFactor(user, PASSWORD, ''), /Gib den Code/);
  await assert.rejects(deleteAccount(user, PASSWORD, user.name), /Gib den Code/);
  await assert.rejects(newRecoveryCodes(user, PASSWORD, ''), /Gib den Code/);
  await disableSecondFactor(user, PASSWORD, app(secret));
  assert.deepEqual(await secondFactor(user.id), { on: false, codes: 0 });
  assert.ok(await userBySession(session));
  assert.ok(await userBySession((await login(user.email, PASSWORD))!), 'das Passwort reicht wieder');
  await checkPassword(user, PASSWORD, codes[0]);

  // ein Gerät, das den alten zweiten Faktor bestanden hat, kommt mit dem neuen nicht einfach so durch
  const second = newTotpSecret();
  const other = (await login(user.email, PASSWORD))!;
  await sql`UPDATE sessions SET second_factor = true WHERE token_hash = ${createHash('sha256').update(other).digest('hex')}`;
  await enableSecondFactor(user, PASSWORD, second, app(second), session);
  assert.ok(await userBySession(session));
  assert.equal(await userBySession(other), undefined);
});

test('Admin entfernt ihn bei einem anderen, mit Passwort und eigenem Code; alle Geräte abgemeldet', db, async () => {
  const [admin, u] = [await protectedAccount('chef', true), await protectedAccount('gast')];
  await assert.rejects(removeUserSecondFactor(u.user, admin.user.id, PASSWORD, app(u.secret)), /nur ein Admin/);
  await assert.rejects(removeUserSecondFactor(admin.user, admin.user.id, PASSWORD, app(admin.secret)), /eigenes Konto/);
  await assert.rejects(removeUserSecondFactor(admin.user, u.user.id, PASSWORD), /Gib den Code/);
  await assert.rejects(deleteUser(admin.user, u.user.id, PASSWORD, 'gast'), /Gib den Code/);
  assert.ok((await secondFactor(u.user.id)).on);
  await removeUserSecondFactor(admin.user, u.user.id, PASSWORD, app(admin.secret));
  assert.equal(await userBySession(u.session), undefined);
  assert.ok(await userBySession((await login(u.user.email, PASSWORD))!));
});

test('Pflicht für Admins: sperrt niemanden aus, und niemand kommt daran vorbei', db, async () => {
  await sql`DELETE FROM users`;
  await createFirstAdmin('erster@example.com', 'erster', PASSWORD);
  const session = (await login('erster@example.com', PASSWORD))!;
  const first = (await userBySession(session))!;
  await assert.rejects(setAdminSecondFactor(first, true), /zuerst/);
  const secret = newTotpSecret();
  await enableSecondFactor(first, PASSWORD, secret, app(secret, -1), session);
  const [second, user] = [await account('zweiter', true), await account('normal')];
  await setAdminSecondFactor(first, true);
  try {
    assert.ok(await userBySession(session));
    assert.ok(await userBySession(user.session), 'normale User betrifft es nicht');
    assert.equal(await userBySession(second.session), undefined);
    await assert.rejects(disableSecondFactor(first, PASSWORD, app(secret)), /Pflicht/);

    // alle Wege: Login, Link für ein neues Passwort, Einladung als Admin
    const paths = [(await login(second.user.email, PASSWORD))!, await resetPassword(await createPasswordReset(second.user.id), PASSWORD), await acceptInvite(await createInvite('dritter@example.com', 'dritter', true), PASSWORD)];
    for (const s of paths) assert.equal(await userBySession(s), undefined);
    assert.equal(await pendingLogin(paths[0]), undefined, 'das neue Passwort beendet auch angefangene Logins');
    for (const s of paths.slice(1)) {
      assert.equal((await pendingLogin(s))?.on, false);
      await assert.rejects(finishLogin(s, '123456'), /falsch/, 'ohne zweiten Faktor ist jeder Code falsch');
      const own = newTotpSecret();
      await assert.rejects(setupAtLogin(s, own, wrong(own)), /passt nicht/);
      assert.equal((await setupAtLogin(s, own, app(own))).length, 10);
      assert.ok((await userBySession(s))?.is_admin);
    }

    // entfernt beim einzigen Admin: er richtet ihn neu ein, statt draussen zu stehen
    const out = execFileSync(process.execPath, ['scripts/remove-second-factor.ts', ' Erster@example.com'], { encoding: 'utf8', env: process.env });
    assert.match(out, /removed/);
    assert.equal(await userBySession(session), undefined);
    const again = (await login(first.email, PASSWORD))!;
    assert.equal(await userBySession(again), undefined);
    const fresh = newTotpSecret();
    await setupAtLogin(again, fresh, app(fresh));
    assert.ok(await userBySession(again));
  } finally {
    await setAdminSecondFactor(first, false);
  }
  await removeSecondFactor(second.user.id);
  assert.ok(await userBySession((await login(second.user.email, PASSWORD))!), 'ohne Pflicht reicht das Passwort');
});

test('Registrierung ohne Einladung: das neue Konto ist sofort drin', db, async () => {
  await setRegistration('open', false);
  const done = await register({ email: 'offen@example.com', name: 'offen', password: PASSWORD });
  assert.ok('session' in done && await userBySession(done.session));
});

// v0.4.6 kennt den zweiten Faktor nicht: nach einem Rollback entstehen Sessions nur mit dem Passwort, 30 Tage gültig
test('Session von einem älteren Shipli gilt nicht, wenn ein zweiter Faktor nötig ist', db, async () => {
  const { user } = await protectedAccount('rollback');
  const token = await createSession(user.id);
  await sql`UPDATE sessions SET expires_at = now() + interval '30 days' WHERE token_hash = ${createHash('sha256').update(token).digest('hex')}`;
  assert.equal(await userBySession(token), undefined);
  assert.equal(await pendingLogin(token), undefined);
});

test('Skript: unbekannte E-Mail und ohne Argument ein Fehler, ohne zweiten Faktor kein Absturz', db, async () => {
  const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/remove-second-factor.ts', ...args], { encoding: 'utf8', stdio: 'pipe', env: process.env });
  assert.throws(() => run(), /Usage/);
  assert.throws(() => run('niemand@example.com'), /No account/);
  const { user } = await account('skript');
  assert.match(run(user.email), /has no second factor/);
});

test('seal.ts kennt das Geheimnis: im Klartext gespeicherte werden verschlüsselt, und mit open zurück', db, async () => {
  const { user, secret } = await protectedAccount('seal');
  await sql`UPDATE second_factors SET secret = ${secret} WHERE user_id = ${user.id}`;
  const run = (...args: string[]) => execFileSync(process.execPath, ['scripts/seal.ts', ...args], { env: process.env });
  const stored = async () => (await sql<{ secret: string }[]>`SELECT secret FROM second_factors WHERE user_id = ${user.id}`)[0].secret;
  run();
  assert.ok(isSealed(await stored()) && unseal(await stored(), totpAt(user.id)) === secret);
  await checkPassword(user, PASSWORD, app(secret));
  run('open');
  assert.equal(await stored(), secret);
  // in die Zeile eines anderen kopiert, lässt es sich nicht öffnen
  assert.throws(() => unseal(seal(secret, totpAt(user.id)), totpAt(user.id + 1)), /entschlüsseln/);
});

// Jeder Weg zu einer Session kommt an createSession vorbei, und ob sie gilt, entscheidet nur userBySession
test('Sessions entstehen und gelten nur an einer Stelle', () => {
  const sources = globSync(['src/*.ts', 'app/**/*.{ts,tsx}', 'scripts/*.ts'], { exclude: ['src/*.test.ts'] }).map((file) => readFileSync(file, 'utf8')).join('\n');
  assert.equal(sources.match(/INSERT INTO sessions/g)?.length, 1);
  assert.equal(sources.match(/UPDATE sessions/g)?.length, 1);
  assert.equal(sources.match(/(FROM|JOIN) sessions s (JOIN|WHERE)/g)?.length, 2, 'userBySession and pendingLogin');
});
