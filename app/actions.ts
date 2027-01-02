'use server';

import { after } from 'next/server';
import { redirect } from 'next/navigation';
import { cookies, headers } from 'next/headers';
import { getT } from './i18n.ts';
import { isLang, pickLang, translator } from '../src/i18n.ts';
import { acceptInvite, adminContacts, approveInviteRequest, changePassword, clientIp, createApiToken, createInvite, deleteSession, disableSecondFactor, enableSecondFactor, finishLogin, login, newRecoveryCodes, register, rejectInviteRequest, requestPasswordReset, resetPassword, revokeApiToken, setAdminSecondFactor, setMails, setRegistration, setupAtLogin, unsubscribe } from '../src/auth.ts';
import { hideFirstSteps, testStep } from '../src/first-steps.ts';
import { mailReady, sendMail } from '../src/mail.ts';
import { refresh } from 'next/cache';
import { createProject, deleteAccount, deleteProject, deleteUser, removeUserSecondFactor, removeVolume, resetUserPassword, setBranch, setBuild, setEnv, setEnvs, setReplicas, setStopped, setSuspended, setVolume, startDeploy, startRestart, startRollback, unsetEnv } from '../src/projects.ts';
import { addDomains, googleFileFromContent, normalizeDomain, removeDomain, setGoogleVerification, setPrimaryDomain, testDomain, withWww } from '../src/domains.ts';
import { setLimits } from '../src/limits.ts';
import { createDatabase, deleteDatabase, setDatabaseEnv } from '../src/databases.ts';
import { setChecks } from '../src/projects.ts';
import { isKind, startRestore } from '../src/restore.ts';
import { usage } from '../src/metrics.ts';
import { setAutoUpdate, startUpdate } from '../src/update.ts';
import { sendTestAlarm } from '../src/cluster-alarm.ts';
import { notFound } from 'next/navigation';
import { errorText } from './error-text.ts';
import { parseEnvFile } from '../src/env-file.ts';
import { requireUser, sessionToken, setSessionCookie, takeSessionCookie } from './session.ts';
import { hideUpdate } from './update-cookie.ts';

const field = (form: FormData, name: string) => String(form.get(name) ?? '');
const appUrl = () => process.env.SHIPLI_APP_URL ?? 'http://localhost:3000';
const sendInvite = (to: string, token: string, t: ReturnType<typeof translator>) => sendMail(to, t('Dein Shipli-Konto'),
  t('Hallo\n\nÖffne diesen Link und lege dein Passwort fest (7 Tage gültig):\n{0}\n\nHast du dich nicht registriert, ignoriere diese Mail.', `${appUrl()}/invite/${token}`));
// section: Fehler erscheint beim Formular statt oben, value: Eingabe bleibt stehen
const withError = (path: string, err: unknown, section?: string, value?: string): never => {
  const q = new URLSearchParams({ error: errorText(err) });
  if (section) q.set('in', section);
  if (value) q.set('value', value);
  return redirect(`${path}?${q}${section ? `#${section}` : ''}`);
};

export async function loginAction(form: FormData) {
  let token: string | undefined;
  try {
    token = await login(field(form, 'email'), field(form, 'password'), clientIp(await headers()));
  } catch (err) {
    return withError('/login', err);
  }
  if (!token) return withError('/login', new Error('E-Mail oder Passwort falsch'));
  await setSessionCookie(token);
  redirect('/');
}

/** Zweiter Schritt: im Cookie liegt schon die Session, sie gilt aber erst nach dem Code. */
export async function loginCodeAction(form: FormData) {
  const token = (await sessionToken()) ?? '';
  try {
    await finishLogin(token, field(form, 'code'));
  } catch (err) {
    return withError('/login', err);
  }
  // dasselbe Cookie nochmals: nur dann zeichnet Next auch das Layout neu, sonst fehlt die Navigation
  await setSessionCookie(token);
  redirect('/');
}

export type SecondFactorState = { secret?: string; codes?: string[]; error?: string };

/** Ohne Redirect wie beim Token: Geheimnis und Wiederherstellungscodes gehören in keine URL. */
export async function loginSetupAction(_prev: SecondFactorState, form: FormData): Promise<SecondFactorState> {
  const secret = field(form, 'secret');
  try {
    return { codes: await setupAtLogin((await sessionToken()) ?? '', secret, field(form, 'code')) };
  } catch (err) {
    return { secret, error: errorText(err) };
  }
}

export async function setLangAction(form: FormData) {
  const lang = field(form, 'lang');
  (await cookies()).set('lang', isLang(lang) ? lang : 'en', { path: '/', maxAge: 365 * 24 * 3600, sameSite: 'lax' });
}

export async function hideUpdateAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  const tag = field(form, 'tag');
  if (/^v[\w.-]{1,40}$/.test(tag)) await hideUpdate(tag);
}

