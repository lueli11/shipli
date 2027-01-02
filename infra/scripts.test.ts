import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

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
// das Bash von macOS (3.2) kennt zu wenig für den ganzen Installer, auf Proxmox ist es 5
const bash5 = Number(spawnSync('bash', ['-c', 'echo ${BASH_VERSINFO[0]}'], { encoding: 'utf8' }).stdout) >= 5;

/** Der Installer mit Attrappen bis zu den Fragen und Prüfungen; answers sind die Eingaben. Beim Anlegen der VMs bricht er ab. */
function install(t: { after(fn: () => void): void }, stubs: Record<string, string>, answers: string[], env: Record<string, string> = {}, config = '', args: string[] = [], files: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), 'shipli-install-'));
  t.after(() => rmSync(home, { recursive: true }));
  for (const d of ['bin', 'cli', '.ssh']) mkdirSync(join(home, d));
  for (const f of ['id_ed25519', 'id_ed25519.pub']) writeFileSync(join(home, '.ssh', f), 'ssh-ed25519 AAAA test');
  const file = join(home, 'shipli.env');
  if (config) writeFileSync(file, config);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(home, name)), { recursive: true });
    writeFileSync(join(home, name), text);
  }
  writeFileSync(join(home, 'calls'), '');
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(home, 'bin', name), `#!${realBash}\necho "${name} $*" >> "${home}/calls"\n${body.replaceAll('/bin/bash', realBash)}\n`);
    chmodSync(join(home, 'bin', name), 0o755);
  }
  const r = spawnSync(realBash, ['install/proxmox.sh', ...args], {
    env: { NODE_ENV: 'test', PATH: `${join(home, 'bin')}:${process.env.PATH}`, HOME: home, SHIPLI_ENV: file, SHIPLI_BIN: join(home, 'cli'), SHIPLI_PROFILE: join(home, 'cli'), ...env }, encoding: 'utf8', input: answers.join('\n') + '\n', timeout: 60_000,
  });
  return { out: r.stdout + r.stderr, status: r.status, calls: readFileSync(join(home, 'calls'), 'utf8'), read: (f: string) => readFileSync(join(home, f), 'utf8'), config: existsSync(file) ? readFileSync(file, 'utf8') : '' };
}
const realBash = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();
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

