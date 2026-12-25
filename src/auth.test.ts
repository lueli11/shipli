import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { acceptInvite, changePassword, checkPassword, clientIp, createApiToken, createFirstAdmin, createInvite, getRegistration, hashPassword, inviteByToken, login, register, setRegistration, userByApiToken, userBySession, verifyPassword } from './auth.ts';
import { concurrentBuilds, createProject, deploysAhead, failStaleDeploys, getDeployment, getProject, listProjects, startDeploy, startDeploysForPush, startPending } from './projects.ts';
import { sql } from './db.ts';

const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
after(async () => {
  await sql`DELETE FROM users WHERE name LIKE ${'t' + suffix + '%'}`;
  await sql`DELETE FROM invites WHERE name LIKE ${'t' + suffix + '%'}`;
  await sql`DELETE FROM deleted_names WHERE name LIKE ${'t' + suffix + '%'}`;
  await sql`DELETE FROM login_failures WHERE key LIKE ${'%t' + suffix + '%'} OR key LIKE 'ip:203.0.113.%'`;
  await sql.end();
});

async function newUser(tag: string) {
  const name = `t${suffix}-${tag}`;
  const session = await acceptInvite(await createInvite(`${name}@example.com`, name), 'langes-passwort');
  return (await userBySession(session))!;
}

test('Erster Admin nur, solange es keinen User gibt', db, async () => {
  await newUser('vorher');
  assert.equal(await createFirstAdmin(`t${suffix}-admin@example.com`, `t${suffix}-admin`, 'start-passwort'), false);
  assert.equal((await sql`SELECT 1 FROM users WHERE name = ${`t${suffix}-admin`}`).length, 0);
});

// Neuinstallation: beide Replikas starten gleichzeitig. Eigene leere Datenbank, weil es darin keinen User geben darf
test('Erster Admin: die zweite Replika scheitert nicht, wenn die erste gerade anlegt', db, async () => {
  const name = `t${suffix}_admin`;
  await sql.unsafe(`CREATE DATABASE ${name}`);
  try {
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    const env = { ...process.env, DATABASE_URL: url.href };
    execFileSync(process.execPath, ['scripts/db-init.ts'], { env });
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
      const { sql } = await import('./src/db.ts');
      const { createFirstAdmin } = await import('./src/auth.ts');
      let second;
      await sql.begin(async (tx) => {
        await tx\`INSERT INTO users (email, name, password_hash, is_admin) VALUES ('a@example.com', 'admin', 'x', true)\`;
        second = createFirstAdmin('a@example.com', 'admin', 'start-passwort').catch((e) => e.message);
        await new Promise((r) => setTimeout(r, 1000)); // wartet jetzt auf die erste
      });
      console.log(await second);
      await sql.end();`], { env, encoding: 'utf8' });
    assert.equal(out.trim(), 'false');
  } finally {
    await sql.unsafe(`DROP DATABASE ${name}`);
  }
});

test('Passwort-Hash prüft richtig', async () => {
  const hash = await hashPassword('richtig-horse');
  assert.equal(await verifyPassword('richtig-horse', hash), true);
  assert.equal(await verifyPassword('falsch-horse', hash), false);
});

test('Einladung gilt nur einmal, Login danach mit Passwort', db, async () => {
  const name = `t${suffix}-once`;
  const token = await createInvite(`${name}@example.com`, name);
  await assert.rejects(acceptInvite(token, 'kurz'), /mindestens/);
  await acceptInvite(token, 'langes-passwort');
  assert.equal(await inviteByToken(token), undefined);
  await assert.rejects(acceptInvite(token, 'langes-passwort'), /ungültig/);
  assert.ok(await login(`${name}@EXAMPLE.com`, 'langes-passwort'));
  assert.equal(await login(`${name}@example.com`, 'falsches-passwort'), undefined);
});

test('Username mit Grossbuchstaben wird klein gespeichert', db, async () => {
  const name = `t${suffix}-gross`;
  const token = await createInvite(`${name}@example.com`, `  T${suffix}-Gross `);
  assert.equal((await inviteByToken(token))?.name, name);
  await assert.rejects(createInvite(`${name}2@example.com`, `t${suffix} gross`), /User/);
});