export async function startUpdateAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  try {
    await startUpdate(admin, field(form, 'password'), field(form, 'code'));
  } catch (err) {
    return withError('/admin/update', err, 'version');
  }
  redirect('/admin/update');
}

export async function setAutoUpdateAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  await setAutoUpdate(admin, field(form, 'on') === '1');
  refresh();
}

export async function logoutAction() {
  const token = await takeSessionCookie();
  if (token) await deleteSession(token);
  redirect('/login');
}

export async function acceptInviteAction(form: FormData) {
  const token = field(form, 'token');
  let session: string;
  try {
    session = await acceptInvite(token, field(form, 'password'));
  } catch (err) {
    return withError(`/invite/${encodeURIComponent(token)}`, err);
  }
  await setSessionCookie(session);
  redirect('/');
}

export async function forgotPasswordAction(form: FormData) {
  const t = await getT();
  try {
    if (!mailReady()) throw new Error('Shipli kann keine Mails verschicken (SHIPLI_SMTP_URL fehlt)');
    const run = await requestPasswordReset(field(form, 'email'), (to, token) => sendMail(to, t('Neues Passwort für Shipli'),
      t('Hallo\n\nÖffne diesen Link und lege ein neues Passwort fest (1 Stunde gültig):\n{0}\n\nWolltest du das nicht, ignoriere diese Mail. Dein Passwort bleibt dann, wie es ist.', `${appUrl()}/passwort/${token}`)),
      clientIp(await headers()));
    after(() => run().catch(console.error));
  } catch (err) {
    return withError('/passwort', err);
  }
  redirect('/passwort?sent=1');
}

export async function resetPasswordAction(form: FormData) {
  const token = field(form, 'token');
  let session: string;
  try {
    session = await resetPassword(token, field(form, 'password'));
  } catch (err) {
    return withError(`/passwort/${encodeURIComponent(token)}`, err);
  }
  await setSessionCookie(session);
  redirect('/');
}

export async function registerAction(form: FormData) {
  let result: Awaited<ReturnType<typeof register>>;
  const t = await getT();
  const name = field(form, 'name');
  try {
    result = await register(
      { email: field(form, 'email'), name, password: field(form, 'password'), message: field(form, 'message'), lang: t.lang },
      clientIp(await headers()),
    );
    if ('invite' in result) await sendInvite(result.email, result.invite, t);
  } catch (err) {
    return withError('/registrieren', err);
  }
  if ('requested' in result) {
    // ohne den Text der Anfrage: was Fremde schreiben, soll nicht als Mail von Shipli daherkommen
    if (result.requested && mailReady()) {
      after(async () => {
        for (const { email, lang } of await adminContacts()) {
          const t = translator(pickLang(lang, null));
          await sendMail(email, t('Neue Anfrage für eine Einladung'), t('Jemand möchte ein Konto auf deinem Shipli. Freigeben oder ablehnen:\n{0}', `${appUrl()}/admin#registrierung`)).catch(console.error);
        }
      });
    }
    redirect('/registrieren?sent=1');
  }
  if ('invite' in result) redirect('/registrieren?sent=1');
  await setSessionCookie(result.session);
  redirect('/');
}

export async function setRegistrationAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  try {
    await setRegistration(field(form, 'mode'), mailReady());
  } catch (err) {
    return withError('/admin', err, 'registrierung');
  }
  redirect('/admin?saved=registrierung#registrierung');
}