test('Backup auf ein NAS braucht keine Schlüssel, S3 schon, ein falsches Ziel fällt auf', (t) => {
  const { SHIPLI_BACKUP_TARGET: _, ...clean } = process.env;
  const sync = (target: string, keys = '') => {
    const dir = mkdtempSync(join(tmpdir(), 'shipli-backup-'));
    t.after(() => rmSync(dir, { recursive: true }));
    writeFileSync(join(dir, 'shipli.env'), `${example}\nSHIPLI_BACKUP_TARGET=${target}\n`);
    if (keys) writeFileSync(join(dir, 'backup-s3'), keys);
    const r = spawnSync('bash', ['-c', '. infra/env.sh; render infra/manifests/longhorn.yaml; render infra/backup.yaml'], { env: { ...clean, SHIPLI_ENV: join(dir, 'shipli.env') }, encoding: 'utf8' });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  };
  const nas = sync('nfs://10.0.5.10:/volume1/shipli');
  assert.ok(nas.ok, nas.out);
  assert.match(nas.out, /backupTarget: nfs:\/\/10\.0\.5\.10:\/volume1\/shipli\n\s+backupTargetCredentialSecret: *\n/);
  assert.match(sync('s3://shipli@garage/').out, /backup-s3 is missing/);
  assert.match(sync('s3://shipli@garage/', 'AWS_ACCESS_KEY_ID=a\nAWS_SECRET_ACCESS_KEY=b\n').out, /backupTargetCredentialSecret: shipli-backup\n/);
  // ein Ordner ohne nfs:// oder der Doppelpunkt vergessen: gleich abbrechen, nicht erst beim ersten Backup merken
  for (const wrong of ['/mnt/nas', 'nfs://10.0.5.10/volume1', 'smb://nas/shipli']) {
    const r = sync(wrong);
    assert.ok(!r.ok && /expected nfs:/.test(r.out), wrong);
  }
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
test('k3s-node.sh: scheitert nur der erste Start, wartet es auf den nächsten Versuch von systemd', (t) => {
  // die Node führt das Skript mit den Attrappen aus; is-active klappt erst beim zweiten Mal
  const join = (unit: string) => run(t, 'infra/k3s-node.sh', { 'shipli.env': example }, {
    ssh: 'case "$*" in *"bash -s"*) bash -s;; *) cat >/dev/null;; esac',
    sudo: 'case "$1" in INSTALL*) cat >/dev/null; exit 1;; esac', curl: '', sleep: '',
    systemctl: `case "$*" in "cat k3s") ${unit};; "is-active -q k3s") [ -e "$0.versucht" ] || { touch "$0.versucht"; exit 3; };; *) exit 1;; esac`,
  }, ['10.0.80.12', 'join']).out;
  assert.match(join('true'), /tries again by itself[\s\S]*k3s installed on 10\.0\.80\.12/);
  assert.doesNotMatch(join('false'), /k3s installed/, 'gar nicht installiert: gleich melden');
});

test('k3s-node.sh: neuer Cluster verschlüsselt Secrets, eine Node übernimmt die Einstellung der ersten', (t) => {
  const config = (mode: string, first: string) => run(t, 'infra/k3s-node.sh', { 'shipli.env': example }, {
    ssh: `case "$*" in *encryption-config.json*) echo ${first};; *config.yaml*) sed 's/^/config /' >> "$(dirname "$0")/../calls";; *) cat >/dev/null;; esac`,
  }, ['10.0.80.12', mode]).calls;
  assert.match(config('join', 'true'), /^config secrets-encryption: true$/m);
  const old = config('join', 'false');
  assert.match(old, /^config secrets-encryption: false$/m);
  // gefragt wird die erste Node, nicht die neue
  assert.match(old, /ubuntu@10\.0\.80\.11 .*encryption-config\.json/);
  assert.match(old, /^config kubelet-arg: \[pod-max-pids=4096\]$/m);
});

test('secrets.sh: antwortet die API nicht, entsteht kein neues Datenbank-Passwort', (t) => {
  const apply = (error: string) => run(t, 'infra/secrets.sh', { 'shipli.env': example, kubeconfig: '' }, {
    kubectl: `case "$*" in *"get secret"*) echo "${error}" >&2; exit 1;; *"-f -"*) sed 's/^/yaml /' >> "$(dirname "$0")/../calls";; esac`,
  });
  assert.match(apply('Error from server (NotFound): secrets not found').calls, /^yaml {3}password: /m);
  const down = apply('The connection to the server was refused');
  assert.ok(!down.calls.includes('password: '), down.calls);
  assert.match(down.out, /cannot be read/);
});

// Funktionen aus install/lib.sh; ping antwortet nur unter 10.0.80.13
const lib = (code: string) => {
  const r = spawnSync('bash', ['-c', `set -euo pipefail
. install/lib.sh
ping() { [ "\${!#}" = 10.0.80.13 ]; }
ip() { :; }
nodes=(10.0.80.11 10.0.80.12); SHIPLI_API_VIP=10.0.80.13 SHIPLI_INGRESS_IP=10.0.80.20
${code}`], { encoding: 'utf8', input: '' });
  return (r.stdout + r.stderr).trim();
};

test('Installer: Adressen müssen privat, frei, verschieden und im Netz des Gateways sein', () => {
  assert.equal(lib('free_ip'), '10.0.80.14');
  assert.equal(lib('check_ips "${nodes[@]}" "$SHIPLI_INGRESS_IP"; echo gut'), 'gut');
  assert.match(lib('check_ips "$SHIPLI_API_VIP"'), /already answers/);
  assert.match(lib('nodes=(203.0.113.5); check_ips 203.0.113.5'), /not a private address/);
  assert.match(lib('nodes=(10.0.80.300); check_ips 10.0.80.300'), /not an IPv4/);
  assert.match(lib('address_ok 10.0.80.08'), /not an IPv4/, 'führende Null: bash rechnete oktal');
  assert.match(lib('nodes=(10.0.80.20); check_ips 10.0.80.20'), /used twice/);
  assert.match(lib('new_address_ok 10.0.80.12'), /used twice/);
  // vorgegeben über die Umgebung: der eigene Wert ist nicht „schon vergeben“, der einer anderen Adresse schon
  const preset = (api: string, ingress: string) => lib(`SHIPLI_YES=1 SHIPLI_API_VIP=${api} SHIPLI_INGRESS_IP=${ingress}
for v in SHIPLI_API_VIP SHIPLI_INGRESS_IP; do ask $v Frage "$(free_ip)" "" new_address_ok; done; echo "$SHIPLI_API_VIP $SHIPLI_INGRESS_IP"`);
  assert.equal(preset('10.0.80.30', '10.0.80.31'), '10.0.80.30 10.0.80.31');
  assert.equal(lib(`nodes=(10.0.80.14); SHIPLI_YES=1 SHIPLI_API_VIP= SHIPLI_INGRESS_IP=10.0.80.15; ask SHIPLI_API_VIP Frage "$(free_ip)" "" new_address_ok; echo $SHIPLI_API_VIP`), '10.0.80.16');
  assert.match(preset('10.0.80.30', '10.0.80.30'), /SHIPLI_API_VIP: 10\.0\.80\.30 is used twice/);
  assert.match(preset('10.0.80.12', '10.0.80.31'), /used twice/);
  const net = 'SHIPLI_GATEWAY=192.168.4.1 SHIPLI_PREFIX=23;';
  assert.equal(lib(`${net} address_ok 192.168.5.200; echo gut`), 'gut');
  assert.match(lib(`${net} address_ok 192.168.6.10`), /not in the network/);
  assert.match(lib(`${net} address_ok 192.168.5.255`), /broadcast/);
  assert.match(lib(`${net} address_ok 192.168.4.1`), /gateway/);
  // schluckt ping, verrät sich aber über ARP
  assert.match(lib('ip() { [ "$2" = flush ] || echo "10.0.80.50 dev vmbr0 lladdr aa:bb:cc:dd:ee:ff REACHABLE"; }; address_ok 10.0.80.50'), /already answers/);
});

test('Installer: falsche Eingaben fallen sofort auf', () => {
  const ok = (check: string, value: string) => lib(`${check} '${value}' >/dev/null && echo gut || echo falsch`) === 'gut';
  for (const [check, good, bad] of [
    ['host_ok', ['shipli.example.com', '1-2-3-4.sslip.io'], ['https://shipli.example.com', 'shipli', 'shipli.example.com/x', '10.0.0.1', '-a.ch']],
    ['email_ok', ['a.b+c@example.com'], ['a@b', 'a b@example.com', 'example.com']],
    ['vlan_ok', ['80'], ['0', '4095', 'x']],
    ['prefix_ok', ['24'], ['255.255.255.0', '32']],
    ['proxies_ok', ['10.0.5.41', '10.0.5.41/32 10.0.6.0/24'], ['proxy', '10.0.5.41/33']],
    ['name_ok', ['shipli', 'web-1'], ['Shipli', '-a', 'a-']],
  ] as const) {
    for (const v of good) assert.ok(ok(check, v), `${check} ${v}`);
    for (const v of bad) assert.ok(!ok(check, v), `${check} ${v}`);
  }
  // ohne Fragen gibt es keine zweite Chance, der Grund steht in der Meldung
  assert.match(lib('SHIPLI_YES=1 SHIPLI_HOST=https://x.ch; ask SHIPLI_HOST frage "" "" host_ok'), /^Error: SHIPLI_HOST: .*without https/);
});

// Attrappen eines Proxmox-Hosts und zweier weiterer, die nicht im selben Cluster sind: SSH geht dort erst nach ssh-copy-id.
// Skripte für einen Host kommen per stdin an ssh oder bash, die Antwort hängt an einem Stück ihres Textes
const proxmox = (check = '') => {
  const answer = (id: string) => `script=$(cat)
case "$script" in
  *machine-id*) echo ${id};;
  *"route show default"*) echo "vmbr0 - 192.168.1.1 24 192.168.1.1";;
  *nextid*) echo 100;;
  *pvesm*) ${check || 'true'};;
  *"qm config"*) ;;
  *cloud-images*) exit 1;;
  *) [ -z "$script" ] || true;;
esac`;
  return {
    qm: '', pveversion: 'echo pve-manager/9.1.1/x', ping: 'exit 1', ip: '', getent: 'exit 2', id: 'echo 0', hostname: 'echo pve',
    pvesh: `case "$*" in *status*) echo '[{"type":"node","name":"pve","ip":"192.168.1.10"}]';; *) echo '[{"node":"pve","status":"online"}]';; esac`,
    curl: 'echo 203.0.113.7',
    // die lokale Maschine: on_host startet bash -s
    bash: `[ "$1" = -s ] || exec /bin/bash "$@"\n${answer('eins')}`,
    ssh: `d=$(dirname "$0")/..; h=; for a in "$@"; do case $a in root@*) h=\${a#root@};; esac; done
[ -f "$d/key-$h" ] || { echo "Permission denied" >&2; exit 255; }
${answer('$h')}`,
    'ssh-copy-id': 'd=$(dirname "$0")/..; touch "$d/key-${!##root@}"',
    'ssh-keygen': '', 'ssh-add': '',
    // gibt es auf macOS nicht: setsid startet nur, flock meldet immer „frei“. Auf Linux laufen die echten
    ...(process.platform === 'linux' ? {} : {
    setsid: 'exec "$@"', nohup: 'exec "$@"', flock: '',
    tail: `case "$*" in *--pid*) while kill -0 "$(sed 's/.*--pid=\\([0-9]*\\).*/\\1/' <<<"$*")" 2>/dev/null; do sleep 0.1; done; cat "\${!#}";; *) exec /usr/bin/tail "$@";; esac`,
    }),
  };
};

test('Installer: drei Hosts ohne Cluster, einmal Passwort, Tippfehler fragt nochmals', { skip: !bash5 }, (t) => {
  const { out, calls, config } = install(t, proxmox(), [
    'guided', '3', '', '', '192.168.1.11', '192.168.1.12', // Anzahl, Name, Hosts
    '', '', '', '', '', // Bridge, VLAN, Gateway, Netzmaske, DNS
    '192.168.2.50', '192.168.1.50', '', '', '', '', // erste IP im falschen Netz, dann richtig; der Rest folgt daraus
    '', 'https://shipli.example.com', 'shipli.example.com', 'ich@example.com', '', '', '', 'n', '', 'go',
  ]);
  assert.match(out, /192\.168\.2\.50 is not in the network of the gateway/);
  assert.match(out, /without https/);
  assert.match(out, /has no entry yet. Create an A record/);
  assert.match(calls, /ssh-copy-id .*root@192\.168\.1\.11/);
  assert.match(calls, /ssh-copy-id .*root@192\.168\.1\.12/);
  assert.match(config, /^SHIPLI_NODES=192\.168\.1\.50\\ 192\.168\.1\.51\\ 192\.168\.1\.52$/m);
  assert.match(config, /^SHIPLI_PVE_HOSTS=pve\\ 192\.168\.1\.11\\ 192\.168\.1\.12$/m);
  assert.match(config, /^SHIPLI_API_VIP=192\.168\.1\.53$/m);
  assert.match(config, /^SHIPLI_INGRESS_IP=192\.168\.1\.54$/m);
  assert.match(config, /^SHIPLI_HOST=shipli\.example\.com$/m);
});

test('Installer: scheitert eine Prüfung, wird nichts angelegt und nichts gespeichert', { skip: !bash5 }, (t) => {
  const env = { SHIPLI_YES: '1', SHIPLI_NODES: '192.168.1.50', SHIPLI_HOST: 'shipli.example.com', SHIPLI_ADMIN_EMAIL: 'ich@example.com' };
  const { out, config, status } = install(t, proxmox('echo "ERROR storage \\"local-lvm\\" is missing"'), [], env);
  assert.match(out, /✖ pve: storage "local-lvm" is missing/);
  assert.match(out, /nothing was created/);
  assert.notEqual(status, 0);
  assert.equal(config, '');
});

test('Installer automatisch: fragt nur, was er nicht herausfinden kann', { skip: !bash5 }, (t) => {
  const stubs = proxmox('echo "Name Type Status Total Used Available %"; echo "local dir active 9 1 99999999 1%"; echo "tank zfspool active 9 1 199999999 1%"');
  // die obersten Adressen sind belegt, .251 bis .254
  stubs.ping = 'case "${!#}" in *.25[1-4]) exit 0;; esac; exit 1';
  const { config } = install(t, stubs, ['auto', '3', '192.168.1.11', '192.168.1.12', 'shipli.example.com', 'ich@example.com', 'n', 'go'], { SHIPLI_SKIP_CHECKS: '1' });
  for (const line of ['NODES=192.168.1.246\\ 192.168.1.247\\ 192.168.1.248', 'API_VIP=192.168.1.249', 'INGRESS_IP=192.168.1.250', 'GATEWAY=192.168.1.1',
    'STORAGE=tank', 'BRIDGE=vmbr0', 'PUBLIC_IP=203.0.113.7', 'HOST=shipli.example.com']) assert.ok(config.includes(`SHIPLI_${line}\n`), `${line}\n${config}`);
});

test('Installer: freie Adressen am Stück', () => {
  const run = (net: string, n: number, used: string) => lib(`nodes=() SHIPLI_API_VIP= SHIPLI_INGRESS_IP=; ping() { [[ "\${!#}" =~ ^(${used})$ ]]; }; free_run ${net} ${n}`);
  assert.equal(run('192.168.1.1 24', 5, 'x'), '192.168.1.250');
  assert.equal(run('192.168.1.1 24', 3, '192.168.1.25[0-9]'), '192.168.1.247');
  assert.equal(run('192.168.1.254 24', 3, 'x'), '192.168.1.251');
  assert.equal(run('10.0.3.1 16', 3, 'x'), '10.0.3.252');
  assert.equal(run('10.0.0.1 29', 5, 'x'), '10.0.0.2');
  assert.equal(run('10.0.0.1 29', 5, '10.0.0.4'), '', 'kein Platz: dann fragt der Installer');
});

const saved = `SHIPLI_NAME=web\nSHIPLI_NODES=192.168.1.60\nSHIPLI_PVE_HOSTS=pve\nSHIPLI_VMIDS=100\nSHIPLI_GATEWAY=192.168.1.1\nSHIPLI_PREFIX=24
SHIPLI_DNS=192.168.1.1\nSHIPLI_API_VIP=192.168.1.61\nSHIPLI_INGRESS_IP=192.168.1.62\nSHIPLI_BRIDGE=vmbr0\nSHIPLI_STORAGE=falsch\nSHIPLI_HOST=web.example.com
SHIPLI_ADMIN_EMAIL=ich@example.com\nSHIPLI_PUBLIC_IP=203.0.113.7\nSHIPLI_DOMAIN=203-0-113-7.sslip.io\nSHIPLI_BLOCKED_DOMAINS=example.com\nSHIPLI_TRUSTED_IPS=[]\n`;

test('Installer im Hintergrund: scheitert er, stehen Schritt, Grund und der nächste Befehl da', { skip: !bash5 }, (t) => {
  const stubs = { ...proxmox(), qm: 'exit 1' };
  // sleep steht für die VM: sie läuft weiter und darf die Sperre des Installers nicht behalten
  stubs.bash = stubs.bash.replace('*pvesm*)', '*"qm create"*) sleep 20 >/dev/null 2>&1 & echo "storage kaputt" >&2; exit 1;;\n  *pvesm*)');
  const { out, status, read } = install(t, stubs, [], { SHIPLI_YES: '1' }, saved);
  assert.match(out, /You can close this window/);
  assert.match(out, /✖ Stopped at: 1 of 4: virtual machines/);
  assert.match(out, /storage kaputt/);
  assert.match(out, /Continue with: shipli install/);
  assert.notEqual(status, 0);
  assert.equal(read('result').trim(), '1');
  assert.match(read('login-note'), /stopped/);
  assert.match(read('cli/shipli.sh'), /login-note/);
  assert.match(read('cli/shipli'), /^#!.*bash/, 'der Befehl shipli ist schon vor dem Ende da');
});

test('shipli status: Adresse, Login und was noch fehlt', { skip: !bash5 }, (t) => {
  const status = (cert: string) => {
    const stubs = { ...proxmox(), ssh: `case "$*" in *certificate*) echo ${cert};; *challenges*) echo "wrong status code 404";; *nodes*) echo "web-1 Ready control-plane 5m v1";; esac` };
    return install(t, stubs, [], {}, saved, ['status'], { 'shipli/current': '', 'admin-password': 'geheim123' }).out;
  };
  const open = status('False');
  assert.match(open, /https:\/\/web\.example\.com/);
  assert.match(open, /geheim123/);
  assert.match(open, /✔ 1 of 1 VMs are running/);
  assert.match(open, /✖ DNS: web\.example\.com has no entry yet/);
  assert.match(open, /forward TCP 80 and 443 to 192\.168\.1\.62/);
  assert.match(open, /wrong status code 404/);
  const done = status('True');
  assert.match(done, /✔ HTTPS certificate/);
  assert.doesNotMatch(done, /forward TCP/);
});

test('Installer: nach einem Abbruch lassen sich die Werte ändern, die alten sind die Vorgabe', { skip: !bash5 }, (t) => {
  const { config } = install(t, proxmox(), ['change', '1', '', '', '', '', '', '', '', '', '', '', 'local-zfs', '', '', '', '', '', 'n', '', 'go'], {}, saved);
  assert.match(config, /^SHIPLI_NAME=web$/m);
  assert.match(config, /^SHIPLI_NODES=192\.168\.1\.60$/m);
  assert.match(config, /^SHIPLI_STORAGE=local-zfs$/m);
  assert.match(config, /^SHIPLI_HOST=web\.example\.com$/m);
});

test('check-host.sh: Speicher, Bridge und Proxmox-Version', { skip: process.platform !== 'linux' }, (t) => {
  const check = (args: string[], free: number) => run(t, 'install/check-host.sh', {}, {
    pveversion: 'echo pve-manager/7.4-3/x', curl: '', 'ovs-vsctl': '[ "$2" = vmbr0 ]', nproc: 'echo 8',
    pvesm: `echo "Name Type Status Total Used Available %"; echo "local-lvm lvmthin active 999999999 1 ${free} 1.00%"; echo "nas nfs inactive 0 0 0 0.00%"`,
  }, args).out;
  const good = check(['local-lvm', 'vmbr0', '4', '1', '60G', '1'], 100 * 1024 ** 2);
  assert.match(good, /ERROR Proxmox VE 7 is too old/);
  assert.doesNotMatch(good, /storage|bridge|RAM|CPU/);
  assert.match(check(['local-lvm', 'vmbr0', '4', '1', '60G', '1'], 30 * 1024 ** 2), /WARN storage "local-lvm" has 30 GB left/);
  assert.match(check(['local-lvm', 'vmbr0', '4', '1', '60G', '3'], 30 * 1024 ** 2), /ERROR storage "local-lvm" has only 30 GB left/);
  const bad = check(['nas', 'vmbr9', '16', '99999999', '60G', '1'], 1);
  assert.match(bad, /ERROR storage "nas" is missing, off .* Available here: local-lvm$/m);
  assert.match(bad, /ERROR network bridge "vmbr9" does not exist/);
  assert.match(bad, /ERROR the host has 8 CPU threads/);
  assert.match(bad, /ERROR the host has \d+ MB RAM/);
});

const backupConfig = { 'shipli.env': `${example}\nSHIPLI_BACKUP_TARGET=s3://shipli@garage/\nSHIPLI_BACKUP_ENDPOINT=http://10.0.5.10:3900\n`, 'backup-s3': 'AWS_ACCESS_KEY_ID=k\nAWS_SECRET_ACCESS_KEY=s\n', kubeconfig: '' };
const dumpBackup = (volume: string, at: string, namespace = 'shipli-system', pvcName = 'shipli-db-dumps', state = 'Completed') => ({ metadata: { name: `b-${volume}` },
  status: { state, url: `s3://x?backup=b-${volume}`, volumeName: volume, volumeSize: '1073741824', snapshotCreatedAt: at, labels: { KubernetesStatus: JSON.stringify({ namespace, pvcName }) } } });
/** Attrappe für kubectl; phase: wie der Pod endet, der den Dump einspielt. */
const restoreCluster = (phase = 'Succeeded') => ({
  sleep: '',
  kubectl: `case "$*" in
  *"get pvc shipli-db-dumps"*) echo -n vol-neu ;;
  *"get backups.longhorn.io"*) cat <<'JSON'
${JSON.stringify({ items: [dumpBackup('vol-alt', '2026-12-01T10:00:05Z'), dumpBackup('vol-neu', '2026-12-02T10:00:05Z'), dumpBackup('vol-app', '2026-12-02T10:00:06Z', 'shipli-u-anna', 'blog-data'),
    dumpBackup('vol-halb', '2026-12-02T11:00:05Z', 'shipli-system', 'shipli-db-dumps', 'Error'), { metadata: { name: 'b-leer' } }] })}
JSON
  ;;
  *"SELECT count(*) FROM restores"*) echo 0 ;;
  *"{.status.phase}"*) echo -n ${phase} ;;
  *"{.status.restoreInitiated}"*) echo -n "true false detached unknown" ;;
  *"{.spec.size}"*) echo -n 2147483648 ;;
  *"-f -"*) sed 's/^/yaml /' >> "$(dirname "$0")/../calls" ;;
esac`,
});

test('shipli restore shipli-db: Liste, Einspielen, und Shipli läuft danach in jedem Fall wieder', (t) => {
  process.env.SHIPLI_YES = '1';
  t.after(() => { delete process.env.SHIPLI_YES; });
  const go = (phase: string, ...args: string[]) => run(t, 'install/restore.sh', backupConfig, restoreCluster(phase), ['shipli-db', ...args]);

  const list = go('Succeeded');
  assert.match(list.out, /^2026-12-02T10:00Z\tthis cluster\n2026-12-01T10:00Z\tearlier cluster\n/);
  assert.ok(!/scale|yaml/.test(list.calls), list.calls);
  assert.match(go('Succeeded', '2026-12-02T11:00Z').out, /no backup from/); // unvollständig
  assert.match(go('Succeeded', 'latest').out, /no backup from/); // im neuen Cluster wäre das die leere Datenbank

  const up = (calls: string) => {
    const down = calls.indexOf('--replicas=0');
    assert.ok(down > 0 && calls.indexOf('scale deploy/shipli --replicas=2', down) > down && calls.indexOf('scale deploy/zot-sync deploy/wiederherstellen --replicas=1', down) > down, calls);
    assert.ok(calls.indexOf('"suspend":false') > calls.indexOf('"suspend":true'), calls);
    assert.match(calls, /delete volumes\.longhorn\.io\/shipli-db-restore-\d+/);
  };
  const ok = go('Succeeded', '2026-12-01T10:00Z');
  assert.match(ok.out, /The Shipli database is restored from 2026-12-01T10:00Z/);
  up(ok.calls);
  assert.match(ok.calls, /^yaml spec: \{ fromBackup: "s3:\/\/x\?backup=b-vol-alt", size: "1073741824"/m);
  // das PV ist so gross wie das Volume wirklich, nicht wie das Backup
  assert.match(ok.calls, /^yaml {3}capacity: \{ storage: "2147483648" \}/m);
  assert.match(ok.calls, /^yaml {5}- \{ name: backup, persistentVolumeClaim: \{ claimName: shipli-db-restore \} \}/m);
  assert.match(ok.calls, /node scripts\/seal\.ts/);

  const failed = go('Failed', '2026-12-01T10:00Z');
  assert.match(failed.out, /the database is unchanged/);
  up(failed.calls);

  const undo = go('Succeeded', 'undo');
  assert.match(undo.out, /is restored\. Undo/);
  assert.match(undo.calls, /^yaml {5}- \{ name: backup, emptyDir: \{\} \}/m);
  assert.ok(!undo.calls.includes('kind: Volume\n'));
});

test('shipli restore <projekt>: Zeit und Art gehen unverändert an Shipli, ohne Backup-Ziel nichts', (t) => {
  process.env.SHIPLI_YES = '1';
  t.after(() => { delete process.env.SHIPLI_YES; });
  const { calls } = run(t, 'install/restore.sh', backupConfig, restoreCluster(), ['anna/blog', 'folder', '2026-12-01T10:00Z']);
  assert.match(calls, /^kubectl -n shipli-system exec deploy\/shipli -- node scripts\/restore\.ts anna\/blog folder 2026-12-01T10:00Z$/m);
  assert.match(run(t, 'install/restore.sh', backupConfig, restoreCluster(), []).out, /usage: shipli restore list/);
  const without = run(t, 'install/restore.sh', { 'shipli.env': example, kubeconfig: '' }, restoreCluster(), ['all']);
  assert.match(without.out, /there are no backups/);
  assert.equal(without.calls, '');
});

// das Skript aus dem Pod gegen ein echtes Postgres; in einer eigenen Datenbank, weil es alles darin löscht
const pg = process.env.DATABASE_URL;
const psql = (db: string, sql: string) => spawnSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-tAc', sql, db], { encoding: 'utf8' });
const major = (s: string) => Number(/(\d+)/.exec(s)?.[1]);
const pgSkip = !pg ? 'DATABASE_URL fehlt' : major(spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout ?? '') < major(psql(pg, 'SHOW server_version').stdout ?? '') || !psql(pg, 'SELECT 1').stdout ? 'pg_dump fehlt oder ist älter als der Server'
  : psql(pg, 'SELECT rolcreatedb AND rolcreaterole OR rolsuper FROM pg_roles WHERE rolname = current_user').stdout.trim() !== 't' && 'darf keine Datenbank samt User anlegen';

test('Dump einspielen: alles oder nichts, der Stand davor bleibt als Dump', { skip: pgSkip }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'shipli-dump-'));
  const name = `shipli_dump_${process.pid}`;
  const url = new URL(pg!);
  // wie im Cluster: der User besitzt die Datenbank und ist kein Superuser
  assert.equal(psql(pg!, `CREATE ROLE ${name} LOGIN PASSWORD 'test'`).stderr, '');
  assert.equal(psql(pg!, `CREATE DATABASE ${name} OWNER ${name}`).stderr, '');
  Object.assign(url, { pathname: `/${name}`, username: name, password: 'test' });
  t.after(() => { psql(pg!, `DROP DATABASE ${name} WITH (FORCE)`); psql(pg!, `DROP ROLE ${name}`); rmSync(dir, { recursive: true }); });
  for (const d of ['backup', 'dumps', 'tmp']) mkdirSync(join(dir, d));
  const yaml = readFileSync('install/db-restore.yaml', 'utf8');
  const script = /- -ec\n +- \|\n([\s\S]*?)\n {6}resources:/.exec(yaml)![1].replace(/^ {10}/gm, '')
    .replaceAll('$$', '$') // das macht Kubernetes in command
    .replace(/\/(dumps|backup|tmp)(?=\/)/g, (_, d) => join(dir, d));
  const pod = (files: string, more = {}) => spawnSync('sh', ['-ec', script], { encoding: 'utf8', env: { ...process.env, PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: name, FILES: join(dir, files), WITHOUT_DUMP: '', ...more } });
  const q = (sql: string) => psql(url.href, sql).stdout.trim();
  const init = () => assert.equal(spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', 'db/schema.sql', url.href], { encoding: 'utf8' }).status, 0);

  init();
  q("INSERT INTO users (email, name, password_hash) VALUES ('a@b.c', 'anna', 'x')");
  q("INSERT INTO projects (user_id, name, repo) SELECT id, 'blog', 'r' FROM users");
  q("INSERT INTO restores (project_id, kind, source, at) SELECT id, 'folder', 'b', now() FROM projects");
  assert.equal(spawnSync('pg_dump', ['-Fc', '-f', join(dir, 'backup/shipli-20261201T0950Z.dump'), url.href]).status, 0);
  writeFileSync(join(dir, 'backup/shipli-20261201T0850Z.dump'), 'älter und kaputt');

  // danach kam etwas dazu, auch eine Tabelle, die der Dump nicht kennt und die auf eine von ihm zeigt
  q("INSERT INTO users (email, name, password_hash) VALUES ('d@e.f', 'neu', 'x')");
  q('CREATE TABLE spaeter (id int REFERENCES projects)');
  const r = pod('backup/shipli-*.dump');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Dump: shipli-20261201T0950Z\.dump\nRestored: 1 users, 1 projects/);
  assert.equal(q('SELECT string_agg(name, \',\') FROM users'), 'anna');
  assert.equal(q("SELECT to_regclass('spaeter') IS NULL"), 't');
  assert.equal(q('SELECT status FROM restores'), 'failed');
  init(); // Shipli spielt beim Start sein Schema ein, und neue Zeilen bekommen die nächste Nummer
  q("INSERT INTO projects (user_id, name, repo) SELECT id, 'zwei', 'r' FROM users");
  assert.equal(q('SELECT count(*) FROM projects'), '2');

  // zurück auf den Stand davor
  const undo = pod('dumps/before-restore-*.dump');
  assert.equal(undo.status, 0, undo.stderr);
  assert.equal(q('SELECT string_agg(name, \',\' ORDER BY id) FROM users'), 'anna,neu');
  assert.equal(readdirSync(join(dir, 'dumps')).length, 1);

  // kaputter Dump: nichts ändert sich
  writeFileSync(join(dir, 'backup/shipli-20261201T1050Z.dump'), 'kaputt');
  assert.notEqual(pod('backup/shipli-*.dump').status, 0);
  assert.equal(q('SELECT count(*) FROM users'), '2');
  assert.match(pod('backup/nichts-*.dump').stderr, /no dump in this backup/);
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
    ...read([...manifests, 'infra/backup.yaml', 'infra/isolation-test.sh', 'deploy/shipli.yaml', 'install/db-restore.yaml'], /^\s+(?:- )?image: (\S+)/gm),
    ...read(['Dockerfile'], /^FROM (\S+)/gm),
    ...read(['deploy/release.sh'], /(quay\.io\/\S+)/g),
  ].filter((i) => !i.endsWith('${SHIPLI_IMAGE}')); // das setzt infra/rollout.sh selbst auf den Digest
  assert.ok(images.length >= 7, images.join('\n'));
  assert.deepEqual(images.filter((i) => !/@sha256:[0-9a-f]{64}$/.test(i)), []);
  // ohne ./: ein Workflow aus diesem Repo kommt immer aus demselben Commit
  const actions = read(readdirSync('.github/workflows').map((f) => `.github/workflows/${f}`), /uses: ([^.\s]\S*)/g);
  assert.ok(actions.length >= 5);
  assert.deepEqual(actions.filter((a) => !/@[0-9a-f]{40}$/.test(a)), []);
});

