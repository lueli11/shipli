import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Die Skripte laufen mit einer erfundenen Konfiguration, und im PATH stehen Attrappen vor den echten Programmen:
// nichts davon erreicht einen Server. Jede Attrappe schreibt ihre Argumente nach calls.
function run(t: { after(fn: () => void): void }, script: string, config: Record<string, string>, stubs: Record<string, string>, args: string[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'shipli-infra-'));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, 'bin'));
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, 'bin', name), `#!/bin/bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  }
  for (const [name, text] of Object.entries(config)) writeFileSync(join(dir, name), text);
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, SHIPLI_ENV: join(dir, 'shipli.env'), KUBECONFIG: join(dir, 'kubeconfig') };
  const r = spawnSync('bash', [script, ...args], { env, encoding: 'utf8' });
  return { out: r.stdout + r.stderr, calls: readFileSync(calls, 'utf8') };
}
const example = readFileSync('install/shipli.env.example', 'utf8');

test('manifests-sync.sh zeigt die Schlüssel des Backups nicht im Vergleich', (t) => {
  const { out } = run(t, 'infra/manifests-sync.sh', {
    'shipli.env': `${example}\nSHIPLI_BACKUP_TARGET=s3://shipli@garage/\nSHIPLI_BACKUP_ENDPOINT=http://10.0.5.10:3900\n`,
    'backup-s3': 'AWS_ACCESS_KEY_ID=neue-kennung\nAWS_SECRET_ACCESS_KEY=neues-geheimnis\n',
  }, {
    // auf der Node liegt noch der alte Schlüssel
    ssh: `case "$*" in *backup.yaml*) sed -e 's/"\${SHIPLI_BACKUP_KEY_ID}"/"alte-kennung"/' -e 's/"\${SHIPLI_BACKUP_KEY}"/"altes-geheimnis"/' "${process.cwd()}/infra/backup.yaml";; esac`,
  });
  assert.match(out, /AWS_SECRET_ACCESS_KEY/, 'der Unterschied selbst bleibt sichtbar');
  for (const secret of ['neue-kennung', 'neues-geheimnis', 'alte-kennung', 'altes-geheimnis']) assert.ok(!out.includes(secret), secret);
});

test('release.sh: Passwort für zot nie in den Argumenten eines Programms', (t) => {
  const { calls } = run(t, 'deploy/release.sh', { 'shipli.env': example, 'zot-release': 'geheimes-passwort', kubeconfig: '' }, {
    kubectl: 'exit 1',
    // hält fest, ob die Anmeldung trotzdem ankommt
    docker: `tmp=$(sed -n 's/.*-v \\([^:]*\\):.*/\\1/p' <<<"$*"); [ -n "$tmp" ] && echo "docker-auth $(cat "$tmp/auth.json" 2>/dev/null | tr -d ' \\n')" >> "$(dirname "$0")/../calls"; true`,
    // bricht vor dem Ausrollen ab
    curl: `[ "$1" = -K ] && echo "curl-config $(cat "$2")" >> "$(dirname "$0")/../calls"; exit 22`,
  });
  const argv = calls.split('\n').filter((l) => /^(docker|curl|kubectl) /.test(l));
  assert.ok(argv.some((l) => l.startsWith('docker run')) && argv.some((l) => l.startsWith('curl ')), calls);
  for (const line of argv) assert.ok(!line.includes('geheimes-passwort'), line);
  const auth = Buffer.from('release:geheimes-passwort').toString('base64');
  assert.ok(calls.includes(`docker-auth {"auths":{"10.0.80.11:30500":{"auth":"${auth}"}}}`), calls);
  assert.ok(calls.includes('curl-config user = "release:geheimes-passwort"'), calls);
});

// haben die Server nicht dieselbe Einstellung, startet k3s auf der neuen Node nicht
test('k3s-node.sh: neuer Cluster verschlüsselt Secrets, eine Node übernimmt die Einstellung der ersten', (t) => {
  const config = (mode: string, first: string) => run(t, 'infra/k3s-node.sh', { 'shipli.env': example }, {
    ssh: `case "$*" in *encryption-config.json*) echo ${first};; *config.yaml*) sed 's/^/config /' >> "$(dirname "$0")/../calls";; esac`,
  }, ['10.0.80.12', mode]).calls;
  assert.match(config('join', 'true'), /^config secrets-encryption: true$/m);
  const old = config('join', 'false');
  assert.match(old, /^config secrets-encryption: false$/m);
  // gefragt wird die erste Node, nicht die neue
  assert.match(old, /ubuntu@10\.0\.80\.11 .*encryption-config\.json/);
  assert.match(old, /^config kubelet-arg: \[pod-max-pids=4096\]$/m);
});

// save() schreibt die Konfiguration nach jedem update neu, was in der Liste fehlt, ist danach weg
test('Installer behält beim Speichern jede Einstellung aus der Vorlage', () => {
  const script = readFileSync('install/proxmox.sh', 'utf8');
  const saved = script.match(/\n {3}for v in ([\s\S]*?); do/)![1].split(/[\s\\]+/);
  const known = [...example.matchAll(/^#?(SHIPLI_\w+)=/gm)].map((m) => m[1]);
  assert.ok(known.length > 10);
  assert.deepEqual(known.filter((v) => !saved.includes(v)), []);
});

// ein Tag kann jemand nachträglich austauschen, die Prüfsumme nicht
test('Images und GitHub Actions stehen mit Prüfsumme da', () => {
  const read = (files: string[], pattern: RegExp) => files.flatMap((f) => [...readFileSync(f, 'utf8').matchAll(pattern)].map((m) => `${f}: ${m[1]}`));
  const manifests = readdirSync('infra/manifests').map((f) => `infra/manifests/${f}`);
  const images = [
    ...read([...manifests, 'infra/backup.yaml', 'infra/isolation-test.sh', 'deploy/shipli.yaml'], /^\s+(?:- )?image: (\S+)/gm),
    ...read(['Dockerfile'], /^FROM (\S+)/gm),
    ...read(['deploy/release.sh'], /(quay\.io\/\S+)/g),
  ].filter((i) => !i.endsWith('${SHIPLI_IMAGE}')); // das setzt infra/rollout.sh selbst auf den Digest
  assert.ok(images.length >= 7, images.join('\n'));
  assert.deepEqual(images.filter((i) => !/@sha256:[0-9a-f]{64}$/.test(i)), []);
  const actions = read(readdirSync('.github/workflows').map((f) => `.github/workflows/${f}`), /uses: (\S+)/g);
  assert.ok(actions.length >= 5);
  assert.deepEqual(actions.filter((a) => !/@[0-9a-f]{40}$/.test(a)), []);
});
