import { test } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { buildAccounts, dockerConfig, instanceConfig, orphansOf, passwordFromDockerConfig, syncAuth } from './zot-sync.ts';

const system = { release: 'r'.repeat(10), puller: 'p'.repeat(10) };

test('zot-Konten: Rechte pro User, Passwörter bleiben, htpasswd stabil', async () => {
  const first = await buildAccounts(['nino'], new Map(), system);
  const pw = first.passwords.get('nino')!;
  const line = first.htpasswd.split('\n').find((l) => l.startsWith('u-nino:'))!;
  assert.ok(await bcrypt.compare(pw, line.slice('u-nino:'.length)));
  const repos = JSON.parse(first.config).http.accessControl.repositories;
  assert.deepEqual(repos['nino/**'].policies[0], { users: ['u-nino'], actions: ['read', 'create', 'update'] });
  assert.deepEqual(repos['shipli/**'].policies[0].users, ['release'], 'shipli/** bleibt nur für release');

  const again = await buildAccounts(['nino', 'lea'], new Map([['nino', pw]]), system, first.htpasswd);
  assert.equal(again.passwords.get('nino'), pw);
  assert.ok(again.htpasswd.includes(line), 'unveränderte Zeile bleibt, sonst lädt zot bei jedem Durchlauf neu');
  assert.ok(again.htpasswd.includes('u-lea:'));

  const removed = await buildAccounts([], new Map(), system, again.htpasswd);
  assert.ok(!removed.htpasswd.includes('u-nino') && !JSON.parse(removed.config).http.accessControl.repositories['nino/**']);
});

test('zot-Konten: wenige bcrypt-Runden nur für zufällige Passwörter, alte Zeilen ziehen genau einmal um', async () => {
  // release zufällig (openssl rand -hex 24), puller von Hand gesetzt
  const system = { release: 'ab12'.repeat(12), puller: 'von-hand-gesetzt' };
  const known = new Map([['nino', 'cd34'.repeat(12)]]);
  const pws: Record<string, string> = { release: system.release, puller: system.puller, 'u-nino': known.get('nino')! };
  const hashes = (htpasswd: string) => Object.fromEntries(htpasswd.trim().split('\n').map((l) => l.split(':') as [string, string]));
  const costs = (htpasswd: string) => Object.fromEntries(Object.entries(hashes(htpasswd)).map(([a, h]) => [a, bcrypt.getRounds(h)]));

  // so sieht es auf einem Server von vorher aus: überall 10
  const old = Object.entries(pws).map(([a, pw]) => `${a}:${bcrypt.hashSync(pw, 10)}`).join('\n') + '\n';
  const moved = await buildAccounts(['nino'], known, system, old);
  assert.deepEqual(costs(moved.htpasswd), { release: 4, puller: 10, 'u-nino': 4 });
  assert.equal(hashes(moved.htpasswd).puller, hashes(old).puller, 'was bleibt, wird nicht neu gesalzen');
  for (const [a, h] of Object.entries(hashes(moved.htpasswd))) assert.ok(await bcrypt.compare(pws[a], h), `${a} meldet sich weiter mit demselben Passwort an`);
  assert.equal(moved.passwords.get('nino'), known.get('nino'));
  assert.equal((await buildAccounts(['nino'], known, system, moved.htpasswd)).htpasswd, moved.htpasswd, 'danach stabil, sonst lädt zot alle 15 s neu');

  // neu erzeugte Passwörter haben die Form, die rounds() verlangt
  assert.equal(costs((await buildAccounts(['lea'], new Map(), system)).htpasswd)['u-lea'], 4);
  // von zufällig auf von Hand gewechselt, oder Müll in der Datei: neu mit 10
  assert.equal(costs((await buildAccounts([], new Map(), { ...system, release: 'kurz' }, moved.htpasswd)).htpasswd).release, 10);
  assert.equal(costs((await buildAccounts([], new Map(), system, 'release:kaputt\npuller\n')).htpasswd).release, 4);
});

test('Images gelöschter User: nur dort darf release löschen, nie bei einem lebenden User', async () => {
  const { config } = await buildAccounts(['nino'], new Map(), system, '', ['weg']);
  const repos = JSON.parse(config).http.accessControl.repositories;
  assert.deepEqual(repos['weg/**'].policies[0], { users: ['release'], actions: ['read', 'delete'] });
  assert.ok(!JSON.stringify(repos['nino/**']).includes('delete') && !JSON.stringify(repos['**']).includes('delete'));
  for (const bad of ['nino', 'shipli', 'a/b']) await assert.rejects(buildAccounts(['nino'], new Map(), system, '', [bad]), bad);
});