test('User sieht und deployt keine fremden Projekte', db, async () => {
  const [a, b] = [await newUser('a'), await newUser('b')];
  const id = await createProject(a, 'blog', 'https://github.com/lueli11/webseite');
  assert.equal((await listProjects(b.id)).length, 0);
  assert.equal(await getProject(b.id, id), undefined);
  await assert.rejects(startDeploy(b, id), /nicht gefunden/);
  const [{ id: dep }] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id) VALUES (${id}) RETURNING id`;
  assert.equal(await getDeployment(b.id, dep), undefined);
  assert.ok(await getDeployment(a.id, dep));
  await assert.rejects(startDeploy(a, id), /läuft schon/);
});

test('Deploy ohne Lebenszeichen gibt das Projekt nach 2 min frei', db, async () => {
  const u = await newUser('stale');
  const id = await createProject(u, 'app', 'https://github.com/lueli11/webseite');
  const [{ id: dep }] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id) VALUES (${id}) RETURNING id`;
  await failStaleDeploys();
  assert.equal((await getDeployment(u.id, dep))!.status, 'building');
  await sql`UPDATE deployments SET alive_at = now() - interval '3 minutes' WHERE id = ${dep}`;
  await failStaleDeploys();
  assert.equal((await getDeployment(u.id, dep))!.status, 'failed');
});

test('Warteschlange: ältere offene Deploys kommen zuerst, fertige und tote zählen nicht', db, async () => {
  const u = await newUser('queue');
  const deps: number[] = [];
  for (const name of ['eins', 'zwei', 'drei']) {
    const p = await createProject(u, name, 'https://github.com/lueli11/webseite');
    deps.push((await sql<{ id: number }[]>`INSERT INTO deployments (project_id) VALUES (${p}) RETURNING id`)[0].id);
  }
  // andere Testdateien legen in derselben DB Deploys an, darum nur die eigenen vergleichen
  const ahead = async (id: number) => (await deploysAhead(id)).filter((d) => deps.includes(d)).sort((a, b) => a - b);
  assert.deepEqual(await ahead(deps[0]), []);
  assert.deepEqual(await ahead(deps[2]), [deps[0], deps[1]]);
  await sql`UPDATE deployments SET status = 'done' WHERE id = ${deps[0]}`;
  assert.deepEqual(await ahead(deps[2]), [deps[1]]);
  await sql`UPDATE deployments SET alive_at = now() - interval '3 minutes' WHERE id = ${deps[1]}`;
  assert.deepEqual(await ahead(deps[2]), []);
});

test('SHIPLI_CONCURRENT_BUILDS: leer oder unsinnig heisst höchstens zwei', () => {
  const before = process.env.SHIPLI_CONCURRENT_BUILDS;
  for (const [value, want] of [['1', 1], ['3', 3], ['', 2], ['0', 2], ['-1', 2], ['abc', 2]] as const) {
    process.env.SHIPLI_CONCURRENT_BUILDS = value;
    assert.equal(concurrentBuilds(), want, value);
  }
  if (before === undefined) delete process.env.SHIPLI_CONCURRENT_BUILDS;
  else process.env.SHIPLI_CONCURRENT_BUILDS = before;
});

test('Push startet gestoppte Projekte nicht', db, async () => {
  const u = await newUser('stopp');
  const repo = `https://github.com/t${suffix}/stopp`;
  const id = await createProject(u, 'app', repo);
  await sql`UPDATE projects SET stopped = true WHERE id = ${id}`;
  assert.equal((await startDeploysForPush(u.id, `t${suffix}/stopp`, 'a'.repeat(40))).length, 0);
  assert.equal((await getProject(u.id, id))!.stopped, true);
});

