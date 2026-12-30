import { CoreV1Api, type KubeConfig } from '@kubernetes/client-node';
import { countAttempt } from './auth.ts';
import { sql } from './db.ts';
import { crashMessage } from './deploy.ts';
import { pickLang, translator, type T } from './i18n.ts';
import type { Limits } from './limits.ts';
import { mailReady, sendMail } from './mail.ts';

// Mails an den Besitzer eines Projekts: bei einem Push schaut niemand dem Build zu, und Apps stürzen auch nachts ab.
// pro Adresse in 15 min; bei offener Registrierung ist sie nicht bestätigt und kann jemand anderem gehören
const MAX_MAILS = 5;

export const link = (path: string) => `${process.env.SHIPLI_APP_URL ?? 'http://localhost:3000'}${path}`;

type Recipient = { email: string; lang: string; mail_token: string };

/** false: für diese Adresse gab es gerade schon genug Mails. */
async function mail(to: Recipient, message: (t: T) => [subject: string, text: string]): Promise<boolean> {
  if (!(await countAttempt([[`mail:${to.email}`, MAX_MAILS]], Date.now()))) return false;
  const t = translator(pickLang(to.lang, null));
  const [subject, text] = message(t);
  await sendMail(to.email, subject, `${text}\n\n${t('Keine solchen Mails mehr: {0}', link(`/mails/${to.mail_token}`))}`);
  return true;
}

/** An den Besitzer, wenn er Mails will; false: nicht verschickt. */
export async function mailOwner(userId: number, message: Parameters<typeof mail>[1]): Promise<boolean> {
  if (!mailReady()) return false;
  try {
    const [to] = await sql<Recipient[]>`SELECT email, lang, mail_token FROM users WHERE id = ${userId} AND mails AND suspended_at IS NULL`;
    return !!to && (await mail(to, message));
  } catch (err) {
    console.warn(`Mail an User ${userId}: ${(err as Error).message}`);
    return false;
  }
}

/** Wirft nie: am Mailserver soll kein Deploy hängen. */
export async function mailFailedDeploy(id: number): Promise<void> {
  if (!mailReady()) return;
  try {
    const [d] = await sql<(Recipient & { project_id: number; name: string })[]>`
      SELECT u.email, u.lang, u.mail_token, p.id AS project_id, p.name FROM deployments d JOIN projects p ON p.id = d.project_id JOIN users u ON u.id = p.user_id
      WHERE d.id = ${id} AND u.mails AND u.suspended_at IS NULL`;
    if (d) await mail(d, (t) => [t('Shipli: Deploy von {0} fehlgeschlagen', d.name),
      t('Deploy #{0} von {1} ist fehlgeschlagen. Im Log steht, warum:\n{2}', id, d.name, link(`/projects/${d.project_id}?tab=deployments&deployment=${id}`))]);
  } catch (err) {
    console.warn(`Mail zu Deploy #${id}: ${(err as Error).message}`);
  }
}

/** Läuft mit der Messung (src/metrics.ts): Apps, die Kubernetes immer wieder neu starten muss, melden, höchstens einmal am Tag. */
export async function watchCrashes(kc: KubeConfig): Promise<void> {
  if (!mailReady()) return;
  const pods = (await kc.makeApiClient(CoreV1Api).listPodForAllNamespaces({ labelSelector: 'app.kubernetes.io/managed-by=shipli,shipli/project' })).items;
  for (const pod of pods) {
    const app = pod.status?.containerStatuses?.find((c) => c.name === 'app');
    if (app?.state?.waiting?.reason !== 'CrashLoopBackOff' || pod.metadata?.deletionTimestamp) continue;
    const { 'shipli/user': user, 'shipli/project': project } = pod.metadata!.labels!;
    // zuerst eintragen, dann mailen: der zweite Pod im Cluster-Modus und die nächste Runde melden es so nicht nochmals.
    // Nur nach einem geglückten Deploy, einen gescheiterten meldet schon mailFailedDeploy
    const [p] = await sql<(Limits & Recipient & { id: number })[]>`
      UPDATE projects p SET crash_mailed_at = now() FROM users u
      WHERE u.id = p.user_id AND u.name = ${user} AND p.name = ${project} AND u.mails AND u.suspended_at IS NULL AND NOT p.stopped
        AND (p.crash_mailed_at IS NULL OR p.crash_mailed_at < now() - interval '1 day')
        AND (SELECT status FROM deployments WHERE project_id = p.id ORDER BY id DESC LIMIT 1) = 'done'
      RETURNING p.id, u.email, u.lang, u.mail_token, u.cpu_limit, u.memory_limit, u.storage_limit, u.max_projects, u.volume_limit`;
    if (!p) continue;
    const sent = await mail(p, (t) => [t('Shipli: {0} stürzt immer wieder ab', project),
      t('{0}: {1}\n\nLog: {2}\n\nDiese Mail kommt höchstens einmal am Tag und nach einem neuen Deploy wieder.', project, t(crashMessage(app.lastState?.terminated, p)), link(`/projects/${p.id}?tab=logs&pod=${pod.metadata!.name}`))])
      .catch((err) => void console.warn(`Mail zum Absturz von ${user}/${project}: ${(err as Error).message}`));
    // nicht verschickt: die nächste Runde versucht es wieder
    if (!sent) await sql`UPDATE projects SET crash_mailed_at = NULL WHERE id = ${p.id}`;
  }
}