// Ein erfundener Cluster für `shipli update` und `shipli update-nodes`: ssh und kubectl lesen und ändern dieselben Dateien
// in cluster/ (eine pro Eigenschaft und Node), damit ein zweiter Lauf den Zustand nach dem ersten vorfindet. sleep wartet nicht.
// Ohne KUBECONFIG läuft kubectl wie auf dem Proxmox-Host über SSH, samt dem doppelten Quoting.
function cluster(t: { after(fn: () => void): void }, count: 1 | 3) {
  const dir = mkdtempSync(join(tmpdir(), 'shipli-cluster-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const d of ['bin', 'cluster', 'home/shipli', 'config']) mkdirSync(join(dir, d), { recursive: true });
  const nodes = Array.from({ length: count }, (_, i) => `10.0.80.1${i + 1}`);
  const config = join(dir, 'config', 'shipli.env');
  writeFileSync(config, `${example.replace(/^SHIPLI_NODES=.*$/m, `SHIPLI_NODES="${nodes.join(' ')}"`)}\nSHIPLI_VERSION=v1\nSHIPLI_PVE_HOSTS="pve"\nSHIPLI_VMIDS="101"\n`);
  const set = (name: string, value: string) => writeFileSync(join(dir, 'cluster', name), value);
  const get = (name: string) => (existsSync(join(dir, 'cluster', name)) ? readFileSync(join(dir, 'cluster', name), 'utf8').trim() : '');
  for (let n = 1; n <= count; n++) {
    for (const [k, v] of Object.entries({ version: 'v1.36.6+k3s1', boot: '1', packages: '7', reboot: '1', marker: '0', cordoned: '', ready: 'True', active: '1' })) set(`${k}.${n}`, v);
  }
  set('image', 'ghcr.io/lueli11/shipli@sha256:alt');
  const stub = (name: string, body: string) => {
    writeFileSync(join(dir, 'bin', name), `#!/bin/bash\nC="${dir}/cluster"; log() { echo "$*" >> "${dir}/calls"; }; val() { cat "$C/$1" 2>/dev/null; }\n${body}\n`);
    chmodSync(join(dir, 'bin', name), 0o755);
  };
  stub('sleep', 'exit 0');
  // nie die Crontab dieses Rechners
  stub('crontab', `case $1 in -l) [ -e "$C/crontab-kaputt" ] && { echo "cannot open" >&2; exit 1; }; val crontab || { echo "no crontab for root" >&2; exit 1; } ;; -) cat > "$C/neu"; mv "$C/neu" "$C/crontab" ;; esac`);
  // gibt es auf macOS nicht, der Installer verlangt beide
  if (process.platform !== 'linux') for (const c of ['flock', 'setsid']) stub(c, 'exit 0');
  stub('ssh', `
while [[ $1 != ubuntu@* ]]; do shift; done
n=\${1##*.1}; shift; cmd="$*"
[ "$(val "down.$n")" = 1 ] && exit 255
case $cmd in
  "bash -s"*)
    script=$(cat)
    case $script in
      *with-new-pkgs*autoremove*) log "apt $n"; [ "$(val fail)" = "apt $n" ] && { echo "dpkg kaputt" >&2; exit 100; }; echo 0 > "$C/packages.$n" ;;
      *get.k3s.io*) log "k3s $n"; [ "$(val fail)" = "k3s $n" ] && { echo "kein Netz" >&2; exit 1; }; echo "\${cmd##* }" > "$C/version.$n"; echo 1 > "$C/active.$n"; echo True > "$C/ready.$n" ;;
      *Debug::NoLocking*) echo "shipli-$n|$(val "version.$n")|$(val "active.$n")|$(val "marker.$n")|$(val "reboot.$n")|$(val "packages.$n")|$(val space || echo 30000)|500" ;;
    esac ;;
  *boot_id) val "boot.$n" ;;
  *"systemctl reboot") log "reboot $n"; echo $(($(val "boot.$n") + 1)) > "$C/boot.$n"; echo 0 > "$C/reboot.$n" ;;
  *"touch /var/lib/shipli-updating") echo 1 > "$C/marker.$n" ;;
  *"rm -f /var/lib/shipli-updating") echo 0 > "$C/marker.$n" ;;
  "test -e /var/run/reboot-required"*) val "reboot.$n" ;;
  *"k3s --version") echo "k3s version $(val "version.$n") (abc)" ;;
  *"kubectl drain shipli-$n "*) echo "die API dieser Node ist gleich weg" >&2; exit 1 ;;
  *"--raw /readyz/etcd") [ "$(val etcd)" = kaputt ] || echo -n ok ;;
  *etcd-snapshot*) log "snapshot $n"; [ "$(val fail)" != snapshot ] ;;
  "sudo k3s kubectl "*) eval "\${cmd#sudo k3s }" ;;
  *"tar -C"*) cat >/dev/null; log "manifests $n" ;;
esac`);
  stub('kubectl', `
args="$*"; node() { sed 's/.*shipli-\\([0-9]\\).*/\\1/' <<<"$args"; }
[ "$(val api)" = weg ] && { echo "connection refused" >&2; exit 1; }
case $args in
  # nur mit eigener Datenbank im Test, sonst die Antworten unten
  *"-- psql -d shipli -tAc "*[!x]*) if [ -n "$TEST_DB" ]; then exec psql -X -v ON_ERROR_STOP=1 -tAc "\${!#}" "$TEST_DB"; fi ;;&
  "get nodes"*) for f in "$C"/version.*; do n=\${f##*.}; echo "shipli-$n|$(val "ready.$n")|$(val "cordoned.$n")|$(val "version.$n")|$(val "boot.$n")|True"; done ;;
  *"get volumes.longhorn.io"*kubernetesStatus*)
    # heals: nach so vielen Abfragen ist das Volume wieder gesund
    if h=$(val heals); then if [ "$h" = 0 ]; then rm "$C/volume" "$C/heals"; else echo $((h - 1)) > "$C/heals"; fi; fi
    echo "pvc-1|attached|$(val volume || echo healthy)|zot/zot-pvc-zot-0"; echo "pvc-2|detached|unknown|shipli-u-anna/ordner" ;;
  *"get volumes.longhorn.io"*) val attached || echo detached ;;
  *"get replicas.longhorn.io"*) for n in 1 2 3; do echo "pvc-1|shipli-$n|2026-12-01|"; done; val replicas; true ;;
  *"get clusters.postgresql.cnpg.io -A"*) echo "shipli-system/shipli-db|2|2"; echo "shipli-u-anna/blog-db|1|$(val blogdb || echo 1)"; echo "shipli-u-anna/shop-db|2|$(val shopdb || echo 2)" ;;
  *"get jobs"*) val jobs; true ;;
  "get deploy -A"*) echo "zot/zot-0|1|1"; echo "shipli-u-anna/kaputt|1|" ;;
  "get ds -A"*) echo "kube-system/traefik|3|3" ;;
  "get pod -A -l cnpg.io/instanceRole=primary"*spec.nodeName=shipli-1*) echo "shipli-u-anna|blog-db-1|blog-db"; echo "shipli-system|shipli-db-1|shipli-db" ;;
  "get pod -A --field-selector status.phase=Running"*) echo "zot|zot-0-abc|zot-pvc-zot-0"; echo "kube-system|coredns-abc|"; echo "shipli-u-anna|blog-1|"; echo "shipli-system|shipli-abc|" ;;
  "cordon "*) log "cordon $(node)"; echo true > "$C/cordoned.$(node)" ;;
  "uncordon "*) log "uncordon $(node)"; echo > "$C/cordoned.$(node)" ;;
  "drain "*) log "drain $(node)"; [ "$(val fail)" = "drain $(node)" ] && { echo "Cannot evict pod" >&2; exit 1; }
    [ "$(val fail)" = "ctrl-c $(node)" ] && kill -INT "$(val pid)"; true ;;
  *"delete pod"*|*"delete deploy"*) log "$args" ;;
  *"get pod -l cnpg.io/cluster=shipli-db"*) echo pod/shipli-db-1 ;;
  *"get pod -l cnpg.io/cluster=shop-db,cnpg.io/instanceRole=primary"*) echo pod/shop-db-1 ;;
  "-n shipli-u-anna exec pod/shop-db-1 "*pg_log_standby_snapshot*) log "wake shop-db"; echo 2 > "$C/shopdb" ;;
  *"exec"*"count(*) FROM deployments"*) echo 0 ;;
  *pg_dump*) log pg_dump; [ "$(val fail)" = pg_dump ] && exit 1; echo PGDMP ;;
  *pg_restore*) cat >/dev/null ;;
  *seal.ts*) [ "$(val fail)" != seal ] ;;
  *"get deploy shipli"*) val image ;;
  *"get statefulset postgres"*) [[ $args = *ignore-not-found* ]] ;;
  *"get helmchart zot"*) exit 1 ;;
  *"get secret"*) echo eA== ;;
  "apply -f -") y=$(cat); i=$(sed -n 's/^ *image: *//p' <<<"$y" | head -1)
    [ -n "$i" ] && { echo "$i" > "$C/image"; log "apply $i$(grep -q 'Manifest von v1' <<<"$y" && echo ' altes Manifest')"; }; true ;;
  *"rollout status deploy/shipli "*) [[ $(val image) != *kaputt* ]] || { echo "timed out waiting" >&2; exit 1; } ;;
  *"get deploy,statefulset"*) echo deployment.apps/zot-0 ;;
  *"get pod -l app=shipli"*) echo pod/shipli-abc ;;
  *logs*) echo "Letzte Zeile vor dem Absturz" ;;
esac`);
  stub('curl', `
case "$*" in
  *releases/latest*) echo "{\\"tag_name\\": \\"$(val latest)\\"}" ;;
  *codeload*) log "download \${!#}"; cat "$C/release.tgz" ;;
  *ghcr.io/*) [ ! -e "$C/kein-image" ] || exit 22 ;;&
  *ghcr.io/token*) echo '{"token":"x"}' ;;
  *ghcr.io/v2/*) t=\${!#}; printf 'docker-content-digest: sha256:%s\\r\\n' "\${t##*/}" ;;
  *:30500*) echo -n 401 ;;
  *) case $(val image) in *stumm*) echo -n 503 ;; *) echo -n 200 ;; esac ;;
esac`);
  const go = async (script: string, args: string[] = [], env: Record<string, string> = {}, input = '') => {
    writeFileSync(join(dir, 'calls'), '');
    const p = spawn('bash', [script, ...args], {
      env: { NODE_ENV: 'test', PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: join(dir, 'home'), SHIPLI_ENV: config, ...env } });
    set('pid', String(p.pid));
    let out = '';
    for (const stream of [p.stdout, p.stderr]) stream.setEncoding('utf8').on('data', (text) => { out += text; });
    p.stdin.on('error', () => {}); // das Skript darf enden, ohne die Eingabe zu lesen
    p.stdin.end(input);
    const [status] = await once(p, 'close');
    return { out, status: status as number, steps: readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').filter(Boolean) };
  };
  return { dir, config, set, get, go, update: (env = {}, input = '') => go('infra/update-nodes.sh', [], env, input) };
}
const target = readFileSync('infra/k3s-node.sh', 'utf8').match(/^K3S_VERSION=(.*)$/m)![1];
const node = (n: number, snapshot: number, ...drain: string[]) => [`snapshot ${snapshot}`, `cordon ${n}`, ...drain, `drain ${n}`, `apt ${n}`, `k3s ${n}`, `reboot ${n}`, `uncordon ${n}`];
// die Datenbank mit einer Instanz verschiebt das Skript selbst, die mit zweien schaltet CloudNativePG um
const singleDb = '-n shipli-u-anna delete pod blog-db-1 --timeout=300s';

// Neue Version über den Installer, so wie `shipli update <version>` nach dem Herunterladen
function release(t: { after(fn: () => void): void }) {
  const c = cluster(t, 3);
  const old = join(c.dir, 'home/shipli/v1');
  for (const d of ['infra', 'deploy']) cpSync(d, join(old, d), { recursive: true });
  // v1 kennt den Dienst zum Wiederherstellen noch nicht
  const manifest = readFileSync('deploy/shipli.yaml', 'utf8').split('\n---\n').filter((d) => !/^kind: Deployment\nmetadata:\n  name: wiederherstellen$/m.test(d)).join('\n---\n');
  writeFileSync(join(old, 'deploy/shipli.yaml'), `# Manifest von v1\n${manifest}`);
  symlinkSync(old, join(c.dir, 'home/shipli/current'));
  return { ...c, old, dumps: () => (existsSync(join(c.dir, 'config/dumps')) ? readdirSync(join(c.dir, 'config/dumps')) : []),
    update: (version: string, env = {}) => c.go('install/proxmox.sh', ['update', version], { SHIPLI_FETCHED: '1', SHIPLI_VERSION: version, ...env }) };
}

// nebeneinander, jeder Test hat seinen eigenen Cluster
describe('Updates', { concurrency: 4 }, () => {
  test('update-nodes: eine Node nach der anderen, Snapshot auf einer anderen, danach nichts mehr zu tun', async (t) => {
    const c = cluster(t, 3);
    const r = await c.update();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.steps, [...node(1, 2, singleDb), ...node(2, 3), ...node(3, 1)]);
    for (const n of [1, 2, 3]) assert.deepEqual([c.get(`version.${n}`), c.get(`cordoned.${n}`), c.get(`marker.${n}`)], [target, '', '0']);
    const again = await c.update();
    assert.match(again.out, /All nodes are up to date/);
    assert.deepEqual(again.steps, []);
  });

  test('update-nodes: ohne reboot-required kein Neustart, dafür nimmt kube-vip seine Adressen neu', async (t) => {
    const c = cluster(t, 3);
    for (const n of [1, 2, 3]) c.set(`reboot.${n}`, '0');
    const r = await c.update();
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.steps.some((s) => s.startsWith('reboot')), r.steps.join('\n'));
    assert.equal(r.steps.filter((s) => s.includes('kube-vip-ds')).length, 3);
  });

  test('update-nodes: ein ungesunder Cluster bleibt unberührt', async (t) => {
    const cases: [string, (c: ReturnType<typeof cluster>) => void, RegExp][] = [
      ['Volume ohne alle Kopien', (c) => c.set('volume', 'degraded'), /volume pvc-1 \(zot\/zot-pvc-zot-0\) is degraded/],
      ['Node nicht bereit', (c) => c.set('ready.3', 'False'), /node shipli-3 is not ready/],
      ['etcd', (c) => c.set('etcd', 'kaputt'), /etcd does not answer on 10\.0\.80\.11/],
      ['zu wenig Platz', (c) => c.set('space', '900'), /not enough space on shipli-1: 900 MB/],
      ['von Hand gesperrt', (c) => c.set('cordoned.2', 'true'), /shipli-2 is cordoned, and not by this command/],
      ['laufender Build', (c) => c.set('jobs', '1'), /builds are still running after 20 min/],
      ['einzige Kopie eines abgelösten Volumes', (c) => c.set('replicas', 'pvc-2|shipli-1|2026-12-01|\npvc-2|shipli-2|2026-12-01|2026-12-02\n'), /Waiting until Longhorn has copied[\s\S]*only good copy[\s\S]*pvc-2/],
      ['zwei Minor-Versionen zurück', (c) => c.set('version.2', 'v1.34.9+k3s1'), /shipli-2 runs k3s v1\.34\.9\+k3s1[\s\S]*Update to v1\.35/],
      ['Snapshot gescheitert', (c) => c.set('fail', 'snapshot'), /etcd snapshot failed/],
      ['Node ohne SSH', (c) => c.set('down.3', '1'), /10\.0\.80\.13 cannot be checked over SSH/],
    ];
    for (const [name, breakIt, message] of cases) {
      await t.test(name, async (t) => {
        const c = cluster(t, 3);
        breakIt(c);
        const r = await c.update();
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, message);
        assert.deepEqual(r.steps.filter((s) => !s.startsWith('snapshot')), []);
      });
    }
  });

  test('update-nodes: k3s geht nie zurück, die Pakete kommen trotzdem', async (t) => {
    const c = cluster(t, 3);
    for (const n of [1, 2, 3]) c.set(`version.${n}`, 'v1.37.1+k3s1');
    const r = await c.update();
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /newer than/);
    assert.ok(!r.steps.some((s) => s.startsWith('k3s')) && r.steps.includes('apt 2'), r.steps.join('\n'));
  });

  test('update-nodes: die kaputte Datenbank eines Users hält nichts auf', async (t) => {
    const c = cluster(t, 3);
    c.set('blogdb', '0');
    const r = await c.update();
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /shipli-u-anna\/blog-db does not run already now/);
  });

  // ohne Schreibzugriffe kommt sie nach einem Neustart nie von selbst zurück
  test('update-nodes: die hängende Replika einer unbenutzten Datenbank wird angestossen', async (t) => {
    const c = cluster(t, 3);
    c.set('shopdb', '1');
    const r = await c.update();
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /waiting: database shipli-u-anna\/shop-db: 1 of 2 instances ready/);
    assert.deepEqual(r.steps, ['wake shop-db', ...node(1, 2, singleDb), ...node(2, 3), ...node(3, 1)]);
    // ohne Primary gibt es niemanden zum Anstossen
    c.set('shopdb', '0');
    for (const n of [1, 2, 3]) c.set(`packages.${n}`, '1');
    const dead = await c.update();
    assert.equal(dead.status, 1, dead.out);
    assert.match(dead.out, /not healthy, shipli-1 was not touched/);
    assert.deepEqual(dead.steps, []);
  });

  test('update-nodes: nach einem Abbruch ist keine Node gesperrt, der nächste Lauf macht dort weiter', async (t) => {
    for (const step of ['drain 2', 'ctrl-c 2', 'apt 2', 'k3s 2']) {
      await t.test(step, async (t) => {
        const c = cluster(t, 3);
        c.set('fail', step);
        const r = await c.update();
        assert.equal(r.status, step === 'ctrl-c 2' ? 130 : 1, r.out);
        assert.equal(r.steps.at(-1), 'uncordon 2');
        assert.match(r.out, /Stopped while updating shipli-2[\s\S]*continues with shipli-2/);
        assert.deepEqual([c.get('cordoned.2'), c.get('marker.2'), c.get('version.3')], ['', '1', 'v1.36.6+k3s1']);
        c.set('fail', '');
        const again = await c.update();
        assert.equal(again.status, 0, again.out);
        assert.ok(!again.steps.some((s) => s.endsWith(' 1') && !s.startsWith('snapshot')), again.steps.join('\n'));
        assert.deepEqual([1, 2, 3].map((n) => c.get(`version.${n}`)), [target, target, target]);
        assert.deepEqual([1, 2, 3].map((n) => c.get(`marker.${n}`)), ['0', '0', '0']);
      });
    }
  });

  // Strom weg mitten in der Installation von k3s: niemand hat aufgeräumt
  test('update-nodes: angefangene Node, die nicht bereit ist, kommt zuerst dran und wird nicht mehr geleert', async (t) => {
    const c = cluster(t, 3);
    for (const [k, v] of Object.entries({ marker: '1', cordoned: 'true', ready: 'Unknown', active: '0' })) c.set(`${k}.2`, v);
    // ihre Kopie fehlt: das darf hier nicht aufhalten, die nächste Node aber schon
    c.set('volume', 'degraded');
    c.set('heals', '4');
    const r = await c.update();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.steps, ['snapshot 3', 'cordon 2', 'apt 2', 'k3s 2', 'reboot 2', 'uncordon 2', ...node(1, 2, singleDb), ...node(3, 1)]);
    assert.match(r.out, /waiting: volume pvc-1[\s\S]*shipli-2 is up to date[\s\S]*== shipli-1/);
  });

  test('update-nodes: kommt die Node nicht mehr hoch und antwortet die API nicht, steht da, was zu tun ist', async (t) => {
    const c = cluster(t, 3);
    c.set('fail', 'drain 1');
    writeFileSync(join(c.dir, 'bin', 'kubectl'), readFileSync(join(c.dir, 'bin', 'kubectl'), 'utf8').replace('"uncordon "*)', '"uncordon "*) exit 1'));
    const r = await c.update();
    assert.equal(r.status, 1);
    assert.match(r.out, /still closed for new pods.*ssh ubuntu@10\.0\.80\.12 sudo k3s kubectl uncordon shipli-1/);
  });

  test('update-nodes mit einer VM: fragt zuerst, leert die Node nicht und beendet vor dem Neustart die Pods mit Volume', async (t) => {
    const c = cluster(t, 1);
    const no = await c.update({}, 'n\n');
    assert.equal(no.status, 1);
    assert.match(no.out, /offline for a few minutes/);
    assert.deepEqual(no.steps, []);
    const r = await c.update({ SHIPLI_YES: '1' });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.steps, ['snapshot 1', 'apt 1', 'k3s 1', 'cordon 1', '-n zot delete pod zot-0-abc --wait=false', '-n shipli-u-anna delete pod blog-1 --wait=false', '-n shipli-system delete pod shipli-abc --wait=false', 'reboot 1', 'uncordon 1']);
  });

  test('update-nodes mit einer VM: k3s kam beim ersten Lauf nicht mehr hoch', async (t) => {
    const c = cluster(t, 1);
    for (const [k, v] of Object.entries({ marker: '1', ready: 'Unknown', active: '0', packages: '0', reboot: '0' })) c.set(`${k}.1`, v);
    const r = await c.update({ SHIPLI_YES: '1' });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.steps.slice(0, 2), ['apt 1', 'k3s 1']);
  });

  test('update: erst Dump und Snapshot, dann ausrollen; am Schluss der Hinweis auf veraltete Nodes', async (t) => {
    const c = release(t);
    const r = await c.update('v2');
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.steps, ['pg_dump', 'snapshot 1', 'manifests 1', 'apply ghcr.io/lueli11/shipli@sha256:v2']);
    assert.match(r.out, /The nodes are out of date:\n {2}shipli-1: k3s v1\.36\.6\+k3s1 -> [\s\S]*shipli update-nodes/);
    assert.match(readFileSync(c.config, 'utf8'), /^SHIPLI_VERSION=v2$/m);
    assert.equal(c.dumps().length, 1);
    assert.match(c.dumps()[0], /^shipli-v1-\d{8}T\d{6}Z\.dump$/);
  });

  test('update: ohne Dump oder Snapshot wird nichts geändert', async (t) => {
    for (const fail of ['pg_dump', 'snapshot']) {
      const c = release(t);
      c.set('fail', fail);
      const r = await c.update('v2');
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /nothing was changed/);
      assert.ok(!r.steps.some((s) => /^(manifests|apply)/.test(s)), r.steps.join('\n'));
      assert.match(readFileSync(c.config, 'utf8'), /^SHIPLI_VERSION=v1$/m);
    }
  });

  test('update: wird die neue Version nicht bereit oder antwortet sie nicht, kommt die alte samt Manifest zurück', async (t) => {
    for (const version of ['v2-kaputt', 'v2-stumm']) {
      await t.test(version, async (t) => {
        const c = release(t);
        const r = await c.update(version);
        assert.equal(r.status, 1, r.out);
        assert.deepEqual(r.steps.slice(-3), [`apply ghcr.io/lueli11/shipli@sha256:${version}`, 'apply ghcr.io/lueli11/shipli@sha256:alt altes Manifest', '-n shipli-system delete deploy wiederherstellen --ignore-not-found']);
        assert.match(r.out, /Letzte Zeile vor dem Absturz[\s\S]*back on the previous version[\s\S]*did NOT happen, the configuration still names v1[\s\S]*Database dump from before/);
        assert.match(readFileSync(c.config, 'utf8'), /^SHIPLI_VERSION=v1$/m);
        assert.equal(readFileSync(join(c.dir, 'home/shipli/current/deploy/shipli.yaml'), 'utf8').split('\n')[0], '# Manifest von v1');
      });
    }
  });

  test('update: scheitert erst die Nacharbeit, bleibt die neue Version, und die Konfiguration nennt sie', async (t) => {
    const c = release(t);
    c.set('fail', 'seal');
    const r = await c.update('v2');
    assert.equal(r.status, 3, r.out);
    assert.match(r.out, /running and answers, but the last step failed/);
    assert.equal(c.get('image'), 'ghcr.io/lueli11/shipli@sha256:v2');
    assert.match(readFileSync(c.config, 'utf8'), /^SHIPLI_VERSION=v2$/m);
  });

  test('update: trägt den Cron für die Oberfläche ein, lässt alles andere stehen, und auskommentiert bleibt auskommentiert', async (t) => {
    const c = release(t);
    await c.update('v2');
    const line = new RegExp(`^\\* \\* \\* \\* \\* SHIPLI_ENV=${c.config} bash ${c.dir}/home/shipli/current/install/proxmox\\.sh check-update >/dev/null 2>&1$`, 'm');
    assert.match(c.get('crontab'), line);
    for (const before of ['0 3 * * * backup', `0 3 * * * backup\n#* * * * * bash /root/shipli/current/install/proxmox.sh check-update`]) {
      c.set('crontab', `${before}\n`);
      await c.update('v2');
      await c.update('v2');
      const now = c.get('crontab');
      assert.ok(now.startsWith(before), now);
      assert.equal(now.match(/check-update/g)!.length, 1);
    }
    // nicht lesbar heisst nicht leer
    c.set('crontab', '0 3 * * * backup\n');
    c.set('crontab-kaputt', '1');
    const r = await c.update('v2');
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /update button in the interface stays off: cannot open/);
    assert.equal(c.get('crontab'), '0 3 * * * backup');
  });
});

