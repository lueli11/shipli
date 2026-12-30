import { sql } from './db.ts';
import { verifyPassword, type User } from './auth.ts';
import { backupProblems } from './backup.ts';
import { checkDns, testDomain, type Light } from './domains.ts';
import { githubApp, listRepos } from './github.ts';
import type { T } from './i18n.ts';
import { testOutside } from './outside.ts';

// Checkliste für neue Konten auf der Startseite. Nichts davon wird abgehakt: jeder Schritt schaut nach, ob es stimmt.

export type Step =
  | { key: 'password' | 'project' | 'friends' | 'backup'; done: boolean }
  | { key: 'https'; done: boolean; host: string; dns?: Light }
  | { key: 'github'; done: boolean; created: boolean }
  | { key: 'domain'; done: boolean; projectId?: number };

const backupOk = async () => !!process.env.SHIPLI_BACKUP_TARGET && !(await backupProblems()).length;

/** undefined: ausgeblendet. */
export async function firstSteps(user: User, dns: (host: string) => Promise<Light> = checkDns): Promise<Step[] | undefined> {
  const [row] = await sql<{ steps_hidden: boolean; password_hash: string; installed: boolean | null; live: boolean; project: number | null; domain: boolean; outside: string | null; others: boolean }[]>`
    SELECT u.steps_hidden, u.password_hash,
      (SELECT installation_id IS NOT NULL FROM github_apps WHERE user_id = u.id) AS installed,
      EXISTS (SELECT 1 FROM projects p WHERE p.user_id = u.id AND (SELECT true FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY -id LIMIT 1)) AS live,
      (SELECT min(id) FROM projects WHERE user_id = u.id) AS project,
      EXISTS (SELECT 1 FROM domains d JOIN projects p ON p.id = d.project_id WHERE p.user_id = u.id AND d.reached_at IS NOT NULL) AS domain,
      (SELECT value->>'host' FROM settings WHERE key = 'outside') AS outside,
      EXISTS (SELECT 1 FROM users WHERE id <> u.id) OR EXISTS (SELECT 1 FROM invites) AS others
    FROM users u WHERE u.id = ${user.id}`;
  if (!row || row.steps_hidden) return undefined;
  const steps: Step[] = [];
  const { SHIPLI_ADMIN_EMAIL: email, SHIPLI_ADMIN_PASSWORD: initial, SHIPLI_APP_URL: url = '' } = process.env;
  // das Initialpasswort steht im Klartext auf dem Rechner, auf dem der Installer lief
  if (user.is_admin && initial && email?.trim().toLowerCase() === user.email) {
    steps.push({ key: 'password', done: !(await verifyPassword(initial, row.password_hash)) });
  }
  // beendet ein Proxy davor TLS (SHIPLI_DOMAIN_SCHEME=https), braucht es das eigene Zertifikat nicht
  if (user.is_admin && url.startsWith('https://') && process.env.SHIPLI_DOMAIN_SCHEME !== 'https') {
    const host = new URL(url).hostname;
    // hakt erst der Test von aussen ab, er prüft auch das Zertifikat
    const done = row.outside === host;
    steps.push({ key: 'https', done, host, ...(!done && { dns: await dns(host) }) });
  }
  steps.push({ key: 'github', done: !!row.installed, created: row.installed !== null });
  steps.push({ key: 'project', done: row.live });
  steps.push({ key: 'domain', done: row.domain, projectId: row.project ?? undefined });
  if (user.is_admin) steps.push({ key: 'friends', done: row.others }, { key: 'backup', done: await backupOk() });
  return steps;
}

export async function hideFirstSteps(userId: number): Promise<void> {
  await sql`UPDATE users SET steps_hidden = true WHERE id = ${userId}`;
}

/** Der Knopf „Testen“: schaut genauer hin als die Liste und sagt, woran es liegt. */
export async function testStep(user: User, key: string, t: T, dns = checkDns, outside = testOutside): Promise<{ ok: boolean; text: string }> {
  const step = (await firstSteps(user, dns))?.find((s) => s.key === key);
  if (!step) throw new Error('Diesen Schritt gibt es nicht (mehr), lade die Seite neu');
  const no = (text: string) => ({ ok: false, text });
  const yes = (text: string) => ({ ok: true, text });
  switch (step.key) {
    case 'password': return step.done ? yes(t('Das Passwort aus der Installation gilt nicht mehr')) : no(t('Das Passwort aus der Installation gilt noch'));
    case 'https': {
      const light = step.dns ?? (await dns(step.host));
      if (light.state !== 'ok') return no(`${t('DNS von {0}:', step.host)} ${t(light.text)}`);
      const result = await outside(step.host, true, t);
      if (result.ok) await sql`INSERT INTO settings (key, value) VALUES ('outside', ${sql.json({ host: step.host })}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
      else await sql`DELETE FROM settings WHERE key = 'outside'`;
      return result;
    }
    case 'github': {
      const app = await githubApp(user.id);
      if (!app) return no(t('Noch keine GitHub App erstellt'));
      if (!app.installation_id) return no(t('Die App ist erstellt, aber noch nicht installiert'));
      const repos = await listRepos(app);
      return repos.length ? yes(t('GitHub antwortet, freigegebene Repos: {0}', repos.length)) : no(t('GitHub antwortet, aber es ist kein Repo freigegeben'));
    }
    case 'project': {
      const [last] = await sql<{ name: string; status: string | null }[]>`
        SELECT p.name, d.status FROM projects p
        LEFT JOIN LATERAL (SELECT id, status FROM deployments WHERE project_id = p.id ORDER BY -id LIMIT 1) d ON true
        WHERE p.user_id = ${user.id} ORDER BY d.id DESC NULLS LAST LIMIT 1`;
      if (step.done) return yes(t('Mindestens ein Projekt ist ausgerollt'));
      if (!last) return no(t('Noch kein Projekt angelegt'));
      if (last.status === 'building') return no(t('Der Deploy von {0} läuft noch', last.name));
      return no(last.status ? t('Der letzte Deploy von {0} ist gescheitert, im Log steht warum', last.name) : t('{0} ist angelegt, aber noch nie deployt', last.name));
    }
    case 'domain': {
      // die mit Zertifikat zuerst, davon die Hauptdomain
      const [d] = await sql<{ id: number; project_id: number }[]>`
        SELECT d.id, d.project_id FROM domains d JOIN projects p ON p.id = d.project_id WHERE p.user_id = ${user.id}
        ORDER BY d.status = 'cert' DESC, d.is_primary DESC, d.id LIMIT 1`;
      return d ? testDomain(user, d.project_id, d.id, t, outside) : no(t('Noch keine Domain eingetragen'));
    }
    case 'friends': return step.done ? yes(t('Es gibt weitere Konten oder Einladungen')) : no(t('Noch niemand eingeladen'));
    case 'backup': {
      if (!process.env.SHIPLI_BACKUP_TARGET) return no(t('Es ist kein Ziel eingerichtet'));
      const problems = await backupProblems();
      return problems.length ? no(problems.map((p) => t(p)).join('. ')) : yes(t('Alle Backups sind aktuell'));
    }
  }
}
