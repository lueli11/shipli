import { githubApp } from '../../src/github.ts';
import { adminSecondFactor, listApiTokens, secondFactor } from '../../src/auth.ts';
import { mailReady } from '../../src/mail.ts';
import { newTotpSecret } from '../../src/totp.ts';
import { changePasswordAction, deleteAccountAction, disableSecondFactorAction, enableSecondFactorAction, revokeTokenAction, setMailsAction } from '../actions.ts';
import { CodeField } from '../code-field.tsx';
import { SecondFactorSetup } from '../second-factor-setup.tsx';
import { RecoveryForm } from './recovery-form.tsx';
import { TokenForm } from './token-form.tsx';
import { requireUser } from '../session.ts';
import { ErrorBox } from '../error-box.tsx';
import { PageHead } from '../page-head.tsx';
import { Submit } from '../submit.tsx';
import { getT } from '../i18n.ts';
import type { Metadata } from 'next';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: t('Konto') };
}

export default async function Konto({ searchParams }: { searchParams: Promise<{ error?: string; saved?: string; setup?: string }> }) {
  const t = await getT();
  const user = await requireUser();
  const { error, saved, setup } = await searchParams;
  const [app, tokens, factor, required] = await Promise.all([githubApp(user.id), listApiTokens(user.id), secondFactor(user.id), adminSecondFactor()]);
  const date = (d: Date | null) => (d ? d.toLocaleDateString(t.locale) : t('nie'));
  const card = (i: number) => ({ className: 'card rise mt-6 p-5', style: { ['--i' as string]: i } });
  // die App gehört dem GitHub-Konto des Users; Shipli kann sie nicht selbst löschen
  const appSettings = app && `https://github.com/settings/apps/${app.slug}`;

  return (
    <main>
      <PageHead icon="account" color="var(--t-login)" title={user.name} question={user.email} />
      <ErrorBox error={error} />
      {saved === 'pw' && <p className="notice-ok mb-4" role="status">{t('Passwort geändert. Andere Geräte sind abgemeldet, alle API-Tokens widerrufen.')}</p>}
      {saved === 'token' && <p className="notice-ok mb-4" role="status">{t('Token widerrufen. Ein Agent damit bekommt ab jetzt keinen Zugriff mehr.')}</p>}

      {saved === '2fa-aus' && <p className="notice-ok mb-4" role="status">{t('Zweiter Faktor ausgeschaltet. Zum Anmelden reicht jetzt das Passwort.')}</p>}

      <section {...card(1)}>
        <h2 className="label mb-4">{t('Passwort ändern')}</h2>
        <form action={changePasswordAction} className="grid gap-3 sm:grid-cols-3 sm:items-end">
          <input type="email" name="username" autoComplete="username" value={user.email} readOnly hidden />
          <label className="field"><span>{t('Aktuelles Passwort')}</span><input name="current" type="password" autoComplete="current-password" required /></label>
          <label className="field"><span>{t('Neues Passwort')}</span><input name="next" type="password" autoComplete="new-password" minLength={10} required /></label>
          <label className="field"><span>{t('Neues Passwort wiederholen')}</span><input name="repeat" type="password" autoComplete="new-password" minLength={10} required /></label>
          <div className="sm:col-span-3"><Submit className="btn-primary" busy={t('Wird geändert …')}>{t('Passwort ändern')}</Submit></div>
        </form>
      </section>

      <section {...card(2)} id="zweiter-faktor">
        <h2 className="label mb-1">{t('Zweiter Faktor')}</h2>
        {factor.on ? (
          <div className="grid gap-3">
            <p className="text-sm text-muted">{t('Eingeschaltet. Beim Anmelden fragt Shipli nach einem Code aus deiner App. Unbenutzte Wiederherstellungscodes: {0}.', factor.codes)}</p>
            <details>
              <summary className="label cursor-pointer">{t('Neue Wiederherstellungscodes')}</summary>
              <RecoveryForm />
            </details>
            {user.is_admin && required ? <p className="text-sm text-muted">{t('Für Admins ist er Pflicht, darum lässt er sich nicht ausschalten.')}</p> : (
              <details>
                <summary className="label cursor-pointer">{t('Ausschalten')}</summary>
                <form action={disableSecondFactorAction} className="mt-3 flex flex-wrap items-end gap-3">
                  <label className="field min-w-44 flex-1"><span>{t('Passwort')}</span><input name="password" type="password" autoComplete="current-password" required /></label>
                  <CodeField />
                  <Submit className="btn" busy={t('Speichert …')}>{t('Ausschalten')}</Submit>
                </form>
              </details>
            )}
          </div>
        ) : setup ? (
          <SecondFactorSetup secret={newTotpSecret()} name={user.name} action={enableSecondFactorAction} next="/konto#zweiter-faktor" password />
        ) : (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3 text-sm">
            <p className="min-w-60 flex-1 text-muted">{t('Ausgeschaltet. Mit ihm brauchst du zum Anmelden auch einen Code aus einer Authenticator-App, ein gestohlenes Passwort allein reicht dann nicht.')}</p>
            <a className="btn btn-sm" href="/konto?setup=1#zweiter-faktor">{t('Einschalten')}</a>
          </div>
        )}
      </section>

      <section {...card(3)}>
        <h2 className="label mb-3">GitHub</h2>
        {app ? (
          <>
            <p className="text-sm">{t('Deine App')} <a className="link" href={app.html_url}>{app.slug}</a> {app.installation_id ? t('ist installiert.') : t('ist noch nicht installiert.')} <a className="link" href={appSettings!}>{t('Auf GitHub verwalten')}</a></p>
            {app.installation_id && !app.statuses && (
              <p className="mt-2 text-sm text-muted">
                {t('Shipli kann das Ergebnis eines Deploys beim Commit auf GitHub anzeigen. Deiner App fehlt dafür noch ein Recht:')} <a className="link" href={`${appSettings}/permissions`}>{t('Setz „Commit statuses“ auf „Read and write“ und speichere')}</a>{t(', dann')} <a className="link" href={`https://github.com/settings/installations/${app.installation_id}`}>{t('nimm das neue Recht an')}</a>.
              </p>
            )}
          </>
        ) : (
          <p className="text-sm text-muted">{t('Noch keine GitHub App. Du kannst sie bei „Neues Projekt“ erstellen.')}</p>
        )}
      </section>

      <section {...card(4)} id="tokens">
        <h2 className="label mb-1">{t('Tokens für Claude und Codex')}</h2>
        <p className="mb-4 text-sm text-muted">
          {t('Ein Token gibt einem Agenten deine Rechte, ausser Löschen. Er gilt 90 Tage, höchstens 5 gleichzeitig.')} {t('Mit „nur lesen“ sieht er Projekte, Deploys und Logs, kann aber nichts ändern.')} <a className="link" href="/verbinden">{t('So verbindest du ihn')}</a>
        </p>
        {tokens.length > 0 && (
          <div className="rows mb-4">
            {tokens.map((k) => (
              <form key={k.id} action={revokeTokenAction} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5 text-sm">
                <input type="hidden" name="tokenId" value={k.id} />
                <strong className="min-w-32">{k.name}</strong>
                <code className="text-muted">{k.prefix}…</code>
                {k.read_only && <span>{t('nur lesen')}</span>}
                <span className="text-muted">{t('zuletzt benutzt')} {date(k.last_used_at)}{t(', läuft ab')} {date(k.expires_at)}</span>
                <Submit className="btn btn-sm ml-auto" busy={t('Wird widerrufen …')}>{t('Widerrufen')}</Submit>
              </form>
            ))}
          </div>
        )}
        <TokenForm url={process.env.SHIPLI_APP_URL ?? 'http://localhost:3000'} />
      </section>

      <section {...card(5)} id="mails">
        <h2 className="label mb-1">{t('Mails')}</h2>
        {mailReady() ? (
          <form action={setMailsAction} className="flex flex-wrap items-center gap-x-4 gap-y-3 text-sm">
            <p className="min-w-60 flex-1 text-muted">
              {user.mails ? t('Shipli mailt dir, wenn ein Deploy scheitert, eine App immer wieder abstürzt, ein Ordner oder eine Datenbank fast voll ist oder ein Zertifikat nicht erneuert wird.') : t('Ausgeschaltet. Ob ein Deploy scheitert, eine App abstürzt oder ein Ordner voll wird, siehst du nur noch hier.')}
            </p>
            <input type="hidden" name="on" value={user.mails ? '' : '1'} />
            <Submit className="btn btn-sm" busy={t('Speichert …')}>{user.mails ? t('Ausschalten') : t('Einschalten')}</Submit>
          </form>
        ) : (
          <p className="text-sm text-muted">
            {t('Auf diesem Shipli ist noch kein Mailserver eingerichtet. Ob ein Deploy scheitert, eine App abstürzt oder ein Ordner voll wird, siehst du nur hier.')}
            {user.is_admin && <> <a className="link" href="https://github.com/lueli11/shipli#mail" target="_blank" rel="noopener">{t('Mailserver einrichten')}</a></>}
          </p>
        )}
      </section>

      <section {...card(6)}>
        <h2 className="label mb-1">{t('Konto löschen')}</h2>
        <p className="mb-4 text-sm text-muted">
          {t('Löscht alle deine Projekte mit Apps, Domains und Zertifikaten, Variablen und Verlauf, dazu dein Konto. Lässt sich nicht rückgängig machen.')}
          {app && <> {t('Die GitHub App')} <strong className="text-ink">{app.slug}</strong> {t('bleibt bei GitHub,')} <a className="link" href={appSettings!}>{t('dort löschen')}</a>.</>}
        </p>
        <form action={deleteAccountAction} className="flex flex-wrap items-end gap-3">
          <label className="field min-w-44 flex-1"><span>{t('Zum Bestätigen')} <strong className="text-ink">{user.name}</strong> {t('eintippen')}</span>
            <input name="confirm" required autoComplete="off" spellCheck={false} />
          </label>
          <label className="field min-w-44 flex-1"><span>{t('Passwort')}</span><input name="password" type="password" autoComplete="current-password" required /></label>
          {factor.on && <CodeField />}
          <Submit className="btn-primary danger" busy={t('Wird gelöscht …')}>{t('Konto löschen')}</Submit>
        </form>
      </section>
    </main>
  );
}