/** on=1: Pflicht für Admins */
export async function setAdminSecondFactorAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  try {
    await setAdminSecondFactor(admin, field(form, 'on') === '1');
  } catch (err) {
    return withError('/admin', err, 'zweiter-faktor');
  }
  redirect('/admin?saved=zweiter-faktor#zweiter-faktor');
}

export async function removeSecondFactorAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  const userId = Number(field(form, 'userId'));
  try {
    await removeUserSecondFactor(admin, userId, field(form, 'password'), field(form, 'code'));
  } catch (err) {
    return withError('/admin', err, `u${userId}`);
  }
  redirect(`/admin?saved=2fa-weg&user=${userId}#u${userId}`);
}

export async function createProjectAction(form: FormData) {
  const user = await requireUser();
  let id: number;
  try {
    id = await createProject(user, field(form, 'name'), field(form, 'repo'), field(form, 'mode') === 'cluster' ? 2 : 1, field(form, 'branch'));
  } catch (err) {
    return withError('/', err);
  }
  redirect(`/projects/${id}`);
}

export async function deployAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  let deployment: Awaited<ReturnType<typeof startDeploy>>;
  try {
    deployment = await startDeploy(user, projectId);
  } catch (err) {
    return withError(`/projects/${projectId}`, err);
  }
  // der Build läuft im Prozess dieser Replika; fällt sie aus, gibt failStaleDeploys das Projekt nach 2 min frei
  after(deployment.run);
  redirect(`/projects/${projectId}?deployment=${deployment.id}`);
}

export async function rollbackAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  let deployment: Awaited<ReturnType<typeof startRollback>>;
  try {
    deployment = await startRollback(user, projectId, Number(field(form, 'deploymentId')));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'deployments');
  }
  after(deployment.run);
  redirect(`/projects/${projectId}?tab=deployments&deployment=${deployment.id}`);
}

/** Neustart ohne Build, aus dem Reiter mit den Variablen oder dem Ordner */
export async function restartAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  let deployment: Awaited<ReturnType<typeof startRestart>>;
  try {
    deployment = await startRestart(user, projectId);
  } catch (err) {
    return withError(`/projects/${projectId}`, err, field(form, 'tab') === 'ordner' ? 'ordner' : 'env');
  }
  after(deployment.run);
  redirect(`/projects/${projectId}?tab=deployments&deployment=${deployment.id}`);
}

/** stop=1 stoppt, sonst starten */
export async function stopAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setStopped(user, projectId, field(form, 'stop') === '1');
  } catch (err) {
    return withError(`/projects/${projectId}`, err);
  }
  redirect(`/projects/${projectId}`);
}

export async function setEnvAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setEnv(user.id, projectId, field(form, 'key').trim(), field(form, 'value'));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'env');
  }
  redirect(`/projects/${projectId}?saved=env`);
}

/** Inhalt einer .env-Datei; die Vorschau dazu zeigt app/projects/[id]/env-import.tsx */
export async function setEnvsAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setEnvs(user.id, projectId, parseEnvFile(field(form, 'text')).env);
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'env');
  }
  redirect(`/projects/${projectId}?saved=env`);
}

export async function setVolumeAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setVolume(user.id, projectId, field(form, 'path').trim(), Math.round(Number(field(form, 'size').replace(',', '.')) * 1024));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'ordner');
  }
  redirect(`/projects/${projectId}?saved=ordner#ordner`);
}

export async function setBuildAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  const trim = (name: string) => field(form, name).trim().replace(/^\.\//, '');
  try {
    await setBuild(user.id, projectId, field(form, 'type') === 'dockerfile'
      ? { type: 'dockerfile', file: trim('file') || 'Dockerfile', context: trim('context') || '.', target: trim('target') || undefined }
      : { type: 'railpack' });
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'build');
  }
  redirect(`/projects/${projectId}?saved=build#build`);
}

export async function setChecksAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setChecks(user.id, projectId, field(form, 'health'), field(form, 'command'));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'umschalten');
  }
  redirect(`/projects/${projectId}?saved=umschalten#umschalten`);
}

export async function setReplicasAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setReplicas(user, projectId, Number(field(form, 'replicas')));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'kopien');
  }
  redirect(`/projects/${projectId}?saved=kopien#kopien`);
}

