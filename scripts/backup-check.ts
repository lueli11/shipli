// Backup-Wächter, läuft stündlich als CronJob (deploy/shipli.yaml). Fehlt ein Backup, geht eine Nachricht an
// SHIPLI_ALERT_URL (POST mit Text, z. B. ein ntfy-Thema) und der Job endet mit Fehler.
import { BatchV1Api, CustomObjectsApi, KubeConfig } from '@kubernetes/client-node';
import { announce, message, overdue, type Source } from '../src/backup-check.ts';

if (!process.env.SHIPLI_BACKUP_TARGET) {
  console.log('Kein Backup-Ziel eingerichtet (SHIPLI_BACKUP_TARGET)');
  process.exit(0);
}

type Volume = { metadata: { name: string; creationTimestamp: string }; status?: { lastBackupAt?: string; kubernetesStatus?: { namespace?: string; pvcName?: string } } };
const date = (v?: string | Date) => (v ? new Date(v) : undefined);

async function sources(): Promise<Source[]> {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  const volumes = (await kc.makeApiClient(CustomObjectsApi).listNamespacedCustomObject({ group: 'longhorn.io', version: 'v1beta2', namespace: 'longhorn-system', plural: 'volumes' })) as { items: Volume[] };
  const dump = await kc.makeApiClient(BatchV1Api).readNamespacedCronJob({ name: 'shipli-db-dump', namespace: 'shipli-system' });
  return [
    ...volumes.items.map((v) => {
      const k = v.status?.kubernetesStatus;
      return { name: k?.pvcName ? `${k.namespace}/${k.pvcName}` : v.metadata.name, created: new Date(v.metadata.creationTimestamp), last: date(v.status?.lastBackupAt) };
    }),
    { name: 'database dump (shipli-db-dump)', created: new Date(dump.metadata!.creationTimestamp!), last: date(dump.status?.lastSuccessfulTime) },
  ];
}

const now = new Date();
const all = await sources();
const problems = overdue(all, now);
if (!problems.length) {
  console.log(`${all.length} Backups geprüft, alle aktuell`);
} else {
  const text = message(problems);
  console.error(text);
  process.exitCode = 1;
  if (announce(problems, now) && process.env.SHIPLI_ALERT_URL) {
    const res = await fetch(process.env.SHIPLI_ALERT_URL, { method: 'POST', body: text, headers: { Title: 'Shipli: backup missing', Priority: 'high' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`Nachricht nicht angekommen: ${res.status}`);
    console.error('Nachricht verschickt');
  }
}
