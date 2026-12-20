import { backupProblems } from '../src/backup.ts';
import { mailReady } from '../src/mail.ts';
import { getT } from './i18n.ts';

/** Nur für Admins, auf jeder Seite: steht auch da, wenn keine Mail ankommt oder die Prüfung selbst stillsteht. */
export async function BackupNotice() {
  const t = await getT();
  const problems = await backupProblems();
  if (!problems.length) return null;
  return (
    <div className="notice-bad mb-3" role="alert">
      <p className="font-bold">{t('Bei den Backups stimmt etwas nicht')}</p>
      {problems.map((p) => <p key={p}>{t(p)}</p>)}
      {!mailReady() && <p>{t('Shipli kann keine Mails verschicken (SHIPLI_SMTP_URL fehlt)')}</p>}
    </div>
  );
}