export async function setBranchAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setBranch(user.id, projectId, field(form, 'branch'));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'branch');
  }
  redirect(`/projects/${projectId}?saved=branch#branch`);
}

export async function removeVolumeAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await removeVolume(user.id, projectId, field(form, 'confirm'));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'ordner');
  }
  redirect(`/projects/${projectId}?saved=ordner#ordner`);
}

// Variable nur mit Haken; ohne Name nimmt Shipli DATABASE_URL
const dbEnvName = (form: FormData) => (form.get('env') ? field(form, 'env_name').trim() || 'DATABASE_URL' : null);

export async function createDatabaseAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await createDatabase(user, projectId, Math.round(Number(field(form, 'size').replace(',', '.')) * 1024), dbEnvName(form));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'datenbank');
  }
  redirect(`/projects/${projectId}?saved=datenbank#datenbank`);
}

export async function setDatabaseEnvAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setDatabaseEnv(user, projectId, dbEnvName(form));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'datenbank');
  }
  redirect(`/projects/${projectId}?saved=datenbank#datenbank`);
}

export async function deleteDatabaseAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await deleteDatabase(user, projectId, field(form, 'confirm'));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'datenbank');
  }
  redirect(`/projects/${projectId}?saved=datenbank#datenbank`);
}

export async function restoreAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  const kind = field(form, 'kind');
  const tab = kind === 'database' ? 'datenbank' : 'ordner';
  try {
    if (!isKind(kind)) throw new Error('Dieses Backup gibt es nicht mehr, wähle ein anderes');
    await startRestore(user, projectId, kind, field(form, 'source'), field(form, 'confirm'));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, `${tab}-backup`);
  }
  redirect(`/projects/${projectId}?tab=${tab}#backups`);
}

export async function unsetEnvAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  await unsetEnv(user.id, projectId, field(form, 'key'));
  redirect(`/projects/${projectId}?saved=env`);
}

export async function addDomainAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  const name = normalizeDomain(field(form, 'domain'));
  try {
    await addDomains(user.id, projectId, form.get('www') ? withWww(name) : [name]);
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'domains', name);
  }
  redirect(`/projects/${projectId}?tab=domains`);
}

export async function primaryDomainAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await setPrimaryDomain(user, projectId, Number(field(form, 'domainId')));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'domains');
  }
  redirect(`/projects/${projectId}?tab=domains`);
}

export async function removeDomainAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await removeDomain(user, projectId, Number(field(form, 'domainId')));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'domains');
  }
  redirect(`/projects/${projectId}?tab=domains`);
}

export async function googleAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  const upload = form.get('file');
  try {
    let name = '';
    if (!form.get('remove')) {
      if (!(upload instanceof File) || !upload.size) throw new Error('Zuerst die heruntergeladene Datei auswählen');
      if (upload.size > 1024) throw new Error('Die Datei ist zu gross für eine Datei aus der Search Console');
      name = googleFileFromContent(await upload.text());
    }
    await setGoogleVerification(user, projectId, name);
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'google');
  }
  redirect(`/projects/${projectId}?saved=${form.get('remove') ? 'google-weg' : 'google'}#google`);
}

export async function deleteProjectAction(form: FormData) {
  const user = await requireUser();
  const projectId = Number(field(form, 'projectId'));
  try {
    await deleteProject(user, projectId, field(form, 'confirm'));
  } catch (err) {
    return withError(`/projects/${projectId}`, err, 'loeschen');
  }
  redirect('/');
}

export async function changePasswordAction(form: FormData) {
  const user = await requireUser();
  try {
    if (field(form, 'next') !== field(form, 'repeat')) throw new Error('Die neuen Passwörter stimmen nicht überein');
    await changePassword(user, field(form, 'current'), field(form, 'next'), (await sessionToken())!);
  } catch (err) {
    return withError('/konto', err);
  }
  redirect('/konto?saved=pw');
}

export async function enableSecondFactorAction(_prev: SecondFactorState, form: FormData): Promise<SecondFactorState> {
  const user = await requireUser();
  const secret = field(form, 'secret');
  try {
    return { codes: await enableSecondFactor(user, field(form, 'password'), secret, field(form, 'code'), (await sessionToken())!) };
  } catch (err) {
    return { secret, error: errorText(err) };
  }
}

