'use client';

import { useEffect, useRef, useState } from 'react';
import type { Repo } from '../src/github.ts';
import { useT } from './lang.tsx';

/**
 * Branch eines Repos, leer = Standard-Branch. Mit GitHub (connected) eine Auswahl, sonst oder wenn die Liste nicht kommt ein
 * Textfeld; ohne repo bleibt es beim Laden (app/page.tsx). Wer value oder repo ändert, gibt einen neuen key mit: React setzt
 * Formulare nach dem Absenden auf den Anfang zurück.
 */
export function BranchField({ repo, value = '', connected }: { repo: string; value?: string; connected: boolean }) {
  const t = useT();
  // undefined: lädt noch, null: keine Liste
  const [names, setNames] = useState<string[] | null | undefined>(connected ? undefined : null);
  const [chosen, setChosen] = useState(value);

  useEffect(() => {
    if (!connected || !repo) return;
    const stop = new AbortController();
    fetch(`/api/github/branches?repo=${encodeURIComponent(repo)}`, { signal: stop.signal })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((list) => { if (!stop.signal.aborted) setNames(list); });
    return () => stop.abort();
  }, [repo, connected]);

  return (
    <label className="field min-w-44 flex-1"><span>Branch</span>
      {names === null
        ? <input name="branch" defaultValue={chosen} placeholder={t('Standard-Branch')} autoComplete="off" autoCapitalize="none" spellCheck={false} />
        : (
          // key: neue Optionen in einem bestehenden select verlören die Auswahl
          <select key={names ? 'da' : 'laedt'} name="branch" defaultValue={chosen} onChange={(e) => setChosen(e.target.value)} aria-busy={!names}>
            <option value="">{t('Standard-Branch')}</option>
            {chosen && !names?.includes(chosen) && <option value={chosen}>{names ? t('{0} (gibt es nicht mehr)', chosen) : chosen}</option>}
            {names?.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        )}
    </label>
  );
}

/** Repo und dazu seine Branches, für ein neues Projekt mit verbundenem GitHub. */
export function RepoFields({ repos }: { repos: Pick<Repo, 'url' | 'fullName' | 'private'>[] }) {
  const t = useT();
  const select = useRef<HTMLSelectElement>(null);
  const [repo, setRepo] = useState(repos[0].url);

  // nach einem Fehler springt das Formular aufs erste Repo zurück; die Branches müssen mit, sonst gehörten sie zu einem anderen
  useEffect(() => {
    const form = select.current?.form;
    const reset = () => setRepo(repos[0].url);
    form?.addEventListener('reset', reset);
    return () => form?.removeEventListener('reset', reset);
  }, [repos]);

  return (
    <>
      <label className="field min-w-56 flex-[2]"><span>Repo</span>
        <select ref={select} name="repo" required onChange={(e) => setRepo(e.target.value)}>
          {repos.map((r) => <option key={r.url} value={r.url}>{r.fullName}{r.private ? t(' (privat)') : ''}</option>)}
        </select>
      </label>
      <BranchField key={repo} repo={repo} connected />
    </>
  );
}
