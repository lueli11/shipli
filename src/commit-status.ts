import { setTimeout as sleep } from 'node:timers/promises';
import { link } from './alarm.ts';
import { sql } from './db.ts';
import { repoName } from './deploy.ts';
import { githubApp, setCommitStatus } from './github.ts';
import { pickLang, translator } from './i18n.ts';

// Haken oder Kreuz am Commit auf GitHub. Bei einem öffentlichen Repo liest das jeder: nie, warum ein Deploy scheiterte
const SHOWN = {
  building: { state: 'pending', description: 'Deploy läuft' },
  done: { state: 'success', description: 'Deploy ist online' },
  failed: { state: 'failure', description: 'Deploy fehlgeschlagen' },
} as const;
const STOPPED = 'Deploy ist fertig, die App ist gestoppt';

// so lange bis zum zweiten und dritten Versuch: ohne sie bliebe der Commit nach einer Störung bei GitHub auf „läuft“
const RETRY_MS = [10_000, 60_000];

const queue = new Map<number, Promise<void>>();

/**
 * Schreibt an den Commit, wie der Deploy jetzt steht. Wirft nie; mit void aufrufen, an GitHub soll kein Deploy hängen.
 * Pro Deploy nacheinander: ein langsames „läuft“ träfe sonst nach dem Ergebnis ein und bliebe stehen.
 */
export function reportDeploy(id: number, retryMs = RETRY_MS): Promise<void> {
  const next = (queue.get(id) ?? Promise.resolve()).then(() => report(id, retryMs)).finally(() => {
    if (queue.get(id) === next) queue.delete(id);
  });
  queue.set(id, next);
  return next;
}

async function report(id: number, retryMs: number[]): Promise<void> {
  for (const wait of [...retryMs, undefined]) {
    let ended = false;
    try {
      const [d] = await sql<{ status: keyof typeof SHOWN; sha: string; keep_stopped: boolean; project_id: number; repo: string; project: string; twin: boolean; user_id: number; lang: string }[]>`
        SELECT d.status, d.sha, d.keep_stopped, d.project_id, p.repo, p.name AS project, p.user_id, u.lang,
          EXISTS (SELECT 1 FROM projects alt WHERE alt.name = p.name AND lower(alt.repo) = lower(p.repo) AND alt.id < p.id) AS twin
        FROM deployments d JOIN projects p ON p.id = d.project_id JOIN users u ON u.id = p.user_id
        WHERE d.id = ${id} AND d.sha ~ '^[0-9a-f]{40}$'
          -- ein späterer Deploy desselben Commits schreibt an dieselbe Stelle
          AND NOT EXISTS (SELECT 1 FROM deployments neu WHERE neu.project_id = d.project_id AND neu.sha = d.sha AND neu.id > d.id)`;
      const app = d && (await githubApp(d.user_id));
      if (!app?.installation_id) return;
      ended = d.status !== 'building';
      const { state, description } = SHOWN[d.status];
      return await setCommitStatus(app, repoName(d.repo)!, d.sha, {
        state,
        // zwei Projekte können dasselbe Repo haben, jedes braucht seine Zeile. Ohne den Namen des Users, die Zeile ist öffentlich
        context: `shipli/${d.project}${d.twin ? `#${d.project_id}` : ''}`,
        description: translator(pickLang(d.lang, null))(d.status === 'done' && d.keep_stopped ? STOPPED : description),
        target_url: link(`/projects/${d.project_id}?tab=deployments&deployment=${id}`),
      });
    } catch (err) {
      console.warn(`Commit-Status zu Deploy #${id}: ${(err as Error).message}`);
      // ohne status kam keine Antwort; auf eine Ablehnung wie 404 (Repo nicht freigegeben) folgt keine bessere
      const { status = 500 } = err as { status?: number };
      if (!ended || wait === undefined || (status < 500 && status !== 429)) return;
      await sleep(wait, undefined, { ref: false });
    }
  }
}