export async function newRecoveryCodesAction(_prev: SecondFactorState, form: FormData): Promise<SecondFactorState> {
  const user = await requireUser();
  try {
    return { codes: await newRecoveryCodes(user, field(form, 'password'), field(form, 'code')) };
  } catch (err) {
    return { error: errorText(err) };
  }
}

export async function disableSecondFactorAction(form: FormData) {
  const user = await requireUser();
  try {
    await disableSecondFactor(user, field(form, 'password'), field(form, 'code'));
  } catch (err) {
    return withError('/konto', err);
  }
  redirect('/konto?saved=2fa-aus');
}

/** on=1 schaltet ein, sonst aus */
export async function setMailsAction(form: FormData) {
  const user = await requireUser();
  await setMails(user.id, field(form, 'on') === '1');
  refresh();
}

export type StepTest = { ok: boolean; text: string };

export async function testStepAction(_: StepTest | undefined, form: FormData): Promise<StepTest> {
  const [user, t] = [await requireUser(), await getT()];
  try {
    const result = await testStep(user, field(form, 'step'), t);
    refresh();
    return result;
  } catch (err) {
    return { ok: false, text: t(errorText(err)) };
  }
}

export async function testDomainAction(_: StepTest | undefined, form: FormData): Promise<StepTest> {
  const [user, t] = [await requireUser(), await getT()];
  try {
    return await testDomain(user, Number(field(form, 'projectId')), Number(field(form, 'domainId')), t);
  } catch (err) {
    return { ok: false, text: t(errorText(err)) };
  }
}

export async function hideFirstStepsAction() {
  await hideFirstSteps((await requireUser()).id);
  refresh();
}

export async function unsubscribeAction(form: FormData) {
  const token = field(form, 'token');
  const path = `/mails/${encodeURIComponent(token)}`;
  try {
    await unsubscribe(token);
  } catch (err) {
    return withError(path, err);
  }
  redirect(`${path}?done=1`);
}

export async function deleteAccountAction(form: FormData) {
  const user = await requireUser();
  try {
    await deleteAccount(user, field(form, 'password'), field(form, 'confirm'), field(form, 'code'));
  } catch (err) {
    return withError('/konto', err);
  }
  await takeSessionCookie();
  redirect('/login?deleted=1');
}

const limitsOf = (form: FormData) => {
  const num = (name: string, factor: number) => Math.round(Number(field(form, name).replace(',', '.')) * factor);
  return { cpu_limit: num('cpu', 1000), memory_limit: num('memory', 1024), storage_limit: num('storage', 1024), max_projects: num('projects', 1), volume_limit: num('volume', 1024) };
};

export async function setLimitsAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  const userId = Number(field(form, 'userId'));
  const limits = limitsOf(form);
  let warn = '';
  try {
    await setLimits(userId, limits);
    // laufende Pods bleiben, aber der nächste Rollout scheitert an der Quota
    const [u] = await usage(userId);
    const over = [
      u.memory > limits.memory_limit * 2 ** 20 && 'RAM',
      u.storage > limits.storage_limit * 2 ** 20 && 'Speicher',
      u.projects > limits.max_projects && 'Projekte',
      u.volume > limits.volume_limit * 2 ** 20 && 'Ordner und Datenbanken',
    ].filter(Boolean);
    if (over.length) warn = `${over.join(', ')} schon jetzt über der neuen Grenze. Laufende Apps bleiben, der nächste Deploy scheitert.`;
  } catch (err) {
    return withError('/admin', err, `u${userId}`);
  }
  const q = new URLSearchParams({ saved: String(userId), ...(warn && { warn }) });
  redirect(`/admin?${q}#u${userId}`);
}

/** suspend=1 sperrt, sonst entsperren */
export async function suspendUserAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  const userId = Number(field(form, 'userId'));
  const suspend = field(form, 'suspend') === '1';
  try {
    await setSuspended(admin, userId, suspend);
  } catch (err) {
    return withError('/admin', err, `u${userId}`);
  }
  redirect(`/admin?saved=${suspend ? 'gesperrt' : 'entsperrt'}&user=${userId}#u${userId}`);
}