test('Push während eines Builds geht nicht verloren: der letzte Commit startet danach, genau einmal', db, async () => {
  const u = await newUser('pend');
  const id = await createProject(u, 'app', `https://github.com/t${suffix}/pend`);
  const push = (c: string) => startDeploysForPush(u.id, `t${suffix}/pend`, c.repeat(40));
  const pending = async () => (await sql<{ pending_sha: string | null }[]>`SELECT pending_sha FROM projects WHERE id = ${id}`)[0].pending_sha;
  const finish = (dep: number) => sql`UPDATE deployments SET status = 'done' WHERE id = ${dep}`;

  const [first] = await push('a');
  assert.equal((await push('b')).length, 0);
  assert.equal((await push('c')).length, 0);
  assert.equal(await pending(), 'c'.repeat(40));
  assert.equal(await startPending(id), undefined, 'solange der Build läuft, startet nichts');
  await finish(first.id);
  // beide Replikas gleichzeitig: nur eine bekommt ihn
  const started = (await Promise.all([startPending(id), startPending(id)])).filter((d) => d !== undefined);
  assert.equal(started.length, 1);
  assert.equal(await pending(), null);

  // derselbe Commit wurde eben gebaut: kein zweites Mal
  assert.equal((await push('d')).length, 0);
  await finish(started[0].id);
  assert.equal(await startPending(id, 'd'.repeat(40)), undefined);
  assert.equal(await pending(), null);

  // gestoppt: verwerfen statt starten; von Hand gestartet: HEAD enthält ihn schon
  await sql`UPDATE projects SET pending_sha = ${'e'.repeat(40)}, stopped = true WHERE id = ${id}`;
  assert.equal(await startPending(id), undefined);
  await sql`UPDATE projects SET pending_sha = ${'e'.repeat(40)} WHERE id = ${id}`;
  await startDeploy(u, id);
  assert.equal(await pending(), null);
});

test('Passwort ändern: altes nötig, andere Geräte abgemeldet, eigene Session bleibt', db, async () => {
  const name = `t${suffix}-pw`;
  const email = `${name}@example.com`;
  const mine = await acceptInvite(await createInvite(email, name), 'altes-passwort');
  const other = (await login(email, 'altes-passwort'))!;
  const user = (await userBySession(mine))!;
  const token = await createApiToken(user.id, 'laptop');
  await assert.rejects(changePassword(user, 'falsches-pw', 'neues-passwort', mine), /falsch/);
  assert.ok(await userByApiToken(`Bearer ${token}`), 'falsches Passwort widerruft nichts');
  await assert.rejects(changePassword(user, 'altes-passwort', 'kurz', mine), /mindestens/);
  await changePassword(user, 'altes-passwort', 'neues-passwort', mine);
  assert.ok(await userBySession(mine));
  assert.equal(await userBySession(other), undefined);
  assert.equal(await userByApiToken(`Bearer ${token}`), undefined);
  assert.equal(await login(email, 'altes-passwort'), undefined);
  assert.ok(await login(email, 'neues-passwort'));
});

test('Login-Sperre pro IP: viele E-Mails von derselben IP', db, async () => {
  const ip = `203.0.113.${Math.floor(Math.random() * 250)}`;
  for (let i = 0; i < 30; i++) assert.equal(await login(`t${suffix}-spray${i}@example.com`, 'falsch-falsch', ip), undefined);
  await assert.rejects(login(`t${suffix}-spray-neu@example.com`, 'egal-egal', ip), /Zu viele/);
  // andere IP ist nicht betroffen
  assert.equal(await login(`t${suffix}-spray-neu@example.com`, 'egal-egal', '198.51.100.7'), undefined);
});

// ein einzelner Anschluss bekommt bei IPv6 ein ganzes /64, also beliebig viele Adressen
test('Login-Sperre pro IP: IPv6 zählt pro /64', db, async () => {
  const net = `2001:db8:${randomBytes(2).toString('hex')}:0`;
  for (let i = 0; i < 30; i++) await login(`t${suffix}-v6-${i}@example.com`, 'falsch-falsch', `${net}:${i}::1`);
  await assert.rejects(login(`t${suffix}-v6-x@example.com`, 'falsch-falsch', `${net.slice(0, -2)}::99`), /Zu viele/);
  assert.equal(await login(`t${suffix}-v6-x@example.com`, 'falsch-falsch', `${net.slice(0, -1)}1::1`), undefined);
  await sql`DELETE FROM login_failures WHERE key LIKE 'ip:2001:db8:%'`;
});

