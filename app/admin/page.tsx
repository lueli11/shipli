import { notFound } from 'next/navigation';
import { getRegistration, listUsers } from '../../src/auth.ts';
import { mailReady } from '../../src/mail.ts';
import { folders, usage } from '../../src/metrics.ts';
import { deleteUserAction, setLimitsAction, setRegistrationAction, suspendUserAction } from '../actions.ts';
import { requireUser } from '../session.ts';
import { PageHead } from '../page-head.tsx';
import { Submit } from '../submit.tsx';
import { UsageBar, cores, gb } from '../usage-bar.tsx';
import { InviteForm } from './invite-form.tsx';
import { getT } from '../i18n.ts';

export default async function Admin({ searchParams }: { searchParams: Promise<{ error?: string; in?: string; saved?: string; warn?: string; user?: string }> }) {
  const t = await getT();
  const user = await requireUser();
  // 404 statt 403: Nicht-Admins sollen nicht erfahren, dass es die Seite gibt
  if (!user.is_admin) notFound();
  const q = await searchParams;
  const [users, all, registration, volumes] = await Promise.all([listUsers(), usage(), getRegistration(), folders()]);
  const byId = new Map(all.map((u) => [u.user_id, u]));
  const total = users.reduce((n, u) => n + u.projects, 0);
  return (
    <main>
      <PageHead icon="account" color="var(--t-project)" title={t('User')} question={t('{0} User, {1} Projekte', users.length, total)} />
      {q.saved === 'geloescht' && <p className="notice-ok mb-3" role="status">{t('Konto gelöscht.')}</p>}
      <div className="mb-3"><InviteForm /></div>
      <section id="registrierung" className="card mb-3 grid gap-3 p-4">
        <h2 className="font-display text-lg font-extrabold">{t('Registrierung')}</h2>
        <form action={setRegistrationAction} className="flex flex-wrap items-end gap-3">
          <label className="field min-w-64 flex-1"><span>{t('Wer darf ein Konto anlegen?')}</span>
            <select name="mode" defaultValue={registration}>
              <option value="invite">{t('Nur mit Einladung')}</option>
              <option value="email" disabled={!mailReady()}>{t('Alle, nach Bestätigung per E-Mail')}{mailReady() ? '' : t(' (SHIPLI_SMTP_URL fehlt)')}</option>
              <option value="open">{t('Alle, sofort ohne Bestätigung')}</option>
            </select>
          </label>
          <Submit className="btn" busy={t('Speichert …')}>{t('Speichern')}</Submit>
        </form>
        <p className="text-sm text-muted">{t('Neue Konten bekommen die Standardgrenzen (1 Kern, 2 GB RAM, 3 Projekte) und dürfen sofort Code bauen und laufen lassen.')}</p>
        {q.in === 'registrierung' && q.error && <p className="notice-bad" role="alert">{t(q.error)}</p>}
        {q.saved === 'registrierung' && <p className="notice-ok" role="status">{t('Gespeichert.')}</p>}
      </section>
      <ul className="grid gap-3">
        {users.map((u, i) => {
          const use = byId.get(u.id)!;
          const id = `u${u.id}`;
          return (
            <li key={u.id} id={id} className="card rise grid gap-4 p-4" style={{ ['--i' as string]: i + 1 }}>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="font-display text-lg font-extrabold">{u.name}</span>
                {u.is_admin && <span className="chip">Admin</span>}
                {u.suspended_at && <span className="chip">{t('gesperrt seit {0}', u.suspended_at.toLocaleDateString(t.locale))}</span>}
                <span className="min-w-0 flex-1 truncate text-sm text-muted">{u.email}</span>
                <span className="text-sm text-muted">{t('seit')} {u.created_at.toLocaleDateString(t.locale)}</span>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <UsageBar label="CPU" used={use.cpu} max={use.cpu_limit} format={cores} />
                <UsageBar label="RAM" used={use.memory} max={use.memory_limit} format={gb} />
                <UsageBar label={t('Speicher')} used={use.storage} max={use.storage_limit} format={gb} />
                <UsageBar label={t('Projekte')} used={use.projects} max={use.max_projects} format={String} />
                <UsageBar label={t('Ordner und DBs (zugeteilt)')} used={use.volume} max={use.volume_limit} format={gb} />
                {volumes.filter((v) => v.user_id === u.id).map((v) => <UsageBar key={v.project} label={t('Ordner von {0} (belegt)', v.project)} used={v.used} max={v.total} format={gb} />)}
                <UsageBar label={t('Bandbreite diesen Monat')} used={use.rx_month + use.tx_month} format={gb} />
              </div>
              {q.in === id && q.error && <p className="notice-bad" role="alert">{t(q.error)}</p>}
              {q.saved === String(u.id) && (q.warn
                ? <p className="notice-warn" role="status">{t('Gespeichert.')} {t(q.warn)}</p>
                : <p className="notice-ok" role="status">{t('Gespeichert und im Cluster angewendet.')}</p>)}
              {q.user === String(u.id) && q.saved === 'gesperrt' && <p className="notice-ok" role="status">{t('Konto gesperrt, alle Apps sind gestoppt.')}</p>}
              {q.user === String(u.id) && q.saved === 'entsperrt' && <p className="notice-ok" role="status">{t('Konto entsperrt, die Apps starten wieder.')}</p>}
              <form action={setLimitsAction} className="grid grid-cols-2 gap-3 sm:grid-cols-6 sm:items-end">
                <input type="hidden" name="userId" value={u.id} />
                <label className="field"><span>{t('CPU (Kerne)')}</span><input name="cpu" type="number" step="any" min="0.1" max="16" defaultValue={use.cpu_limit / 1000} required /></label>
                <label className="field"><span>RAM (GB)</span><input name="memory" type="number" step="any" min="0.125" max="64" defaultValue={use.memory_limit / 2 ** 30} required /></label>
                <label className="field"><span>{t('Speicher (GB)')}</span><input name="storage" type="number" step="any" min="0.25" max="1024" defaultValue={use.storage_limit / 2 ** 30} required /></label>
                <label className="field"><span title={t('Für Ordner und Datenbanken zusammen. Belegt im Cluster das Dreifache (eine Kopie pro Node), eine Datenbank im Cluster-Modus das Sechsfache')}>{t('Ordner + DB (GB)')}</span><input name="volume" type="number" step="any" min="0" max="1024" defaultValue={use.volume_limit / 2 ** 30} required /></label>
                <label className="field"><span>{t('Projekte')}</span><input name="projects" type="number" step="1" min="0" max="100" defaultValue={use.max_projects} required /></label>
                <Submit className="btn" busy={t('Speichert …')}>{t('Grenzen speichern')}</Submit>
              </form>
              {u.id !== user.id && (
                <details className="border-t-2 border-line pt-3">
                  <summary className="label cursor-pointer">{t('Konto sperren oder löschen')}</summary>
                  <form action={suspendUserAction} className="mt-3 flex flex-wrap items-center gap-3">
                    <input type="hidden" name="userId" value={u.id} />
                    <input type="hidden" name="suspend" value={u.suspended_at ? '0' : '1'} />
                    <Submit className="btn" busy={t('Speichert …')}>{u.suspended_at ? t('Entsperren') : t('Sperren')}</Submit>
                    <span className="min-w-52 flex-1 text-sm text-muted">{u.suspended_at
                      ? t('Login und Tokens gehen wieder, und die Apps, die vorher liefen, starten.')
                      : t('Kein Login, keine Tokens und keine Deploys mehr, alle Apps stoppen. Daten und Einstellungen bleiben.')}</span>
                  </form>
                  <form action={deleteUserAction} className="mt-4 flex flex-wrap items-end gap-3 border-t-2 border-line pt-4">
                    <input type="hidden" name="userId" value={u.id} />
                    <p className="w-full text-sm text-muted">{t('Löscht alle Projekte mit Apps, Domains, Variablen, Ordnern und Datenbanken, dazu das Konto. Lässt sich nicht rückgängig machen.')}</p>
                    <label className="field min-w-44 flex-1"><span>{t('Zum Bestätigen')} <strong className="text-ink">{u.name}</strong> {t('eintippen')}</span>
                      <input name="confirm" required autoComplete="off" spellCheck={false} />
                    </label>
                    <label className="field min-w-44 flex-1"><span>{t('Dein eigenes Passwort')}</span><input name="password" type="password" autoComplete="current-password" required /></label>
                    <Submit className="btn-primary danger" busy={t('Wird gelöscht …')}>{t('Konto löschen')}</Submit>
                  </form>
                </details>
              )}
            </li>
          );
        })}
      </ul>
    </main>
  );
}
