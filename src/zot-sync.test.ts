import { test } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { buildAccounts, dockerConfig, instanceConfig, passwordFromDockerConfig, syncAuth } from './zot-sync.ts';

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
    assert.ok(!new RegExp(reg.content[1].tags.regex).test('buildcache'));
    assert.deepEqual(c.http.accessControl, JSON.parse(config).http.accessControl);
  }
  assert.equal(JSON.parse(syncAuth('pw'))['zot-1.zot.svc.cluster.local:5000'].username, 'puller');
});

test('Push-Login gilt für den Service und beide Instanzen', () => {
  const auths = JSON.parse(dockerConfig('zot.zot.svc.cluster.local:5000', 'nino', 'pw')).auths;
  assert.deepEqual(Object.keys(auths).sort(), ['zot-0.zot.svc.cluster.local:5000', 'zot-1.zot.svc.cluster.local:5000', 'zot.zot.svc.cluster.local:5000']);
  assert.equal(passwordFromDockerConfig(JSON.stringify({ auths })), 'pw');
});