test('zot-Konten: kaputte Namen aus der DB brechen ab', async () => {
  for (const bad of ['shipli', 'Nino', 'a/b', '../x', 'x"}']) await assert.rejects(buildAccounts([bad], new Map(), system), bad);
});

test('Push-Secret: Passwort kommt wieder heraus', () => {
  assert.equal(passwordFromDockerConfig(dockerConfig('zot:5000', 'nino', 'geheim')), 'geheim');
});

test('zot doppelt: jede Instanz holt von der anderen, nie von sich selbst', async () => {
  const { config } = await buildAccounts(['nino'], new Map(), system);
  for (const i of [0, 1]) {
    const c = JSON.parse(instanceConfig(config, i));
    const reg = c.extensions.sync.registries[0];
    assert.deepEqual(reg.urls, [`http://zot-${1 - i}.zot.svc.cluster.local:5000`]);
    // onDemand blockiert zwei Instanzen gegenseitig (siehe zot-sync.ts)
    assert.equal(reg.onDemand, false);
    // buildcache nicht periodisch, Rechte unverändert
    assert.deepEqual(reg.content, [{ prefix: 'shipli/**' }]);
    // ohne Metriken kennt Shipli den belegten Platz nicht (registryRoom in limits.ts)
    assert.ok(c.extensions.metrics.enable);
    assert.deepEqual(c.http.accessControl, JSON.parse(config).http.accessControl);
  }
  assert.equal(JSON.parse(syncAuth('pw'))['zot-1.zot.svc.cluster.local:5000'].username, 'puller');
});

test('zot gleicht nur die neuesten Images ab, sonst holte es zurück, was es gerade gelöscht hat', async () => {
  const { config } = await buildAccounts(['nino'], new Map(), system);
  const [a, b] = ['a'.repeat(40), 'b'.repeat(40)];
  const c = JSON.parse(instanceConfig(config, 0, { deployed: [{ repo: 'nino/blog', shas: [a, b] }, { repo: 'nino/neu', shas: [] }, { repo: 'nino/krumm', shas: ['.*'] }], orphans: [] }));
  const { content } = c.extensions.sync.registries[0];
  assert.deepEqual(content.map((x: { prefix: string }) => x.prefix), ['shipli/**', 'nino/blog']);
  const regex = new RegExp(content[1].tags.regex);
  assert.deepEqual([a, b, 'c'.repeat(40), 'buildcache'].map((t) => regex.test(t)), [true, true, false, false]);
  // dieselben behält auch das Aufräumen, sonst begänne das Hin und Her bei ihnen von vorn
  const [policy] = c.storage.retention.policies;
  assert.deepEqual(policy.keepTags[0].patterns, [`^(${a}|${b})$`]);
  assert.deepEqual(policy.keepTags.slice(1), JSON.parse(config).storage.retention.policies[0].keepTags);
});

test('Images gelöschter Projekte: eigene Regel, die nichts behält; nie Shipli selbst, nichts bei leerer Datenbank', async () => {
  const projects = ['nino/blog'];
  assert.deepEqual(orphansOf(['nino/weg', 'nino/blog', 'nino/weg', 'anna/app', 'shipli/app', 'shipli/proxy/caddy', '**'], projects, ['nino']), ['nino/weg']);
  assert.deepEqual(orphansOf(['nino/blog'], [], []), []);
  const { config } = await buildAccounts(['nino'], new Map(), system);
  const before = JSON.parse(config).storage.retention.policies;
  const { policies } = JSON.parse(instanceConfig(config, 0, { deployed: [], orphans: ['nino/weg'] })).storage.retention;
  // die erste passende Regel gilt
  assert.deepEqual(policies.slice(1), before);
  assert.deepEqual([policies[0].repositories, policies[0].deleteUntagged, policies[0].keepUntagged], [['nino/weg'], true, undefined]);
  assert.ok(!new RegExp(policies[0].keepTags[0].patterns[0]).test('buildcache'));
});

test('Push-Login gilt für den Service und beide Instanzen', () => {
  const auths = JSON.parse(dockerConfig('zot.zot.svc.cluster.local:5000', 'nino', 'pw')).auths;
  assert.deepEqual(Object.keys(auths).sort(), ['zot-0.zot.svc.cluster.local:5000', 'zot-1.zot.svc.cluster.local:5000', 'zot.zot.svc.cluster.local:5000']);
  assert.equal(passwordFromDockerConfig(JSON.stringify({ auths })), 'pw');
});
