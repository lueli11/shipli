import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Die Skripte laufen mit einer erfundenen Konfiguration, und im PATH stehen Attrappen vor den echten Programmen:
// nichts davon erreicht einen Server. Jede Attrappe schreibt ihre Argumente nach calls.
function run(t: { after(fn: () => void): void }, script: string, config: Record<string, string>, stubs: Record<string, string>) {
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
  const r = spawnSync('bash', [script], { env, encoding: 'utf8' });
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
