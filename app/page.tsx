import { Suspense } from 'react';
import { githubApp, listRepos, type GithubApp, type Repo } from '../src/github.ts';
import { listProjects } from '../src/projects.ts';
import { createProjectAction } from './actions.ts';
import { requireUser } from './session.ts';
import { ErrorBox } from './error-box.tsx';
import { BranchField, RepoFields } from './branch-field.tsx';
import { Status } from './status.tsx';
import { FirstSteps } from './first-steps.tsx';
import { PageHead } from './page-head.tsx';
import { GithubIcon } from './github-icon.tsx';
import { Submit } from './submit.tsx';
import { getT } from './i18n.ts';

/** Repo und Branch für ein neues Projekt. Mit GitHub wartet es auf die Liste (eine Anfrage je 100 Repos), ohne Liste tippt der User die Adresse. */
async function Repos({ app }: { app?: GithubApp }) {
  const t = await getT();
  let repos: Repo[] = [];
  let error = '';
  if (app?.installation_id) {
    try {
      repos = await listRepos(app);
    } catch (err) {
      error = (err as Error).message;
    }
  }
  if (repos.length > 0) return <RepoFields repos={repos.map(({ url, fullName, private: isPrivate }) => ({ url, fullName, private: isPrivate }))} />;
  return (
    <>
      {error && <div className="order-first -mb-3 w-full"><ErrorBox error={error} /></div>}
      <label className="field min-w-56 flex-[2]"><span>{t('Öffentliches GitHub-Repo')}</span><input name="repo" type="url" placeholder="https://github.com/user/repo" required /></label>
      <BranchField repo="" connected={false} />
    </>
  );
}

export default async function Home({ searchParams }: { searchParams: Promise<{ error?: string; nojs?: string }> }) {
  const t = await getT();
  const user = await requireUser();
  const { error, nojs } = await searchParams;
  const [projects, app] = await Promise.all([listProjects(user.id), githubApp(user.id)]);
  return (
    <main>
      <PageHead icon="projects" color="var(--t-projects)" title={t('Projekte')} question={t('Was läuft gerade?')} />
      {/* fragt DNS und Cluster, die Seite wartet nicht darauf */}
      <Suspense fallback={null}><FirstSteps user={user} /></Suspense>
      {projects.length === 0 ? (
        <p className="card rise p-5 text-muted" style={{ ['--i' as string]: 1 }}>{t('Noch keine Projekte. Leg unten dein erstes an.')}</p>
      ) : (
        <ul className="grid gap-4 sm:grid-cols-2">
          {projects.map((p, i) => (
            <li key={p.id} className="rise" style={{ ['--i' as string]: i + 1 }}>
              {/* Name als Link über die ganze Karte, die App-Adresse liegt darüber (Link in Link ist in HTML verboten) */}
              <div className="card tile relative flex h-full flex-col gap-3 p-5">
                <a href={`/projects/${p.id}`} className="font-display text-xl font-extrabold after:absolute after:inset-0 after:rounded-[20px]">{p.name}</a>
                <span className="truncate text-sm text-muted">{p.repo.replace('https://github.com/', '')}{p.branch && ` · ${p.branch}`}</span>
                {p.live && (
                  <a href={p.live} target="_blank" rel="noopener" className="link relative z-10 max-w-full self-start truncate text-sm font-semibold">
                    {p.live.replace(/^https?:\/\//, '')} ↗
                  </a>
                )}
                {p.stopped ? <span className="text-sm text-muted">{t('Gestoppt')}</span> : <Status status={p.status} />}
              </div>
            </li>
          ))}
        </ul>
      )}

      <section id="neu" className="card rise mt-8 p-5" style={{ ['--i' as string]: projects.length + 1 }}>
        <h2 className="label mb-4">{t('Neues Projekt')}</h2>
        <ErrorBox error={error} />
        <form action={createProjectAction} className="flex flex-wrap items-end gap-3">
          <label className="field min-w-44 flex-1"><span>Name</span><input name="name" placeholder={t('Meine Seite')} required /></label>
          {app?.installation_id && !nojs ? (
            // Kein Adressfeld als Platzhalter: die Liste würde Getipptes durch ihr erstes Repo ersetzen. required ohne Auswahl
            // hält das Absenden zurück. key: nach einem Fehler steht er sofort da, sonst wartete auch die Meldung auf GitHub
            <Suspense key={error} fallback={<>
              <label className="field min-w-56 flex-[2]"><span>Repo</span><select name="repo" required aria-busy><option value="">{t('Lädt …')}</option></select></label>
              <BranchField repo="" connected />
              {/* erst ein Skript setzt die Liste ein; ohne wartet die ganze Seite auf sie */}
              <noscript><a className="link" href="/?nojs=1#neu">{t('Ohne JavaScript weiter')}</a></noscript>
            </>}>
              <Repos app={app} />
            </Suspense>
          ) : <Repos app={app} />}
          <label className="field w-48"><span>{t('Betriebsart')}</span>
            <select name="mode" defaultValue="single">
              <option value="single">{t('Einzeln (1 Kopie)')}</option>
              <option value="cluster">{t('Cluster (2 Kopien)')}</option>
            </select>
          </label>
          <Submit className="btn-primary" busy={t('Wird angelegt …')}>{t('Anlegen')}</Submit>
        </form>
        <p className="mt-3 text-sm text-muted">{t('Cluster: zwei Kopien auf verschiedenen Servern, die App übersteht den Ausfall eines Servers und deployt ohne Unterbruch. Braucht doppelt so viel CPU und RAM, hat keinen dauerhaften Ordner, und die App darf nichts nur im Speicher halten (z. B. Sessions). Lässt sich später im Projekt unter „Kopien“ ändern, auch auf drei.')}</p>
        <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-[var(--hair)] pt-4 text-sm text-muted">
          {!app && <>
            <a className="btn" href="/api/github/create-app"><GithubIcon /> {t('GitHub App erstellen')}</a>
            <span>{t('für private Repos und Deploy bei jedem Push. Shipli legt sie bei GitHub für dich an, danach wählst du die Repos aus.')}</span>
          </>}
          {app && !app.installation_id && <>
            <a className="btn" href="/api/github/install"><GithubIcon /> {t('App installieren')}</a>
            <span>{t('Deine App')} <a className="link" href={app.html_url}>{app.slug}</a> {t('ist erstellt, aber noch auf keinem Repo installiert.')}</span>
          </>}
          {app?.installation_id && <>
            <span className="inline-flex items-center gap-2"><GithubIcon /> {t('Verbunden über')} <a className="link" href={app.html_url}>{app.slug}</a>{t('. Nach jedem Push auf den Branch des Projekts deployt Shipli neu.')}</span>
            <a className="btn btn-sm" href="/api/github/install">{t('Repos freigeben')}</a>
          </>}
        </div>
      </section>
    </main>
  );
}