// Updates aus der Oberfläche, mit einer eigenen Datenbank in einem echten Postgres: updates gibt es nur einmal pro Shipli
const ownDb = !pg ? 'DATABASE_URL fehlt' : psql(pg, 'SELECT rolcreatedb OR rolsuper FROM pg_roles WHERE rolname = current_user').stdout?.trim() !== 't' && 'psql fehlt oder darf keine Datenbank anlegen';
let orders = 0;
function ordered(t: { after(fn: () => void): void }, running = 'v0.5.1', latest = 'v0.5.2') {
  const name = `shipli_updates_${process.pid}_${orders++}`;
  assert.equal(psql(pg!, `CREATE DATABASE ${name}`).stderr, '');
  const url = Object.assign(new URL(pg!), { pathname: `/${name}` }).href;
  t.after(() => { psql(pg!, `DROP DATABASE ${name} WITH (FORCE)`); });
  assert.equal(spawnSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-f', 'db/schema.sql', url], { encoding: 'utf8' }).status, 0);
  const c = release(t);
  c.set('latest', latest);
  // ohne Pause fragte die Meldung des Stands die Datenbank pausenlos
  writeFileSync(join(c.dir, 'bin/sleep'), '#!/bin/bash\nexec /bin/sleep 0.3\n');
  // das Release ist der Stand hier
  assert.equal(spawnSync('tar', ['-czf', join(c.dir, 'cluster/release.tgz'), '--transform', 's,^,shipli/,', 'install', 'infra', 'deploy']).status, 0);
  const q = (sql: string) => { const r = psql(url, sql); assert.equal(r.stderr, ''); return r.stdout.trim(); };
  const setVersion = (v: string) => writeFileSync(c.config, readFileSync(c.config, 'utf8').replace(/^SHIPLI_VERSION=.*$/m, `SHIPLI_VERSION=${v}`));
  setVersion(running);
  return { ...c, q, setVersion, version: () => /^SHIPLI_VERSION=(.*)$/m.exec(readFileSync(c.config, 'utf8'))![1],
    order: () => q('INSERT INTO updates DEFAULT VALUES'), last: () => q('SELECT status, version, automatic FROM updates ORDER BY id DESC LIMIT 1'), log: () => q('SELECT log FROM updates ORDER BY id DESC LIMIT 1'),
    check: () => c.go('install/proxmox.sh', ['check-update'], { TEST_DB: url }) };
}

describe('Updates aus der Oberfläche', { concurrency: 4, skip: ownDb || (process.platform !== 'linux' && 'braucht GNU tar und flock') }, () => {
  test('ohne Auftrag meldet sich der Rechner nur, mit einem läuft derselbe Weg wie bei shipli update', async (t) => {
    const c = ordered(t);
    assert.deepEqual((await c.check()).steps, []);
    assert.equal(c.q("SELECT (value #>> '{}')::timestamptz > now() - interval '1 minute' FROM settings WHERE key = 'updater'"), 't');

    // eine Version im Auftrag zählt nicht, die sagt GitHub
    c.q("INSERT INTO updates (version) VALUES ('v0.5.9')");
    const r = await c.check();
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.steps, ['download https://codeload.github.com/lueli11/shipli/tar.gz/v0.5.2', 'pg_dump', 'snapshot 1', 'manifests 1', 'apply ghcr.io/lueli11/shipli@sha256:v0.5.2']);
    assert.equal(c.last(), 'done|v0.5.2|f');
    assert.equal(c.version(), 'v0.5.2');
    assert.match(c.log(), /Saving the Shipli database and etcd …[\s\S]*Shipli is running with ghcr/);
    assert.equal(c.q('SELECT count(*) FROM updates WHERE finished_at IS NULL'), '0');
    assert.deepEqual((await c.check()).steps, [], 'nur einmal');
  });

  test('ein grosses Release geht mit dem Knopf auch', async (t) => {
    const c = ordered(t, 'v0.5.1', 'v0.6.0');
    c.order();
    await c.check();
    assert.equal(c.last(), 'done|v0.6.0|f');
  });

  test('nur neuere, offizielle Releases, und erst wenn ihr Image da ist', async (t) => {
    const c = ordered(t);
    for (const [running, latest, why] of [
      ['v0.5.2', 'v0.5.2', /not newer/], ['v0.5.10', 'v0.5.9', /not newer/], ['main', 'v0.5.2', /not newer/], ['v0.5.1', 'v0.6.0-rc.1', /did not say/],
      ['v0.5.1', "v0.5.2'; DROP TABLE updates; --", /did not say/], ['v0.5.1', '../v0.5.2', /did not say/], ['v0.5.1', '', /did not say/],
    ] as const) {
      c.setVersion(running);
      c.set('latest', latest);
      c.order();
      const r = await c.check();
      assert.deepEqual(r.steps, [], `${running} -> ${latest}`);
      assert.equal(c.last(), 'failed||f', `${running} -> ${latest}`);
      assert.match(c.log(), why);
      assert.equal(c.version(), running);
    }
    c.setVersion('v0.5.2-rc.1');
    c.set('latest', 'v0.5.2');
    c.set('kein-image', '1');
    c.order();
    assert.deepEqual((await c.check()).steps, []);
    assert.match(c.log(), /image of v0\.5\.2 is not there yet/);
    rmSync(join(c.dir, 'cluster/kein-image'));
    c.order();
    await c.check();
    assert.equal(c.last(), 'done|v0.5.2|f', 'eine Testversion ist älter als ihr Release');
  });

  test('scheitert das Update, steht der Grund da, und die Konfiguration bleibt', async (t) => {
    const c = ordered(t);
    c.set('fail', 'pg_dump');
    c.order();
    await c.check();
    assert.equal(c.last(), 'failed|v0.5.2|f');
    assert.equal(c.q("SELECT (value #>> '{}')::timestamptz >= finished_at FROM settings, updates WHERE key = 'updater'"), 't', 'auch nach einem langen Update geht der Knopf gleich wieder');
    assert.match(c.log(), /nothing was changed/);
    assert.equal(c.version(), 'v0.5.1');
  });

  test('automatisch: nur eingeschaltet, nur kleine Releases, höchstens einmal pro Stunde und jedes nur einmal', async (t) => {
    const c = ordered(t, 'v0.5.1', 'v0.6.0');
    const again = () => rmSync(join(c.dir, 'config/update-checked'), { force: true });
    await c.check();
    assert.ok(!existsSync(join(c.dir, 'config/update-checked')), 'ausgeschaltet fragt es GitHub nicht');
    c.q("INSERT INTO settings (key, value) VALUES ('auto-update', 'true')");
    await c.check();
    assert.equal(c.last(), '', 'ein grosses nie');
    c.set('latest', 'v0.5.2');
    await c.check();
    assert.equal(c.last(), '', 'erst nach einer Stunde wieder');
    again();
    c.set('fail', 'pg_dump');
    await c.check();
    assert.equal(c.last(), 'failed|v0.5.2|t');
    again();
    c.set('fail', '');
    assert.deepEqual((await c.check()).steps, [], 'ein gescheitertes nicht jede Stunde wieder');
    again();
    c.set('latest', 'v0.5.3');
    await c.check();
    assert.equal(c.last(), 'done|v0.5.3|t');
    assert.equal(c.version(), 'v0.5.3');
  });

  test('abgebrochene und liegen gebliebene Aufträge enden, statt den Knopf zu sperren oder später zu überraschen', async (t) => {
    const c = ordered(t);
    c.q("INSERT INTO updates (status, log) VALUES ('running', 'bis hier')");
    assert.deepEqual((await c.check()).steps, []);
    assert.equal(c.last(), 'failed||f');
    assert.match(c.log(), /^bis hier\nInterrupted/);
    c.q("INSERT INTO updates (created_at) VALUES (now() - interval '16 minutes')");
    assert.deepEqual((await c.check()).steps, []);
    assert.match(c.log(), /Nobody picked this up/);
  });

  test('nie zwei gleichzeitig: check-update lässt den Auftrag liegen, shipli update wartet kurz', async (t) => {
    const c = ordered(t);
    c.order();
    const holder = spawn('bash', ['-c', `exec 8> "${join(c.dir, 'config/busy.lock')}"; flock 8; echo ok; read -r _`], { stdio: ['pipe', 'pipe', 'inherit'] });
    await once(holder.stdout!, 'data');
    assert.deepEqual((await c.check()).steps, []);
    assert.equal(c.last(), 'waiting||f');
    const manual = c.update('v2');
    const first = await Promise.race([manual.then(() => 'fertig'), new Promise((r) => setTimeout(() => r('wartet'), 1500))]);
    assert.equal(first, 'wartet');
    holder.stdin!.end('\n');
    assert.equal((await manual).status, 0);
  });
});