// zählte die Sperre erst nach der Prüfung, kämen gleichzeitige Anfragen alle an ihr vorbei
test('Login-Sperre hält auch gleichzeitige Versuche auf, ein richtiger Login zählt nicht', db, async () => {
  const name = `t${suffix}-parallel`;
  const email = `${name}@example.com`;
  const user = (await userBySession(await acceptInvite(await createInvite(email, name), 'langes-passwort')))!;
  for (let i = 0; i < 12; i++) assert.ok(await login(email, 'langes-passwort'));
  const tried = await Promise.allSettled(Array.from({ length: 40 }, () => login(email, 'falsches-passwort')));
  assert.ok(tried.filter((r) => r.status === 'fulfilled').length <= 10, `${tried.filter((r) => r.status === 'fulfilled').length} Versuche geprüft`);
  await sql`DELETE FROM login_failures WHERE key LIKE ${`email:${email}%`}`;
  const checked = await Promise.allSettled(Array.from({ length: 40 }, () => checkPassword(user, 'falsches-passwort')));
  assert.ok(checked.filter((r) => r.status === 'rejected' && /falsch/.test(r.reason.message)).length <= 10);
});

// vorher reichten zehn falsche Versuche mit der E-Mail eines anderen, um ihn auszusperren
test('Login-Sperre: ein Fremder sperrt den Besitzer nicht aus, auch nicht dessen Aktionen im Konto', db, async () => {
  const user = await newUser('besitzer');
  for (let i = 0; i < 10; i++) await login(user.email, 'falsches-passwort', '203.0.113.251');
  await assert.rejects(login(user.email, 'langes-passwort', '203.0.113.251'), /Zu viele/);
  assert.ok(await login(user.email, 'langes-passwort', '198.51.100.8'));
  await checkPassword(user, 'langes-passwort');
});

test('Login-Sperre: eine E-Mail, die wie eine Adresse aussieht, zählt nicht auf deren Sperre', db, async () => {
  for (let i = 0; i < 10; i++) await login('ip:203.0.113.252', 'falsches-passwort', `198.51.100.${20 + i}`);
  assert.equal((await sql`SELECT 1 FROM login_failures WHERE key = 'ip:203.0.113.252'`).length, 0);
  await sql`DELETE FROM login_failures WHERE key LIKE 'email:ip:%' OR key LIKE 'ip:198.51.100.%'`;
});