export async function deleteUserAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  const userId = Number(field(form, 'userId'));
  try {
    await deleteUser(admin, userId, field(form, 'password'), field(form, 'confirm'), field(form, 'code'));
  } catch (err) {
    return withError('/admin', err, `u${userId}`);
  }
  redirect('/admin?saved=geloescht');
}

export type TokenState = { token?: string; error?: string };

/** Ohne Redirect: der Token geht nur in die Antwort dieser Action, nie in eine URL oder den Verlauf. */
export async function createTokenAction(_prev: TokenState, form: FormData): Promise<TokenState> {
  const user = await requireUser();
  try {
    const token = await createApiToken(user.id, field(form, 'name'), form.get('readOnly') === 'on');
    refresh();
    return { token };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export type InviteState = { link?: string; error?: string; sent?: boolean };

/** Wie beim Token ohne Redirect: der Einladungslink soll nicht in Verlauf oder Logs landen. */
export async function createInviteAction(_prev: InviteState, form: FormData): Promise<InviteState> {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  try {
    const token = await createInvite(field(form, 'email'), field(form, 'name').trim(), form.get('admin') === 'on');
    return { link: `${appUrl()}/invite/${token}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** Wie bei der Einladung ohne Redirect, der Link öffnet das Konto. */
export async function resetUserPasswordAction(_prev: InviteState, form: FormData): Promise<InviteState> {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  try {
    return { link: `${appUrl()}/passwort/${await resetUserPassword(admin, Number(field(form, 'userId')))}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/** Mit Mailserver geht der Link direkt an die Person; ohne, oder wenn die Mail scheitert, bekommt ihn der Admin. */
export async function approveRequestAction(_prev: InviteState, form: FormData): Promise<InviteState> {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  let request: Awaited<ReturnType<typeof approveInviteRequest>>;
  try {
    request = await approveInviteRequest(Number(field(form, 'requestId')), limitsOf(form));
  } catch (err) {
    return { error: (err as Error).message };
  }
  const link = `${appUrl()}/invite/${request.token}`;
  if (!mailReady()) return { link };
  try {
    await sendInvite(request.email, request.token, translator(isLang(request.lang) ? request.lang : 'en'));
    return { sent: true };
  } catch (err) {
    console.error(err);
    return { link, error: 'Die Mail ging nicht raus, schick den Link selbst.' };
  }
}

export async function rejectRequestAction(form: FormData) {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  await rejectInviteRequest(Number(field(form, 'requestId')));
  redirect('/admin?saved=abgelehnt#registrierung');
}

export async function revokeTokenAction(form: FormData) {
  const user = await requireUser();
  await revokeApiToken(user.id, Number(field(form, 'tokenId')));
  redirect('/konto?saved=token#tokens');
}

export type TestAlarmState = { sent?: string[]; errors?: string[] };

export async function testAlarmAction(): Promise<TestAlarmState> {
  const admin = await requireUser();
  if (!admin.is_admin) notFound();
  try {
    const r = await sendTestAlarm(admin);
    if (!r.mailReady && !r.alertReady) throw new Error('Weder Mailserver (SHIPLI_SMTP_URL) noch SHIPLI_ALERT_URL sind eingerichtet. Alarme stehen nur hier in der Oberfläche.');
    return {
      sent: [
        ...(r.mails ? [r.mails === 1 ? 'Mail an einen Admin verschickt.' : `Mail an ${r.mails} Admins verschickt.`] : []),
        ...(r.alert ? ['Nachricht an SHIPLI_ALERT_URL verschickt.'] : []),
      ],
      errors: [
        ...(r.mailReady && !r.mails ? ['Keine Mail kam durch. Der Grund steht im Log von Shipli.'] : []),
        ...(r.alertReady && !r.alert ? ['SHIPLI_ALERT_URL nimmt die Nachricht nicht an. Der Grund steht im Log von Shipli.'] : []),
      ],
    };
  } catch (err) {
    return { errors: [errorText(err)] };
  }
}
