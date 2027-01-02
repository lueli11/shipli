import { Suspense, type ReactNode } from 'react';
import { redirect } from 'next/navigation';
import { hideAppUrl, runtimeLog } from '../../../src/deploy.ts';
import { getLogSince, getProject, listDeployments, listEnvKeys, maybeTargets, rollbackTargets } from '../../../src/projects.ts';
import { addDomainAction, createDatabaseAction, deleteDatabaseAction, deleteProjectAction, deployAction, googleAction, removeVolumeAction, rollbackAction, setBranchAction, setBuildAction, setChecksAction, setDatabaseEnvAction, setEnvAction, setReplicasAction, setVolumeAction, stopAction, unsetEnvAction } from '../../actions.ts';
import { databaseState, DB_MAX_MIB, DB_MIN_MIB, getDatabase, isReady } from '../../../src/databases.ts';
import { requireUser } from '../../session.ts';
import { ErrorBox } from '../../error-box.tsx';
import { Status } from '../../status.tsx';
import { LiveLog } from './live-log.tsx';
import { finalView, viewOf } from '../../../src/log-view.ts';
import { Domains } from './domains.tsx';
import { PageHead } from '../../page-head.tsx';
import { CopyButton } from '../../copy-button.tsx';
import { Submit } from '../../submit.tsx';
import { listDomains } from '../../../src/domains.ts';
import { githubApp } from '../../../src/github.ts';
import { BranchField } from '../../branch-field.tsx';
import { getT } from '../../i18n.ts';
import { LocalTime } from '../../lang.tsx';
import { DownloadDatabase } from './download.tsx';
import { ImportDatabase } from './import.tsx';
import { EnvImport } from './env-import.tsx';
import { Restart } from './restart.tsx';
import { buildTimeKeys } from '../../../src/env-file.ts';
import { lastImport } from '../../../src/db-import.ts';
import { Backups } from './backups.tsx';
import { backupsEnabled, lastRestore, listBackups } from '../../../src/restore.ts';
import { deadline } from '../../../src/watch.ts';

type Search = { error?: string; in?: string; value?: string; deployment?: string; saved?: string; tab?: string; pod?: string };

const TABS = ['uebersicht', 'deployments', 'logs', 'domains', 'env', 'build', 'kopien', 'ordner', 'datenbank', 'loeschen'] as const;
type Tab = (typeof TABS)[number];
// Fehler (in=…) und Rückmeldungen (saved=…) der Formulare öffnen den Reiter, in dem das Formular steht
const TAB_OF: Record<string, Tab> = { google: 'domains', 'google-weg': 'domains', branch: 'build', umschalten: 'build', 'ordner-backup': 'ordner', 'datenbank-backup': 'datenbank' };

/** Zeigt children, sobald ready mit true kommt, sonst otherwise. In <Suspense>, damit die Seite nicht darauf wartet. */
async function When({ ready, otherwise, children }: { ready: Promise<boolean>; otherwise?: ReactNode; children: ReactNode }) {
  return (await ready) ? children : otherwise;
}