// schnellster von fünf Läufen, damit ein ausgelasteter Rechner den Vergleich nicht verfälscht
async function fastest(run: () => Promise<unknown>): Promise<number> {
  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await run().catch(() => {});
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

test('Antwortzeit beim Login verrät nicht, ob es die E-Mail gibt', db, async () => {
  const name = `t${suffix}-zeit`;
  await acceptInvite(await createInvite(`${name}@example.com`, name), 'langes-passwort');
  const known = await fastest(() => login(`${name}@example.com`, 'falsches-passwort'));
  const unknown = await fastest(() => login(`${name}-gibt-es-nicht@example.com`, 'falsches-passwort'));
  assert.ok(unknown > known / 2, `unbekannt ${unknown.toFixed(1)} ms, bekannt ${known.toFixed(1)} ms`);
});

test('Erfundene Einladungen kosten keine Rechenzeit', db, async () => {
  const hash = await fastest(() => hashPassword('langes-passwort'));
  const invite = await fastest(() => acceptInvite('erfunden', 'langes-passwort'));
  assert.ok(invite < hash / 2, `Einladung ${invite.toFixed(1)} ms, Hash ${hash.toFixed(1)} ms`);
});

test('Überlange E-Mail wird sofort abgelehnt', db, async () => {
  const long = 'a@' + '.'.repeat(60_000) + '@';
  const start = performance.now();
  await assert.rejects(createInvite(long, `t${suffix}-lang`), /ungültig/);
  assert.equal(await login(`${randomBytes(4000).toString('hex')}@example.com`, 'falsches-passwort'), undefined);
  assert.ok(performance.now() - start < 500, `${Math.round(performance.now() - start)} ms`);
});

test('Registrierung: gleichzeitige Versuche kommen nicht an der Drossel vorbei', db, async () => {
  await sql`DELETE FROM login_failures WHERE key = 'reg:192.0.2.9'`;
  const before = await getRegistration();
  try {
    await setRegistration('email', true);
    const sent = await Promise.allSettled(Array.from({ length: 20 }, (_, i) =>
      register({ email: `t${suffix}-viele${i}@example.com`, name: `t${suffix}-viele${i}`, password: '' }, '192.0.2.9')));
    assert.ok(sent.filter((r) => r.status === 'fulfilled').length <= 5, `${sent.filter((r) => r.status === 'fulfilled').length} Mails`);
  } finally {
    await setRegistration(before, true);
  }
});

test('Registrierung folgt der Einstellung im Admin', db, async () => {
  // die Drossel zählt in Postgres und überlebt den Testlauf; feste Test-IPs, also vorher leeren
  await sql`DELETE FROM login_failures WHERE key LIKE 'reg:192.0.2.%'`;
  const before = await getRegistration();
  const name = `t${suffix}-reg`;
  const input = { email: `${name}@example.com`, name, password: 'langes-passwort' };
  try {
    await setRegistration('invite', true);
    await assert.rejects(register(input, '192.0.2.1'), /Einladung/);
    await assert.rejects(setRegistration('email', false), /SMTP/);

    await setRegistration('email', true);
    const sent = await register({ ...input, name: `${name}-mail`, email: `${name}-mail@example.com` }, '192.0.2.2');
    assert.ok('invite' in sent && (await inviteByToken(sent.invite))?.email === `${name}-mail@example.com`);

    await setRegistration('open', true);
    await assert.rejects(register({ ...input, password: 'kurz' }, '192.0.2.3'), /mindestens/);
    const done = await register(input, '192.0.2.3');
    assert.ok('session' in done && (await userBySession(done.session))?.is_admin === false);
    assert.ok(await login(input.email, input.password));
    await assert.rejects(register(input, '192.0.2.3'), /vergeben/);
    for (let i = 0; i < 2; i++) await register({ ...input, name: `${name}${i}`, email: `${name}${i}@example.com` }, '192.0.2.3').catch(() => {});
    await assert.rejects(register({ ...input, name: `${name}x`, email: `${name}x@example.com` }, '192.0.2.3'), /Zu viele/);
  } finally {
    await setRegistration(before, true);
  }
});

test('Name eines gelöschten Kontos wird nie wieder vergeben, auch nicht per Registrierung', db, async () => {
  const name = `t${suffix}-weg`;
  const early = await createInvite(`${name}-alt@example.com`, name);
  await sql`INSERT INTO deleted_names (name) VALUES (${name})`;
  await assert.rejects(acceptInvite(early, 'langes-passwort'), /gesperrt/);
  await assert.rejects(createInvite(`${name}@example.com`, name), /vergeben/);
  const before = await getRegistration();
  try {
    await setRegistration('open', true);
    await assert.rejects(register({ email: `${name}2@example.com`, name, password: 'langes-passwort' }), /vergeben/);
  } finally {
    await setRegistration(before, true);
  }
});

test('clientIp: letzter fremder Eintrag in X-Forwarded-For, Cf-Connecting-Ip nur vom Tunnel', () => {
  const trusted = '["10.0.5.41/32", "10.0.5.44/31"]';
  const h = (hops: string, more = {}) => new Headers({ 'x-forwarded-for': hops, ...more });
  assert.equal(clientIp(h('198.51.100.4'), trusted), '198.51.100.4');
  assert.equal(clientIp(h('198.51.100.4, 10.0.5.45'), trusted), '198.51.100.4');
  assert.equal(clientIp(h('2001:db8::1, 10.0.5.41'), trusted), '2001:db8::1');
  // was der Client selbst davor schreibt, zählt nicht
  assert.equal(clientIp(h('6.6.6.6, 198.51.100.4, 10.0.5.45'), trusted), '198.51.100.4');
  assert.equal(clientIp(h('198.51.100.4', { 'x-real-ip': '6.6.6.6', 'cf-connecting-ip': '6.6.6.6' }), trusted), '198.51.100.4');
  assert.equal(clientIp(h('10.0.5.45', { 'cf-connecting-ip': '203.0.113.9' }), trusted), '203.0.113.9');
  assert.equal(clientIp(h('10.0.5.45', { 'cf-connecting-ip': 'kein-ip' }), trusted), '10.0.5.45');
  assert.equal(clientIp(h('10.0.5.45', { 'cf-connecting-ip': '203.0.113.9' }), '[]'), '10.0.5.45');
  assert.equal(clientIp(new Headers({ 'x-real-ip': '6.6.6.6' }), trusted), undefined);
});