test('Installer: langsame Platte warnt und stellt auf einen Build aufs Mal', (t) => {
  const measure = (result: string) => run(t, 'infra/disk-check.sh', {}, { ssh: `cat >/dev/null; ${result}` }, ['10.0.80.11']).out;
  assert.match(measure('echo "2340 4100"'), /less than 2\.3 ms, fast enough/);
  assert.match(measure('echo "10000 480"'), /WARNING: .*too slow for etcd: .* 10\.0 ms/);
  assert.match(measure('exit 1'), /could not be measured/);
  const fn = readFileSync('install/proxmox.sh', 'utf8').match(/^check_disks\(\)[\s\S]*?^}$/m)![0];
  const dir = mkdtempSync(join(tmpdir(), 'shipli-disk-'));
  t.after(() => rmSync(dir, { recursive: true }));
  mkdirSync(join(dir, 'infra'));
  // 11 läuft schon, 12 ist langsam, 13 nicht messbar
  writeFileSync(join(dir, 'infra/disk-check.sh'), '#!/bin/bash\necho "gemessen $1"; case $1 in *12) exit 1;; *13) exit 2;; esac\n');
  chmodSync(join(dir, 'infra/disk-check.sh'), 0o755);
  const bash = (builds: string) => spawnSync('bash', ['-c', `set -euo pipefail
src=${dir} SHIPLI_ENV=x SHIPLI_CONCURRENT_BUILDS=${builds}; nodes=(10.0.80.11 10.0.80.12 10.0.80.13)
vssh() { [ "$1" = 10.0.80.11 ]; }; yesno() { echo "Frage: $1"; }; save() { echo "gespeichert $SHIPLI_CONCURRENT_BUILDS"; }
${fn}
check_disks`], { encoding: 'utf8' }).stdout;
  assert.match(bash(''), /^gemessen 10\.0\.80\.12\ngemessen 10\.0\.80\.13\nFrage: Slow disk on: 10\.0\.80\.12\.[\s\S]*gespeichert 1/);
  assert.doesNotMatch(bash('2'), /Frage|gespeichert/);
});