export default async function ProjectPage(props: { params: Promise<{ id: string }>; searchParams: Promise<Search> }) {
  const t = await getT();
  const user = await requireUser();
  const { id } = await props.params;
  const { error, in: section, value, deployment: selected, saved, tab: wanted, pod } = await props.searchParams;
  const errorIn = (s?: string) => <ErrorBox error={section === s ? error : undefined} />;
  const project = await getProject(user.id, Number(id));
  // gelöschtes Projekt oder alter Tab: zurück zur Übersicht statt 404
  if (!project) redirect('/');
  const pick = wanted ?? section ?? saved ?? '';
  const tab: Tab = TAB_OF[pick] ?? (TABS.includes(pick as Tab) ? (pick as Tab) : 'uebersicht');
  const [deployments, envKeys, domains, db] = await Promise.all([listDeployments(user.id, project.id), listEnvKeys(user.id, project.id), listDomains(user.id, project.id), getDatabase(user.id, project.id)]);
  // Stand nur im Reiter abfragen, sonst kostet jede Seite einen Aufruf an die API
  const dbState = tab === 'datenbank' && db ? await deadline(databaseState(user.name, project.name), 5000).catch(() => undefined) : undefined;
  const lastDbImport = tab === 'datenbank' && db ? await lastImport(user.id, project.id) : undefined;
  const kind = tab === 'datenbank' ? 'database' : tab === 'ordner' && project.replicas === 1 ? 'folder' : undefined;
  const [backups, restore] = kind ? await Promise.all([listBackups(user.id, project.id, kind), lastRestore(user.id, project.id, kind)]) : [[], undefined];
  const maybe = tab === 'deployments' && deployments[0]?.status !== 'building' ? maybeTargets(deployments) : [];
  // ohne await: ob es die Images noch gibt, weiss nur zot, und antwortet es nicht, stünde die Seite 10 s. Die Knöpfe kommen nach
  const targets: Promise<number[]> = !maybe.length ? Promise.resolve([])
    : rollbackTargets(user, project.id).catch((err) => (console.warn(`Zurückrollen, Projekt ${project.id}: ${(err as Error).message}`), []));
  const github = tab === 'build' && !!(await githubApp(user.id))?.installation_id;
  // Hauptdomain erst zeigen, wenn ihr Zertifikat angelegt ist (vorher antwortet sie nicht über HTTPS)
  const primary = domains.find((d) => d.is_primary && d.status === 'cert');
  const addresses = project.url
    ? [...(primary ? [{ label: 'Hauptdomain', url: `https://${primary.name}` }] : []), ...(hideAppUrl() ? [] : [{ label: 'Shipli-Adresse', url: project.url }])]
    : [];
  // nur diese zwei Reiter zeigen das Log
  const shown = tab === 'uebersicht' || tab === 'deployments' ? await getLogSince(user.id, Number(selected ?? deployments[0]?.id)) : undefined;
  // null: die API antwortet nicht, z. B. kurz nach dem Ausfall eines Nodes
  const runtime = tab === 'logs' ? await deadline(runtimeLog(user.name, project.name, pod), 5000).catch(() => null) : undefined;

  const buildKeys = buildTimeKeys(envKeys, !!project.dockerfile);

  const card = (i: number) => ({ className: 'card rise mb-6 p-5', style: { ['--i' as string]: i } });
  const tabLink = (to: Tab, label: string, count?: number) => (
    <a href={`?tab=${to}`} aria-current={tab === to ? 'page' : undefined} className={to === 'loeschen' ? 'danger' : undefined}>
      {t(label)}
      {!!count && <span className="count">{count}</span>}
    </a>
  );
  const rollbackHint = <p className="mb-3 text-sm text-muted">{t('Zurückrollen startet das Image von damals in Sekunden, ohne neuen Build. Variablen, Ordner und Datenbank bleiben, wie sie jetzt sind; was eine Migration an der Datenbank geändert hat, macht es nicht rückgängig. Das geht auch auf den Stand eines anderen Branches: Der Branch des Projekts bleibt eingestellt, und sein nächster Push deployt wieder normal.')}</p>;
  // so gross wie der Knopf, damit sich nichts verschiebt, wenn er kommt. Gibt es das Image nicht mehr, bleibt die Lücke, nur
  // auf dem Handy nicht: dort bräuchte sie eine eigene Zeile
  const rollbackSpace = <span className="btn btn-sm invisible" aria-hidden="true">{t('Zurückrollen')}</span>;
  const buildLog = shown && (
    <section {...card(1)}>
      <h2 className="label mb-3">Build #{shown.id}</h2>
      <LiveLog key={shown.id} id={shown.id} initial={{ status: shown.status, url: shown.url, view: (shown.status === 'building' ? viewOf : finalView)(shown.log), bytes: shown.bytes, mark: shown.mark }} />
    </section>
  );

  return (
    <main>
      <PageHead
        icon="project"
        color="var(--t-project)"
        title={project.name}
        question={<><a href={project.repo}>{project.repo.replace('https://github.com/', '')}</a>{project.branch && ` · ${project.branch}`}</>}
      >
        <div className="mt-3 flex flex-wrap items-center gap-3">
          {!(project.stopped && deployments[0]?.status === 'done') && <span className="rounded-full border-2 border-line bg-surface px-3 py-0.5"><Status status={deployments[0]?.status ?? null} /></span>}
          {project.replicas > 1 && <span className="rounded-full border-2 border-line bg-surface text-ink px-3 py-0.5 text-sm">{t('Cluster · {0} Kopien', project.replicas)}</span>}
          {project.stopped && <span className="rounded-full border-2 border-line bg-surface text-ink px-3 py-0.5 text-sm">{t('Gestoppt')}</span>}
          <form action={deployAction}>
            <input type="hidden" name="projectId" value={project.id} />
            <Submit className="btn-primary" busy={t('Startet …')}>{t('Jetzt deployen')}</Submit>
          </form>
          {project.url && (
            <form action={stopAction}>
              <input type="hidden" name="projectId" value={project.id} />
              <input type="hidden" name="stop" value={project.stopped ? '0' : '1'} />
              {project.stopped
                ? <Submit className="btn" busy={t('Startet …')}>{t('Starten')}</Submit>
                : <Submit className="btn" busy={t('Stoppt …')}>{t('Stoppen')}</Submit>}
            </form>
          )}
        </div>
      </PageHead>
      {errorIn()}

      <div className="grid items-start gap-6 md:grid-cols-[11rem_1fr]">
        <nav className="card tabs md:sticky md:top-4" aria-label={t('Projektbereiche')}>
          {tabLink('uebersicht', 'Übersicht')}
          {tabLink('deployments', 'Deployments', deployments.length)}
          {tabLink('logs', 'Logs')}
          <hr />
          {tabLink('domains', 'Domains', domains.length)}
          {tabLink('env', 'Variablen', envKeys.length)}
          {tabLink('build', 'Build')}
          {tabLink('kopien', 'Kopien', project.replicas)}
          {tabLink('ordner', 'Speicher')}
          {tabLink('datenbank', 'Datenbank', db ? 1 : 0)}
          <hr />
          {tabLink('loeschen', 'Löschen')}
        </nav>

        <div className="min-w-0">
          {tab === 'uebersicht' && (
            <>
              {addresses.length > 0 && (
                <div className="card rise rows mb-6 px-5">
                  {addresses.map(({ label, url }) => (
                    <div key={url} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3.5">
                      <span className="label w-32 flex-none">{t(label)}</span>
                      <a className="link min-w-0 truncate font-semibold" href={url} target="_blank" rel="noopener">{url.replace(/^https?:\/\//, '')}</a>
                      <div className="ml-auto flex gap-2">
                        <CopyButton text={url} />
                        <a className="btn btn-sm" href={url} target="_blank" rel="noopener">{t('Öffnen ↗')}</a>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {buildLog ?? <p className="card p-5 text-sm text-muted">{t('Noch nie deployt. „Jetzt deployen“ baut die App aus dem Repo.')}</p>}
            </>
          )}

          {tab === 'deployments' && (
            <>
              {errorIn('deployments')}
              {buildLog}
              <section {...card(2)}>
                <h2 className="label mb-3">{t('Verlauf')}</h2>
                {maybe.length > 0 && <Suspense fallback={rollbackHint}><When ready={targets.then((ids) => ids.some((id) => maybe.includes(id)))}>{rollbackHint}</When></Suspense>}
                {deployments.length === 0 && <p className="text-sm text-muted">{t('Noch keine Deployments.')}</p>}
                <ul className="rows">
                  {deployments.map((d) => (
                    <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-2.5">
                      <a className="link font-semibold" href={`?tab=deployments&deployment=${d.id}`} aria-current={d.id === shown?.id ? 'true' : undefined}>#{d.id}</a>
                      <span className="min-w-0 text-sm text-muted [overflow-wrap:anywhere]">{d.sha?.slice(0, 7) ?? '–'}{d.branch && ` · ${d.branch}`} · <LocalTime iso={d.created_at.toISOString()} /></span>
                      <span className="flex items-center gap-3">
                        {maybe.includes(d.id) && (
                          <Suspense fallback={rollbackSpace}>
                            <When ready={targets.then((ids) => ids.includes(d.id))} otherwise={<span className="hidden sm:contents">{rollbackSpace}</span>}>
                              <form action={rollbackAction}>
                                <input type="hidden" name="projectId" value={project.id} />
                                <input type="hidden" name="deploymentId" value={d.id} />
                                <Submit className="btn btn-sm" busy={t('Startet …')} aria-label={t('Auf Deploy #{0} zurückrollen', d.id)}>{t('Zurückrollen')}</Submit>
                              </form>
                            </When>
                          </Suspense>
                        )}
                        <Status status={d.status} deploy />
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            </>
          )}

          {tab === 'logs' && (
            <section {...card(1)}>
              <h2 className="label mb-1">{t('Laufzeit-Log')}</h2>
              <p className="mb-3 text-sm text-muted">{t('Letzte 200 Zeilen.')} <a className="link" href={`?tab=logs${runtime ? `&pod=${runtime.pod}` : ''}`}>{t('Neu laden')}</a></p>
              {!runtime ? <pre className="log">{runtime === null ? t('Die Kubernetes-API ist gerade nicht erreichbar. Versuch es gleich nochmals.') : t('Kein laufender Container gefunden.')}</pre> : (
                <>
                  <ul className="rows mb-4 rounded-2xl border-2 border-line px-4">
                    {runtime.pods.map((p) => (
                      <li key={p.name} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5 text-sm">
                        <a className={`link min-w-0 flex-1 [overflow-wrap:anywhere] ${p.name === runtime.pod ? 'font-extrabold' : ''}`} href={`?tab=logs&pod=${p.name}`} aria-current={p.name === runtime.pod ? 'true' : undefined}>{p.name}</a>
                        <span>{t(p.state)}</span>
                        <span className="text-muted">{t('Neustarts: {0}', p.restarts)}</span>
                      </li>
                    ))}
                  </ul>
                  {runtime.before && (
                    <>
                      <h3 className="label mb-2">{t('Vor dem letzten Neustart')}</h3>
                      <p className="mb-2 text-sm text-muted">{t('Exit-Code {0}', runtime.before.exitCode)}{runtime.before.oom && t(', zu wenig RAM')}{runtime.before.at && <> · <LocalTime iso={runtime.before.at.toISOString()} /></>}</p>
                      <pre className="log mb-4">{runtime.before.log || t('Keine Ausgabe.')}</pre>
                      <h3 className="label mb-2">{t('Seither')}</h3>
                    </>
                  )}
                  <pre className="log">{runtime.log || t('Noch keine Ausgabe.')}</pre>
                </>
              )}
            </section>
          )}

          {tab === 'domains' && (
            <section id="domains" {...card(1)}>
              <h2 className="label mb-1">Domains</h2>
              <p className="mb-4 text-sm text-muted">{t('Eigene Domain mit HTTPS. Shipli prüft das DNS alle 5 Sekunden und holt das Zertifikat, sobald es stimmt. Bei Cloudflare geht die orange Wolke, dann SSL/TLS auf „Full (strict)“ stellen.')}</p>
              {errorIn('domains')}
              <Domains projectId={project.id} deployed={!!project.url} />
              <form action={addDomainAction} className="mt-4 flex flex-wrap items-end gap-3">
                <input type="hidden" name="projectId" value={project.id} />
                <label className="field min-w-48 flex-1"><span>Domain</span><input name="domain" placeholder={t('meinefirma.ch')} defaultValue={section === 'domains' ? value : undefined} required autoComplete="off" spellCheck={false} /></label>
                <span className="inline-flex items-center gap-2">
                  <label className="pick"><input type="checkbox" name="www" defaultChecked /> {t('mit und ohne www')}</label>
                  <button type="button" className="info" popoverTarget="www-info" aria-label={t('Was heisst mit und ohne www?')}>i</button>
                </span>
                <div id="www-info" popover="auto" className="card max-w-sm space-y-2 p-5 text-sm">
                  <p className="font-display text-lg font-extrabold">{t('Mit und ohne www')}</p>
                  <p>{t('Mit Häkchen trägt Shipli beide Adressen ein, zum Beispiel')} <code>meinefirma.ch</code> {t('und')} <code>www.meinefirma.ch</code>{t('. Beide bekommen ein Zertifikat.')}</p>
                  <p>{t('Die zuerst eingetippte ist die Hauptdomain, die andere leitet dauerhaft (301) dorthin weiter. So landen Besucher immer auf derselben Adresse, egal ob sie www tippen oder nicht. Die Hauptdomain lässt sich später umstellen.')}</p>
                  <p className="text-muted">{t('Ohne Häkchen gilt nur genau die eingetippte Adresse. Für eine Subdomain wie')} <code>app.meinefirma.ch</code> {t('braucht es meist kein www.')}</p>
                </div>
                <Submit className="btn-primary" busy={t('Wird hinzugefügt …')}>{t('Hinzufügen')}</Submit>
              </form>
              <details id="google" className="mt-6 border-t-2 border-line pt-4" open={section === 'google' || saved?.startsWith('google')}>
                <summary className="label cursor-pointer">Google Search Console{project.google_verification && t(' · aktiv')}</summary>
                <ol className="mt-3 mb-3 list-decimal space-y-1 pl-5 text-sm text-muted">
                  <li>{t('In der Search Console „Property hinzufügen“, Typ „URL-Präfix“, Adresse')} <code>https://{primary?.name ?? 'deine-domain.ch'}</code>.</li>
                  <li>{t('Bei „HTML-Datei“ die Datei google….html herunterladen.')}</li>
                  <li>{t('Hier hochladen.')}</li>
                  <li>{t('In der Search Console auf „Bestätigen“ klicken. Die Datei danach nicht entfernen, Google prüft später nochmals.')}</li>
                </ol>
                <p className="mb-3 text-sm text-muted">{t('Typ „Domain“ geht ohne Shipli: den TXT-Eintrag von Google beim Domain-Anbieter eintragen.')}</p>
                {errorIn('google')}
                {saved === 'google' && project.google_verification && (
                  <p className="notice-ok mb-3" role="status">
                    {t('Hochgeladen. In ein paar Sekunden liefert')} {primary ? <a className="link" href={`https://${primary.name}/${project.google_verification}`} target="_blank" rel="noopener">https://{primary.name}/{project.google_verification}</a> : t('jede Domain mit Zertifikat')} {t('die Datei aus. Jetzt in der Search Console auf „Bestätigen“ klicken.')}
                  </p>
                )}
                {saved === 'google-weg' && <p className="notice-ok mb-3" role="status">{t('Entfernt. Eine schon bestätigte Property kann Google beim nächsten Prüfen wieder verlieren.')}</p>}
                {project.google_verification && (
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border-2 border-line px-4 py-3">
                    <span className="text-sm">
                      {t('Aktiv:')}{' '}
                      {primary ? <a className="link font-semibold" href={`https://${primary.name}/${project.google_verification}`} target="_blank" rel="noopener">{project.google_verification}</a> : <code className="font-semibold">{project.google_verification}</code>}
                    </span>
                    <form action={googleAction}>
                      <input type="hidden" name="projectId" value={project.id} />
                      <input type="hidden" name="remove" value="1" />
                      <Submit className="btn btn-sm" busy={t('Entfernt …')}>{t('Entfernen')}</Submit>
                    </form>
                  </div>
                )}
                <form action={googleAction} className="flex flex-wrap items-end gap-3">
                  <input type="hidden" name="projectId" value={project.id} />
                  <label className="field min-w-48 flex-1"><span>{project.google_verification ? t('Andere Datei hochladen') : t('Datei aus der Search Console')}</span><input type="file" name="file" accept=".html,text/html" required /></label>
                  <Submit className="btn-primary" busy={t('Lädt hoch …')}>{t('Hochladen')}</Submit>
                </form>
              </details>
            </section>
          )}

          {tab === 'env' && (
            <section id="env" {...card(1)}>
              <h2 className="label mb-1">{t('Umgebungsvariablen')}</h2>
              <p className="mb-4 text-sm text-muted">{t('Gelten beim Build und zur Laufzeit. Werte werden nicht mehr angezeigt, nur überschrieben. Wirkt ab dem nächsten Deploy.')}{saved === 'env' && t(' Gespeichert.')}</p>
              {envKeys.length > 0 && (
                <ul className="rows mb-4 rounded-2xl border-2 border-line">
                  {envKeys.map((k) => (
                    <li key={k} className="flex items-center justify-between gap-3 px-4 py-2.5">
                      <code>{k}</code>
                      <form action={unsetEnvAction}>
                        <input type="hidden" name="projectId" value={project.id} />
                        <input type="hidden" name="key" value={k} />
                        <Submit className="btn btn-sm" aria-label={t('{0} löschen', k)}>{t('Löschen')}</Submit>
                      </form>
                    </li>
                  ))}
                </ul>
              )}
              {errorIn('env')}
              <form action={setEnvAction} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="projectId" value={project.id} />
                <label className="field min-w-44 flex-1"><span>Name</span><input name="key" placeholder="DATABASE_URL" pattern="[A-Za-z_][A-Za-z0-9_]*" required autoComplete="off" /></label>
                <label className="field min-w-44 flex-1"><span>{t('Wert')}</span><input name="value" type="password" autoComplete="off" /></label>
                <Submit className="btn-primary" busy={t('Speichert …')}>{t('Speichern')}</Submit>
              </form>
              <EnvImport projectId={project.id} existing={envKeys} dbEnv={db?.env_name ?? null} />
              <Restart project={project} tab="env">
                {t('Liest nur die laufende App eine Variable, braucht es keinen neuen Build: Shipli startet die laufende Version in Sekunden neu, mit den Variablen, dem Ordner und der Datenbank von jetzt. Neuer Code, ein anderer Branch und was der Build aus den Variablen gemacht hat, kommen erst mit „Jetzt deployen“.')}
                {buildKeys.length > 0 && <p className="notice-warn mt-3 text-ink [overflow-wrap:anywhere]">{project.dockerfile
                  ? t('Dieses Projekt baut mit einem Dockerfile, und der Build bekommt alle Variablen als ARG. Was er damit gebaut hat, ändert ein Neustart nicht.')
                  : t('Diese Variablen liest schon der Build, eine Änderung daran wendet ein Neustart nicht an: {0}', buildKeys.join(', '))}</p>}
              </Restart>
            </section>
          )}

          {tab === 'build' && (
            <section id="branch" {...card(1)}>
              <h2 className="label mb-1">Branch</h2>
              <p className="mb-4 text-sm text-muted">{t('Von diesem Branch baut Shipli, und nur Pushes darauf deployen. Leer oder „Standard-Branch“ folgt dem Standard-Branch des Repos. Wirkt ab dem nächsten Deploy; was gerade vom bisherigen Branch baut, geht nicht mehr live.')}{saved === 'branch' && t(' Gespeichert.')}</p>
              {errorIn('branch')}
              <form action={setBranchAction} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="projectId" value={project.id} />
                <BranchField key={project.branch} repo={project.repo} value={project.branch ?? ''} connected={github} />
                <Submit className="btn-primary" busy={t('Speichert …')}>{t('Speichern')}</Submit>
              </form>
            </section>
          )}

          {tab === 'build' && (
            <section id="build" {...card(2)}>
              <h2 className="label mb-1">Build</h2>
              <p className="mb-4 text-sm text-muted">{t('Railpack erkennt Sprache und Framework selbst. Mit Dockerfile baut Shipli genau dieses, die Umgebungsvariablen kommen als Build-Argumente (ARG) und Secrets hinein. Die App muss auf')} <code>$PORT</code> {t('(3000) lauschen. Wirkt ab dem nächsten Deploy.')}{saved === 'build' && t(' Gespeichert.')}</p>
              {errorIn('build')}
              <form action={setBuildAction} className="build-form flex flex-wrap items-end gap-3">
                <input type="hidden" name="projectId" value={project.id} />
                <label className="field w-40"><span>{t('Build-Art')}</span>
                  <select name="type" defaultValue={project.dockerfile ? 'dockerfile' : 'railpack'}>
                    <option value="railpack">Railpack</option>
                    <option value="dockerfile">Dockerfile</option>
                  </select>
                </label>
                <label className="field docker-only min-w-40 flex-1"><span>Dockerfile</span><input name="file" defaultValue={project.dockerfile ?? 'Dockerfile'} autoComplete="off" spellCheck={false} /></label>
                <label className="field docker-only min-w-32 flex-1"><span>{t('Kontext')}</span><input name="context" defaultValue={project.docker_context ?? '.'} autoComplete="off" spellCheck={false} /></label>
                <label className="field docker-only w-36"><span>Stage (optional)</span><input name="target" defaultValue={project.docker_target ?? ''} autoComplete="off" spellCheck={false} /></label>
                <Submit className="btn-primary" busy={t('Speichert …')}>{t('Speichern')}</Submit>
              </form>
            </section>
          )}

          {tab === 'build' && (
            <section id="umschalten" {...card(3)}>
              <h2 className="label mb-1">{t('Sicher umschalten')}</h2>
              <p className="mb-4 text-sm text-muted">{t('Shipli schaltet erst auf die neue Version um, wenn sie läuft. Scheitert das, bleibt oder kommt die bisherige zurück. Hat die App einen dauerhaften Ordner oder passt keine zweite Kopie in deine Grenze, stoppt die bisherige zuerst: Dann ist die App offline, bis die neue läuft oder die bisherige wieder da ist, nach einem Fehler bis etwa vier Minuten. Beide Felder sind freiwillig und gelten ab dem nächsten Deploy.')}{saved === 'umschalten' && <> {t('Gespeichert.')}</>}</p>
              {errorIn('umschalten')}
              <form action={setChecksAction} className="space-y-4">
                <input type="hidden" name="projectId" value={project.id} />
                <div>
                  <label className="field"><span>{t('Healthcheck-Pfad')}</span><input name="health" defaultValue={project.health_path ?? ''} placeholder="/health" maxLength={200} aria-describedby="health-hint" autoComplete="off" spellCheck={false} /></label>
                  <p id="health-hint" className="mt-2 text-sm text-muted">{t('Gesund heisst Status 2xx oder 3xx. Leer: Es reicht, dass die App auf ihrem Port lauscht. Shipli fragt auch nach dem Deploy weiter: Eine Kopie, die 30 Sekunden lang nicht gesund antwortet, bekommt keine Besucher mehr, bis es wieder geht. Prüft der Pfad die Datenbank, sind bei deren Ausfall alle Kopien weg, also besser nur die App selbst prüfen.')}</p>
                </div>
                <div>
                  <label className="field"><span>{t('Befehl vor dem Umschalten')}</span><input name="command" defaultValue={project.pre_deploy_command ?? ''} placeholder="npm run migrate" maxLength={500} aria-describedby="command-hint" autoComplete="off" spellCheck={false} /></label>
                  <p id="command-hint" className="mt-2 text-sm text-muted">{t('Läuft nach jedem Build einmal, mit dem neuen Image, den Variablen und der Datenbank, höchstens 10 Minuten, und braucht so lange Platz für eine Kopie der App. Scheitert er, bleibt die bisherige Version. Der dauerhafte Ordner fehlt ihm, der hängt noch an der laufenden App. Beim Zurückrollen und beim Neustart ohne Build läuft er nicht. Eine Migration macht Shipli nie rückgängig, und die bisherige Version läuft kurz mit dem neuen Schema, nach einem Fehler auch länger: Sie muss damit umgehen können.')}</p>
                </div>
                <Submit className="btn-primary" busy={t('Speichert …')}>{t('Speichern')}</Submit>
              </form>
            </section>
          )}

          {tab === 'kopien' && (
            <section id="kopien" {...card(1)}>
              <h2 className="label mb-1">{t('Kopien')}</h2>
              <p className="mb-4 text-sm text-muted">{t('So viele Kopien der App laufen gleichzeitig, verteilt auf verschiedene Server. Ab zwei übersteht sie den Ausfall eines Servers und deployt ohne Unterbruch. Jede Kopie braucht eigene CPU und eigenen RAM aus deiner Grenze, und die App darf nichts nur im Speicher halten (z. B. Sessions). Wirkt sofort, ohne neuen Build.')}{db && <> {t('Die Datenbank läuft ab zwei Kopien mit zwei Instanzen, die zweite zählt mit RAM und Grösse zu deinen Grenzen. Zurück auf eine Kopie entfernt sie wieder, die Daten bleiben.')}</>}{saved === 'kopien' && t(' Gespeichert.')}</p>
              {errorIn('kopien')}
              {project.volume_mib ? <p className="text-sm text-muted">{t('Dieses Projekt hat einen dauerhaften Ordner. Der hängt immer nur an einer Kopie, darum geht hier nur eine. Entferne ihn zuerst unter „Speicher“ und deploye, dann sind mehr möglich.')}</p> : (
                <form action={setReplicasAction} className="flex flex-wrap items-end gap-3">
                  <input type="hidden" name="projectId" value={project.id} />
                  <label className="field w-48"><span>{t('Anzahl Kopien')}</span>
                    <select key={project.replicas} name="replicas" defaultValue={project.replicas}>
                      <option value="1">{t('Einzeln (1 Kopie)')}</option>
                      <option value="2">{t('Cluster (2 Kopien)')}</option>
                      <option value="3">{t('Cluster (3 Kopien)')}</option>
                    </select>
                  </label>
                  <Submit className="btn-primary" busy={t('Speichert …')}>{t('Speichern')}</Submit>
                </form>
              )}
            </section>
          )}

          {tab === 'ordner' && (
            <section id="ordner" {...card(1)}>
              <h2 className="label mb-1">{t('Dauerhafter Ordner')}</h2>
              <p className="mb-4 text-sm text-muted">{t('Was die App in diesen Ordner schreibt, bleibt bei Deploys und Neustarts erhalten und zieht beim Ausfall eines Servers mit um (drei Kopien auf drei Servern). Alles andere im Container ist nach jedem Deploy weg. Was im Image an diesem Pfad liegt, ist verdeckt. Wirkt ab dem nächsten Deploy, der dann kurz offline ist. Grösse lässt sich nur erhöhen.')}{saved === 'ordner' && t(' Gespeichert.')}</p>
              {errorIn('ordner')}
              {project.replicas > 1 ? <p className="text-sm text-muted">{t('Dieses Projekt läuft mit mehreren Kopien. Ein dauerhafter Ordner hängt immer nur an einer, darum gibt es hier keinen. Speichere Daten in einer Datenbank, oder stell unter „Kopien“ auf eine um.')}</p> : <>
              <form action={setVolumeAction} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="projectId" value={project.id} />
                <label className="field min-w-48 flex-1"><span>{t('Pfad im Container')}</span><input name="path" defaultValue={project.volume_path ?? '/app/data'} required autoComplete="off" spellCheck={false} /></label>
                <label className="field w-36"><span>{t('Grösse (GB)')}</span><input name="size" type="number" step="0.1" min={project.volume_mib ? project.volume_mib / 1024 : 0.1} defaultValue={(project.volume_mib ?? 1024) / 1024} required /></label>
                <Submit className="btn-primary" busy={t('Speichert …')}>{project.volume_mib ? t('Ändern') : t('Ordner anlegen')}</Submit>
              </form>
              {project.volume_mib && (
                <form action={removeVolumeAction} className="mt-4 flex flex-wrap items-end gap-3 border-t-2 border-line pt-4">
                  <input type="hidden" name="projectId" value={project.id} />
                  <label className="field min-w-48 flex-1"><span>{t('Ordner entfernen, die Daten löscht der nächste Deploy oder Neustart ohne Build. Zum Bestätigen')} <strong className="text-ink">{project.name}</strong> {t('eintippen')}</span>
                    <input name="confirm" required autoComplete="off" spellCheck={false} />
                  </label>
                  <Submit className="btn-primary danger" busy={t('Entfernt …')}>{t('Ordner entfernen')}</Submit>
                </form>
              )}
              <Restart project={project} tab="ordner">
                {t('Der Ordner braucht keinen neuen Build: Shipli startet die laufende Version in Sekunden neu, mit dem Ordner, den Variablen und der Datenbank von jetzt. Ein entfernter Ordner wird dabei samt Daten gelöscht.')}
              </Restart>
              </>}
            </section>
          )}

          {tab === 'datenbank' && (
            <section id="datenbank" {...card(1)}>
              <h2 className="label mb-1">{t('Datenbank')}</h2>
              <p className="mb-4 text-sm text-muted">{t('Eigenes Postgres 18 nur für dieses Projekt, im Cluster-Modus mit zwei Instanzen auf verschiedenen Servern und automatischem Umschalten. Nur deine Apps erreichen es. Braucht')} {project.replicas > 1 ? t('zweimal') : t('einmal')} {t('512 MiB RAM aus deiner Grenze, die Grösse zählt zu Ordnern und Datenbanken')}{project.replicas > 1 && t(' (doppelt)')}{t('. Beim Build ist die Datenbank nicht erreichbar: Migrationen gehören unter „Build“ in den Befehl vor dem Umschalten. Ob sie gesichert wird, legt der Admin fest.')}{saved === 'datenbank' && t(' Gespeichert.')}</p>
              {errorIn('datenbank')}
              {!db ? (
                <form action={createDatabaseAction} className="flex flex-wrap items-end gap-3">
                  <input type="hidden" name="projectId" value={project.id} />
                  <label className="field w-36"><span>{t('Grösse (GB)')}</span><input name="size" type="number" step="0.5" min={DB_MIN_MIB / 1024} max={DB_MAX_MIB / 1024} defaultValue={project.replicas > 1 ? 0.5 : 1} required /></label>
                  <label className="pick"><input type="checkbox" name="env" defaultChecked /> {t('URL als Variable')}</label>
                  <label className="field min-w-44 flex-1"><span>{t('Name der Variable')}</span><input name="env_name" defaultValue="DATABASE_URL" pattern="[A-Za-z_][A-Za-z0-9_]*" autoComplete="off" spellCheck={false} /></label>
                  <Submit className="btn-primary" busy={t('Wird angelegt …')}>{t('Datenbank anlegen')}</Submit>
                </form>
              ) : (
                <>
                  <div className="rows mb-4 rounded-2xl border-2 border-line px-4">
                    <p className="py-2.5 text-sm"><span className="label mr-3">{t('Stand')}</span>{dbState ? t('{0} · {1} von {2} Instanzen', t(isReady(dbState) ? 'bereit' : dbState.phase), dbState.ready, dbState.instances) : t('unbekannt')} · <a className="link" href="?tab=datenbank">{t('Neu laden')}</a></p>
                    <p className="py-2.5 text-sm"><span className="label mr-3">{t('Grösse')}</span>{(db.size_mib / 1024).toLocaleString(t.locale)} {t('GB pro Instanz')}</p>
                    <p className="py-2.5 text-sm"><span className="label mr-3">{t('Im Cluster')}</span><code>{project.name}-db-rw:5432</code>{t(', Datenbank und User')} <code>app</code></p>
                  </div>
                  <form action={setDatabaseEnvAction} className="flex flex-wrap items-end gap-3">
                    <input type="hidden" name="projectId" value={project.id} />
                    <label className="pick"><input type="checkbox" name="env" defaultChecked={!!db.env_name} /> {t('URL als Variable')}</label>
                    <label className="field min-w-44 flex-1"><span>{t('Name der Variable')}</span><input name="env_name" defaultValue={db.env_name ?? 'DATABASE_URL'} pattern="[A-Za-z_][A-Za-z0-9_]*" autoComplete="off" spellCheck={false} /></label>
                    <Submit className="btn-primary" busy={t('Speichert …')}>{t('Speichern')}</Submit>
                  </form>
                  <p className="mt-2 text-sm text-muted">{t('Enthält Passwort und Adresse, Shipli zeigt sie nie an. Wirkt sofort, die App startet ohne neuen Build neu. Eine gleichnamige Variable unter „Variablen“ wird überdeckt.')}</p>
                  <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3 border-t-2 border-line pt-4">
                    <p className="min-w-48 flex-1 text-sm text-muted">{t('Alle Daten als SQL-Datei (.sql.gz), zum Einspielen mit psql. Der Download beginnt nach einigen Sekunden und braucht so lange 256 MiB RAM aus deiner Grenze.')}</p>
                    <DownloadDatabase projectId={project.id} />
                  </div>
                  <ImportDatabase projectId={project.id} project={project.name} initial={lastDbImport ?? null} />
                  <form action={deleteDatabaseAction} className="mt-4 flex flex-wrap items-end gap-3 border-t-2 border-line pt-4">
                    <input type="hidden" name="projectId" value={project.id} />
                    <label className="field min-w-48 flex-1"><span>{t('Datenbank mit allen Daten löschen. Zum Bestätigen')} <strong className="text-ink">{project.name}</strong> {t('eintippen')}</span>
                      <input name="confirm" required autoComplete="off" spellCheck={false} />
                    </label>
                    <Submit className="btn-primary danger" busy={t('Wird gelöscht …')}>{t('Datenbank löschen')}</Submit>
                  </form>
                </>
              )}
            </section>
          )}

          {kind && (
            <Backups key={kind} projectId={project.id} project={project.name} kind={kind} enabled={backupsEnabled()} exists={kind === 'folder' ? !!project.volume_mib : !!db}
              backups={backups.map((b) => ({ source: b.source, at: b.at.toISOString(), kept: b.kept }))} initial={restore && { ...restore, at: restore.at.toISOString() }}
              error={section === `${tab}-backup` ? error : undefined} />
          )}

          {tab === 'loeschen' && (
            <section id="loeschen" {...card(1)}>
              <h2 className="label mb-1">{t('Projekt löschen')}</h2>
              <p className="mb-4 text-sm text-muted">{t('Löscht die App, ihre Domains mit Zertifikaten, die Variablen, den Verlauf, den dauerhaften Ordner und die Datenbank mit allen Daten. Lässt sich nicht rückgängig machen.')}</p>
              {errorIn('loeschen')}
              <form action={deleteProjectAction} className="flex flex-wrap items-end gap-3">
                <input type="hidden" name="projectId" value={project.id} />
                <label className="field min-w-48 flex-1"><span>{t('Zum Bestätigen')} <strong className="text-ink">{project.name}</strong> {t('eintippen')}</span>
                  <input name="confirm" required autoComplete="off" spellCheck={false} />
                </label>
                <Submit className="btn-primary danger" busy={t('Wird gelöscht …')}>{t('Projekt löschen')}</Submit>
              </form>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
