import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { KubeConfig } from '@kubernetes/client-node';
import type { TransactionSql } from 'postgres';
import { sql } from './db.ts';
import { defaultBranch, deploy, FAIL, STEP, hasImage, headSha, hostOf, httpsOf, imageBytes, repoName, removeApp, removeNamespace, scaleApp, hideAppUrl, toName, validate, validateBranch, validateBuild, validateEnvKey, validateReplicas, validateVolumePath, type Build, type DeployInput } from './deploy.ts';
import { cloneToken, findRepo, githubApp, installationToken } from './github.ts';
import { envAt, seal, unseal } from './crypt.ts';
import { deleteDomainObjects, deleteTls, listDomains } from './domains.ts';
import { checkPassword, createPasswordReset, removeSecondFactor, type User } from './auth.ts';
import { checkStorage, countLostUploads, getLimits, registryRoom } from './limits.ts';
import { allocatedMib, checkCopies, dbInstances, getDatabase, patchAppEnv, refreshDbPolicy, scaleCopies, scaleDatabase } from './databases.ts';
import { mailFailedDeploy } from './alarm.ts';
import { reportDeploy } from './commit-status.ts';
import { refuseRestoring } from './restore-lock.ts';
import { openRollouts, undoRollout, validateCommand, validateHealthPath } from './rollout.ts';

// Jede Abfrage filtert nach user_id: das ist die Grenze zwischen den Usern (bei Kubero fehlte genau das)

/** branch: null heisst Standard-Branch des Repos */
export type Project = { id: number; name: string; repo: string; branch: string | null; status: string | null; url: string | null; stopped: boolean };
export type Deployment = { id: number; status: 'building' | 'done' | 'failed'; sha: string | null; branch: string | null; url: string | null; log: string; created_at: Date };

/** live: Adresse zum Öffnen, die Hauptdomain wenn sie ein Zertifikat hat, sonst die Shipli-Adresse; nur wenn je ein Deploy klappte. */
export async function listProjects(userId: number): Promise<(Project & { live: string | null; deployment_id: number | null })[]> {
  return sql<(Project & { live: string | null; deployment_id: number | null })[]>`
    SELECT p.id, p.name, p.repo, p.branch, p.stopped, d.status, d.url, d.id AS deployment_id,
      CASE WHEN ok.url IS NOT NULL THEN coalesce('https://' || dom.name, CASE WHEN ${!hideAppUrl()} THEN ok.url END) END AS live
    FROM projects p
    LEFT JOIN LATERAL (SELECT id, status, url FROM deployments WHERE project_id = p.id ORDER BY -id LIMIT 1) d ON true
    LEFT JOIN LATERAL (SELECT url FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY -id LIMIT 1) ok ON true
    LEFT JOIN domains dom ON dom.project_id = p.id AND dom.is_primary AND dom.status = 'cert'
    WHERE p.user_id = ${userId} ORDER BY p.name`;
}

// IDs kommen aus der URL; "abc" oder ein fehlender Wert ergibt NaN, und Postgres würde dann abbrechen
const isId = (n: number) => Number.isSafeInteger(n) && n > 0;

type ProjectDetails = Project & { google_verification: string | null; volume_path: string | null; volume_mib: number | null;
  dockerfile: string | null; docker_context: string | null; docker_target: string | null; health_path: string | null; pre_deploy_command: string | null; replicas: number; stopped: boolean };

export async function getProject(userId: number, projectId: number): Promise<ProjectDetails | undefined> {
  if (!isId(projectId)) return undefined;
  const [p] = await sql<ProjectDetails[]>`
    SELECT p.id, p.name, p.repo, p.branch, p.google_verification, p.volume_path, p.volume_mib, p.dockerfile, p.docker_context, p.docker_target, p.health_path, p.pre_deploy_command, p.replicas, p.stopped, d.status, d.url FROM projects p
    LEFT JOIN LATERAL (SELECT status, url FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY -id LIMIT 1) d ON true
    WHERE p.id = ${projectId} AND p.user_id = ${userId}`;
  return p;
}

/** Eingabe des Users; leer heisst Standard-Branch. */
function toBranch(v: string | null | undefined): string | null {
  const branch = v?.trim() || null;
  if (branch !== null) validateBranch(branch);
  return branch;
}

export async function createProject(user: User, name: string, repo: string, replicas = 1, branchName?: string | null): Promise<number> {
  repo = repo.trim().replace(/\.git$|\/$/, '');
  name = toName(name);
  validate({ user: user.name, project: name, repo, replicas });
  const branch = toBranch(branchName);
  try {
    return await sql.begin(async (tx) => {
      // FOR UPDATE: zwei gleichzeitige Anfragen können die Grenze nicht gemeinsam überschreiten
      const [u] = await tx<{ max: number; n: number }[]>`
        SELECT max_projects AS max, (SELECT count(*)::int FROM projects WHERE user_id = ${user.id}) AS n FROM users WHERE id = ${user.id} FOR UPDATE`;
      if (u && u.n >= u.max) throw new Error(`Du hast schon ${u.n} von ${u.max} Projekten. Lösche eines oder frag den Admin nach mehr.`);
      const [p] = await tx<{ id: number }[]>`INSERT INTO projects (user_id, name, repo, replicas, branch) VALUES (${user.id}, ${name}, ${repo}, ${replicas}, ${branch}) RETURNING id`;
      return p.id;
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new Error(`Projekt "${name}" gibt es schon`);
    throw err;
  }
}

/** Ein laufender Build oder ein Zurückholen würde die App nach dem Löschen wieder anlegen. */
async function refuseBuilding(db: typeof sql | TransactionSql, userId: number, projectId: number | null = null): Promise<void> {
  const [building] = await db`SELECT 1 FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE p.user_id = ${userId} AND p.id = coalesce(${projectId}::int, p.id) AND d.status = 'building' AND d.alive_at > now() - interval '2 minutes'`;
  if (building) throw new Error('Es läuft noch ein Build, bitte warten bis er fertig ist');
  await refuseRestoring(db, userId, projectId);
}

export async function deleteProject(user: User, projectId: number, confirm: string): Promise<void> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (confirm.trim() !== project.name) throw new Error(`Zum Löschen genau "${project.name}" eintippen`);
  await refuseBuilding(sql, user.id, projectId);
  // zuerst im Cluster: schlägt das fehl, bleibt das Projekt in der Liste und Löschen lässt sich wiederholen
  for (const d of await listDomains(user.id, projectId)) await deleteDomainObjects(user.name, project.name, d);
  await deleteTls(user.name, httpsOf(project.name));
  await removeApp(user.name, project.name);
  await sql.begin(async (tx) => {
    // nochmals prüfen, inzwischen kann ein Deploy begonnen haben; FOR UPDATE: ab hier beginnt keiner mehr
    await tx`SELECT id FROM projects WHERE id = ${projectId} AND user_id = ${user.id} FOR UPDATE`;
    await refuseBuilding(tx, user.id, projectId);
    await tx`DELETE FROM projects WHERE id = ${projectId} AND user_id = ${user.id}`;
  });
}

export async function deleteAccount(user: User, password: string, confirm: string, code = ''): Promise<void> {
  if (confirm.trim() !== user.name) throw new Error(`Zum Löschen genau "${user.name}" eintippen`);
  await checkPassword(user, password, code);
  // sonst gäbe es keinen Admin mehr, und ohne User legte der nächste Start ihn mit dem Anfangspasswort neu an
  const [other] = await sql`SELECT 1 FROM users WHERE is_admin AND suspended_at IS NULL AND id <> ${user.id} UNION ALL SELECT 1 FROM users WHERE id = ${user.id} AND NOT is_admin`;
  if (!other) throw new Error('Du bist der letzte Admin. Lade zuerst einen anderen Admin ein.');
  await removeAccount(user);
}

/** Ein Admin löscht das Konto eines anderen, mit seinem eigenen Passwort. */
export async function deleteUser(admin: User, userId: number, password: string, confirm: string, code = ''): Promise<void> {
  const user = await sql.begin((tx) => otherUser(tx, admin, userId));
  if (confirm.trim() !== user.name) throw new Error(`Zum Löschen genau "${user.name}" eintippen`);
  await checkPassword(admin, password, code);
  await removeAccount(user, (tx) => otherUser(tx, admin, userId));
  console.log(`Konto ${user.name} gelöscht von ${admin.name}`);
}

/**
 * Konto, über das der Admin bestimmt, nie sein eigenes. FOR UPDATE auf alle Admins: zwei, die sich gleichzeitig
 * sperren, kommen nacheinander dran, und der zweite ist dann keiner mehr. So bleibt immer ein Admin übrig.
 */
async function otherUser(tx: TransactionSql, admin: User, userId: number): Promise<User> {
  const admins = await tx<{ id: number; suspended_at: Date | null }[]>`SELECT id, suspended_at FROM users WHERE is_admin ORDER BY id FOR UPDATE`;
  if (!admins.some((a) => a.id === admin.id && !a.suspended_at)) throw new Error('Das darf nur ein Admin');
  if (userId === admin.id) throw new Error('Dein eigenes Konto verwaltest du unter „Konto“');
  const [user] = isId(userId) ? await tx<User[]>`SELECT id, email, name FROM users WHERE id = ${userId}` : [];
  if (!user) throw new Error('User nicht gefunden');
  return user;
}

const isSuspended = async (userId: number) => (await sql`SELECT 1 FROM users WHERE id = ${userId} AND suspended_at IS NOT NULL`).length > 0;

/** Sperren: kein Login, keine Tokens, keine Deploys, alle Apps stehen. Entsperren startet, was vorher lief. */
export async function setSuspended(admin: User, userId: number, suspended: boolean): Promise<void> {
  const user = await sql.begin(async (tx) => {
    const u = await otherUser(tx, admin, userId);
    await tx`UPDATE users SET suspended_at = ${suspended ? new Date() : null} WHERE id = ${u.id}`;
    if (suspended) await tx`DELETE FROM sessions WHERE user_id = ${u.id}`;
    return u;
  });
  console.log(`Konto ${user.name} ${suspended ? 'gesperrt' : 'entsperrt'} von ${admin.name}`);
  // erst die Sperre, dann die Apps: ein Deploy, der noch läuft, sieht sie am Ende und stoppt seine App selbst (runDeploy)
  const projects = await sql<{ name: string; replicas: number }[]>`SELECT name, replicas FROM projects p WHERE user_id = ${user.id} AND NOT stopped
    -- wird gerade ein Backup zurückgeholt, startet der Dienst die App am Ende selbst
    AND (${suspended} OR NOT EXISTS (SELECT 1 FROM restores WHERE project_id = p.id AND status IN ('waiting', 'running')))`;
  const results = await Promise.allSettled(projects.map((p) => scaleApp(user.name, p.name, suspended ? 0 : p.replicas)));
  const failed = projects.filter((_, i) => results[i].status === 'rejected').map((p) => p.name);
  if (failed.length) throw new Error(suspended
    ? `Das Konto ist gesperrt, aber diese Apps liessen sich nicht stoppen: ${failed.join(', ')}. Entsperre und sperre es nochmals.`
    : `Das Konto ist entsperrt, aber diese Apps liessen sich nicht starten: ${failed.join(', ')}. Sperre und entsperre es nochmals.`);
}

/** Für jemanden, der sein Gerät verloren hat. Danach reicht bei ihm das Passwort, ausser die Pflicht für Admins gilt. */
export async function removeUserSecondFactor(admin: User, userId: number, password: string, code = ''): Promise<void> {
  const user = await sql.begin((tx) => otherUser(tx, admin, userId));
  await checkPassword(admin, password, code);
  await removeSecondFactor(user.id);
  console.log(`Zweiter Faktor von ${user.name} entfernt von ${admin.name}`);
}

/** Link für ein neues Passwort, den der Admin selbst weitergibt; geht auch ohne Mailserver. */
export async function resetUserPassword(admin: User, userId: number): Promise<string> {
  const user = await sql.begin((tx) => otherUser(tx, admin, userId));
  if (await isSuspended(user.id)) throw new Error('Das Konto ist gesperrt');
  console.log(`Link für ein neues Passwort von ${user.name} erzeugt von ${admin.name}`);
  return createPasswordReset(user.id);
}

/** Alles, was zum Konto gehört: Namespace im Cluster, dann die Zeilen in der Datenbank. check: nochmals vor dem Löschen. */
async function removeAccount(user: User, check?: (tx: TransactionSql) => Promise<unknown>): Promise<void> {
  await refuseBuilding(sql, user.id);
  // zuerst im Cluster: schlägt das fehl, bleibt das Konto und Löschen lässt sich wiederholen
  await removeNamespace(user.name);
  // Projekte, Variablen, Verlauf, Domains, Sessions und GitHub-Verbindung hängen per ON DELETE CASCADE am User.
  // Name sperren: wer ihn neu bekäme, erbte die Images in zot
  await sql.begin(async (tx) => {
    await check?.(tx);
    // wie in deleteProject; die Sperre am User hält neue Projekte auf
    await tx`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
    await tx`SELECT id FROM projects WHERE user_id = ${user.id} FOR UPDATE`;
    await refuseBuilding(tx, user.id);
    await tx`INSERT INTO deleted_names (name) VALUES (${user.name}) ON CONFLICT DO NOTHING`;
    await tx`DELETE FROM users WHERE id = ${user.id}`;
  });
}

export async function listDeployments(userId: number, projectId: number): Promise<Omit<Deployment, 'log'>[]> {
  return sql<Omit<Deployment, 'log'>[]>`
    SELECT d.id, d.status, d.sha, d.branch, d.url, d.created_at FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE d.project_id = ${projectId} AND p.user_id = ${userId} ORDER BY -d.id LIMIT 20`;
}

export async function getDeployment(userId: number, deploymentId: number): Promise<Deployment | undefined> {
  if (!isId(deploymentId)) return undefined;
  const [d] = await sql<Deployment[]>`
    SELECT d.id, d.status, d.sha, d.branch, d.url, d.created_at,
      coalesce((SELECT string_agg(text, '' ORDER BY pos) FROM deployment_log_chunks WHERE deployment_id = d.id), '') || d.log AS log
    FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE d.id = ${deploymentId} AND p.user_id = ${userId}`;
  return d && { ...d, url: hideAppUrl() ? null : d.url };
}

/** getDeployment ohne das Log, für alle, die nur auf den Status warten: das Log wird über 1 MB gross. */
export async function getDeploymentState(userId: number, deploymentId: number): Promise<Omit<Deployment, 'log'> | undefined> {
  if (!isId(deploymentId)) return undefined;
  const [d] = await sql<Omit<Deployment, 'log'>[]>`
    SELECT d.id, d.status, d.sha, d.branch, d.url, d.created_at FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE d.id = ${deploymentId} AND p.user_id = ${userId}`;
  return d && { ...d, url: hideAppUrl() ? null : d.url };
}

const MARK_BYTES = 64;
const markOf = (log: Buffer) => createHash('sha256').update(log.subarray(-MARK_BYTES)).digest('base64url').slice(0, 12);

/**
 * Was seit Byte after ans Log kam. Bytes, weil Postgres und JS Zeichen verschieden zählen. Während des Builds liest das nur
 * die Stücke ab dort, nicht das ganze Log. mark kommt aus der Antwort davor und steht für die letzten Bytes vor after.
 * Stimmt es nicht mehr (gekürzt, oder das Umschalten der Datenbank verlor das letzte Stück), kommt das ganze Log, mit from 0.
 */
export async function getLogSince(userId: number, deploymentId: number, after = 0, mark = ''): Promise<{ id: number; status: string; url: string | null; from: number; bytes: number; mark: string; log: string } | undefined> {
  if (isId(deploymentId) && isId(after) && after < 2 ** 31) {
    const start = Math.max(0, after - MARK_BYTES);
    const [d] = await sql<{ id: number; status: string; url: string | null; bytes: number; tail: Buffer }[]>`
      SELECT d.id, d.status, d.url, l.bytes, l.tail FROM deployments d JOIN projects p ON p.id = d.project_id, LATERAL (
        SELECT coalesce(max(pos + octet_length(text)), 0) + octet_length(d.log) AS bytes,
          substring(convert_to(coalesce(string_agg(text, '' ORDER BY pos), '') || d.log, 'UTF8') FROM ${start}::int - coalesce(min(pos), 0) + 1) AS tail
        FROM deployment_log_chunks WHERE deployment_id = d.id
          -- ab dem Stück, in dem start liegt
          AND pos >= coalesce((SELECT max(pos) FROM deployment_log_chunks WHERE deployment_id = d.id AND pos <= ${start}::int), 0)) l
      WHERE d.id = ${deploymentId} AND p.user_id = ${userId}`;
    if (!d) return undefined;
    const { tail, ...state } = { ...d, url: hideAppUrl() ? null : d.url, from: after };
    if (d.bytes === after) return { ...state, mark, log: '' };
    const log = tail.subarray(after - start);
    // ohne mark wenigstens nicht mitten in einem Zeichen anfangen
    if (d.bytes > after && (mark ? mark === markOf(tail.subarray(0, after - start)) : (log[0] & 0xc0) !== 0x80)) {
      return { ...state, mark: markOf(tail), log: log.toString() };
    }
  }
  const d = await getDeployment(userId, deploymentId);
  if (!d) return undefined;
  const log = Buffer.from(d.log);
  return { id: d.id, status: d.status, url: d.url, from: 0, bytes: log.length, mark: markOf(log), log: d.log };
}

/** Die Replika, die den Deploy ausführt, schickt kein Lebenszeichen mehr. */
const STALE = () => sql`status = 'building' AND alive_at < now() - interval '2 minutes'`;

type DeployResult = { status: 'done' | 'failed'; sha?: string; url?: string; digest?: string };

/**
 * Beendet einen Deploy, legt sein Log am Stück in deployments.log ab und gibt zurück, was der Status vorher war. rest: was
 * nach den Stücken kommt. Zuerst die Zeile sperren, dann die Stücke nehmen: andersherum warteten zwei, die denselben
 * Deploy beenden, aufeinander.
 */
const endDeploy = (id: number, result: DeployResult, rest: string, onlyStale = false): Promise<string | undefined> =>
  sql.begin(async (tx) => {
    const [d] = await tx<{ status: string }[]>`SELECT status FROM deployments WHERE id = ${id} ${onlyStale ? sql`AND ${STALE()}` : sql``} FOR UPDATE`;
    // d.log ist hier leer, ausser eine Replika mit altem Stand hat den Deploy abgebrochen; ihr Satz gehört hinter die Stücke
    if (d) await tx`WITH c AS (DELETE FROM deployment_log_chunks WHERE deployment_id = ${id} RETURNING pos, text)
      UPDATE deployments SET status = ${result.status}, digest = ${result.digest ?? null}, url = ${result.url ?? null}, finished_at = now(),
        log = coalesce((SELECT string_agg(text, '' ORDER BY pos) FROM c), '') || log || ${rest} WHERE id = ${id}`;
    return d?.status;
  });

/**
 * Deploys, deren Replika kein Lebenszeichen mehr schickt (Node ausgefallen, Pod hart beendet), als abgebrochen
 * markieren; sonst sperrt der Eintrag "building" das Projekt. Der Build-Job im Cluster läuft eventuell noch fertig.
 */
export async function failStaleDeploys(): Promise<void> {
  for (const { id } of await sql<{ id: number }[]>`SELECT id FROM deployments WHERE ${STALE()}`) {
    // eine andere Replika war schneller, oder das Lebenszeichen kam doch noch
    if (!(await endDeploy(id, { status: 'failed' }, '\nAbgebrochen: die Shipli-Replika, die den Deploy ausführte, antwortet nicht mehr. Einfach neu deployen.\n', true))) continue;
    void mailFailedDeploy(id);
    void reportDeploy(id);
  }
}

/**
 * Rollouts, deren Deploy gescheitert ist, ohne dass er selbst zurückstellen konnte: seine Replika ist gestorben, oder die
 * Kubernetes-API antwortete nicht. Läuft mit der Messung (src/metrics.ts).
 */
export async function undoFailedRollouts(): Promise<void> {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  for (const { user, project, deploy } of await openRollouts(kc)) {
    const [d] = await sql<{ id: number; owner: User }[]>`SELECT p.id, json_build_object('id', u.id, 'name', u.name) AS owner FROM deployments d JOIN projects p ON p.id = d.project_id JOIN users u ON u.id = p.user_id
      WHERE d.id = ${deploy} AND p.name = ${project} AND u.name = ${user} AND d.status = 'failed'`;
    if (d) await undoRollout(kc, user, project, deploy).then((n) => (n === undefined ? undefined : patchAppEnv(d.owner, d.id, project))).catch((err) => console.warn(`Zurückstellen von ${user}/${project}: ${(err as Error).message}`));
  }
}

/** SHIPLI_CONCURRENT_BUILDS: so viele Deploys laufen höchstens gleichzeitig, über alle User. Ohne Grenze legte ein User
 * mit vielen Projekten alle Nodes lahm. */
export const concurrentBuilds = () => {
  const n = Number(process.env.SHIPLI_CONCURRENT_BUILDS);
  return n >= 1 ? Math.floor(n) : 2;
};

/** Laufende und wartende Deploys, die vor diesem an der Reihe sind. Über die DB, weil jede Replika eigene Deploys ausführt.
 * digest: fertig gebaut. Der Befehl vor dem Umschalten darf 10 min dauern und soll niemand anderen aufhalten. */
export async function deploysAhead(id: number): Promise<number[]> {
  await failStaleDeploys();
  return (await sql<{ id: number }[]>`SELECT id FROM deployments WHERE status = 'building' AND digest IS NULL AND id < ${id}`).map((d) => d.id);
}

/** Wartet, bis weniger als SHIPLI_CONCURRENT_BUILDS ältere Deploys offen sind. */
async function waitForTurn(id: number, out: Writable): Promise<void> {
  const max = concurrentBuilds();
  for (let told = false; ; told = true) {
    // Warten kann lange dauern, ein Umschalten der Datenbank soll den Deploy nicht abbrechen
    const ahead = await deploysAhead(id).catch(() => undefined);
    if (ahead && ahead.length < max) return;
    if (!told) out.write(`${STEP}Warten, bis ein Build fertig ist (höchstens ${max} gleichzeitig)
`);
    await new Promise((r) => setTimeout(r, 3000));
  }
}

/**
 * Legt den Deploy an und gibt eine Funktion zurück, die ihn ausführt (für after()). digest: dieses Image statt eines neuen Builds.
 * from.branch: Branch von sha, sofern bekannt. from.setting: was projects.branch war, als sha dazu passte; gilt inzwischen
 * ein anderer Branch, startet nichts (vom Standard-Branch auf dessen Namen ist kein Wechsel). from.restart: digest ist das
 * Image dieses Deploys, und er ist noch der letzte geglückte (startRestart).
 */
export async function startDeploy(user: User, projectId: number, sha?: string, digest?: string, from?: { branch: string | null; setting?: string | null; restart?: number }): Promise<{ id: number; run: () => Promise<void> }> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (await isSuspended(user.id)) throw new Error('Das Konto ist gesperrt');
  if (!digest) await checkStorage(user.id);
  await failStaleDeploys();
  let id: number;
  let setting: string | null; // projects.branch, mit dem dieser Deploy baut
  let branch: string | null;
  let replicas: number;
  try {
    [id, setting, branch, replicas] = await sql.begin(async (tx) => {
      // FOR UPDATE: ein Wechsel des Branches (setBranch) oder der Kopien (setReplicas) kommt ganz davor oder ganz danach
      const [p] = await tx<{ branch: string | null; replicas: number; stopped: boolean }[]>`SELECT branch, replicas, stopped FROM projects WHERE id = ${projectId} AND user_id = ${user.id} FOR UPDATE`;
      if (!p) throw new Error('Projekt nicht gefunden');
      // startRestore sperrt dieselbe Zeile; die Abfrage danach sieht dessen Eintrag
      await refuseRestoring(tx, user.id, projectId).catch((err) => { throw Object.assign(err as Error, { building: true }); });
      if (from?.setting !== undefined && from.setting !== p.branch && from.branch !== p.branch) throw Object.assign(new Error('Das Projekt hat inzwischen einen anderen Branch'), { otherBranch: true });
      const name = from ? from.branch : p.branch;
      // from.setting gibt nur ein Push an: wurde seit seiner Ankunft gestoppt, startet er die App nicht
      const keepStopped = from?.setting !== undefined && p.stopped;
      const [d] = await tx<{ id: number }[]>`INSERT INTO deployments (project_id, branch, sha, keep_stopped) VALUES (${projectId}, ${name}, ${sha ?? null}, ${keepStopped}) RETURNING id`;
      if (from?.restart) {
        // endete ein Build, während startRestart das Image prüfte, brächte der Neustart die Version davor zurück
        const [{ id: latest }] = await tx<{ id: number }[]>`SELECT id FROM deployments WHERE project_id = ${projectId} AND status = 'done' ORDER BY -id LIMIT 1`;
        if (latest !== from.restart) throw new Error('Inzwischen läuft eine neuere Version, bitte nochmals versuchen');
      }
      // von Hand gestartet: nimmt den neuesten Commit, ein gemerkter Push ist darin schon enthalten. Zurückgerollt: der
      // gemerkte Push höbe das gleich wieder auf. Neu gestartet: er bleibt und deployt gleich danach (startPending)
      if (!sha || (digest && !from?.restart)) await tx`UPDATE projects SET pending_sha = NULL, pending_branch = NULL WHERE id = ${projectId}`;
      return [d.id, p.branch, name, p.replicas] as const;
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw Object.assign(new Error('Es läuft schon ein Build'), { building: true });
    throw err;
  }
  // von Hand gestartet steht der Commit erst in runDeploy fest
  if (sha) void reportDeploy(id);
  const volume = project.volume_path && project.volume_mib ? { path: project.volume_path, mib: project.volume_mib } : undefined;
  const db = await getDatabase(user.id, projectId);
  const build: Build = project.dockerfile
    ? { type: 'dockerfile', file: project.dockerfile, context: project.docker_context ?? '.', target: project.docker_target ?? undefined }
    : { type: 'railpack' };
  return {
    id,
    run: async () => {
      // nur warnen: die bisherige Policy gilt weiter, daran soll kein Deploy scheitern
      if (db) await refreshDbPolicy(user.name, project.name, db, replicas).catch((err) => console.warn(`Policy der Datenbank ${user.name}/${project.name}: ${(err as Error).message}`));
      const built = await runDeploy(id, user.id, { user: user.name, project: project.name, repo: project.repo, branch: branch ?? undefined, sha, digest, restart: from?.restart ? String(id) : undefined, volume, build, replicas, https: project.url === `https://${hostOf(user.name, project.name)}`, afterApply: () => patchAppEnv(user, projectId, project.name) }, setting);
      const next = await startPending(projectId, built).catch((err) => console.warn(`Gemerkter Push für Projekt ${projectId}: ${(err as Error).message}`));
      if (next) await next.run();
    },
  };
}

/**
 * Startet das Image eines früheren Deploys. Variablen, Ordner und Datenbank bleiben, wie sie jetzt sind. Kam er von einem
 * anderen Branch, geht das auch (die Liste zeigt ihn an); das Projekt behält seinen, der nächste Push deployt wieder von dort.
 */
export async function startRollback(user: User, projectId: number, deploymentId: number): Promise<Started> {
  const [d] = isId(projectId) && isId(deploymentId) ? await sql<{ name: string; sha: string; digest: string | null; branch: string | null }[]>`
    SELECT p.name, d.sha, d.digest, d.branch FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE d.id = ${deploymentId} AND p.id = ${projectId} AND p.user_id = ${user.id} AND d.status = 'done'` : [];
  if (!d) throw new Error('Deploy nicht gefunden');
  if (!d.digest || !(await hasImage(user.name, d.name, d.sha, d.digest))) {
    throw new Error(`Das Image von Deploy #${deploymentId} gibt es nicht mehr. Mach den Commit auf GitHub rückgängig, dann baut Shipli den alten Stand neu.`);
  }
  return startDeploy(user, projectId, d.sha, d.digest, { branch: d.branch });
}

/**
 * Startet die Version, die gerade läuft, ohne Build neu, mit den Variablen, dem Ordner und der Datenbank von jetzt. Was der
 * Build schon gelesen hat (buildTimeKeys), ein anderer Branch und die Build-Art gelten erst ab dem nächsten Deploy.
 */
export async function startRestart(user: User, projectId: number): Promise<Started> {
  const [d] = isId(projectId) ? await sql<{ name: string; id: number | null; sha: string; digest: string | null; branch: string | null }[]>`
    SELECT p.name, d.id, d.sha, d.digest, d.branch FROM projects p
    LEFT JOIN LATERAL (SELECT id, sha, digest, branch FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY -id LIMIT 1) d ON true
    WHERE p.id = ${projectId} AND p.user_id = ${user.id}` : [];
  if (!d) throw new Error('Projekt nicht gefunden');
  if (!d.id) throw new Error('Das Projekt läuft noch nicht, zuerst deployen');
  if (!d.digest || !(await hasImage(user.name, d.name, d.sha, d.digest))) throw new Error('Das Image der laufenden Version gibt es nicht mehr. „Jetzt deployen“ baut es neu.');
  return startDeploy(user, projectId, d.sha, d.digest, { branch: d.branch, restart: d.id });
}

/** Deploys, auf die startRollback jetzt zurückkann; ohne den, der gerade läuft. */
export async function rollbackTargets(user: User, projectId: number): Promise<number[]> {
  const rows = await sql<{ id: number; name: string; sha: string; digest: string }[]>`
    SELECT max(d.id) AS id, p.name, d.sha, d.digest FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE p.id = ${projectId} AND p.user_id = ${user.id} AND d.status = 'done' AND d.digest IS NOT NULL
    GROUP BY p.name, d.sha, d.digest HAVING max(d.id) < (SELECT id FROM deployments WHERE project_id = ${projectId} ORDER BY -id LIMIT 1)
    ORDER BY 1 DESC LIMIT 10`;
  const there = await Promise.all(rows.map((r) => hasImage(user.name, r.name, r.sha, r.digest)
    .catch((err) => (console.warn(`Zurückrollen, Projekt ${projectId}: ${(err as Error).message}`), false))));
  return rows.filter((_, i) => there[i]).map((r) => r.id);
}

/**
 * Die Zeilen aus listDeployments, auf die es zurückgehen kann, falls zot das Image noch hat (das weiss rollbackTargets).
 * Pro Commit nur die neueste: das Tag in zot ist der Commit und zeigt auf das zuletzt gebaute Image.
 */
export const maybeTargets = (list: Pick<Deployment, 'id' | 'status' | 'sha'>[]): number[] =>
  list.filter((d, i) => i > 0 && d.status === 'done' && list.findIndex((o) => o.status === 'done' && o.sha === d.sha) === i).map((d) => d.id);

/** Stoppen: Deployment auf 0 Pods, ein Push startet es nicht wieder. Starten: so viele Pods wie die Betriebsart, ein
 * manueller Deploy startet ein gestopptes Projekt auch (runDeploy setzt stopped zurück). Läuft gerade einer, baut er
 * fertig und richtet sich nach dem letzten Klick (keep_stopped). */
export async function setStopped(user: User, projectId: number, stopped: boolean): Promise<void> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  await refuseRestoring(sql, user.id, projectId);
  // zuerst der Klick, dann der Cluster, danach nochmals fragen: so sieht ihn auch ein Deploy, der gerade ausrollt (runDeploy).
  // Keine Sperre, solange Kubernetes arbeitet: bleibt die API stumm, hielte sie minutenlang eine Verbindung zur Datenbank fest
  const building = await sql.begin(async (tx) => {
    await tx`SELECT 1 FROM projects WHERE id = ${projectId} AND user_id = ${user.id} FOR UPDATE`;
    await tx`UPDATE projects SET stopped = ${stopped} WHERE id = ${projectId} AND user_id = ${user.id}`;
    // der neueste, auch wenn er schon als abgebrochen gilt: vielleicht läuft er noch
    const [d] = await tx<{ status: string }[]>`UPDATE deployments SET keep_stopped = ${stopped}
      WHERE id = (SELECT d.id FROM deployments d JOIN projects p ON p.id = d.project_id WHERE p.id = ${projectId} AND p.user_id = ${user.id} ORDER BY -d.id LIMIT 1) RETURNING status`;
    return d?.status === 'building';
  });
  try {
    let now: boolean | undefined = stopped;
    let done: boolean;
    do {
      // beim ersten Deploy gibt es noch nichts zu stoppen, er richtet sich nach dem Klick
      if (!(await scaleApp(user.name, project.name, now ? 0 : project.replicas)) && !building) throw new Error('Das Projekt läuft noch nicht, zuerst deployen');
      done = now;
      now = (await getProject(user.id, projectId))?.stopped;
    } while (now !== undefined && now !== done);
  } catch (err) {
    // die Anzeige soll weiter stimmen; für einen laufenden Deploy gilt der Klick trotzdem (keep_stopped)
    await sql`UPDATE projects SET stopped = ${project.stopped} WHERE id = ${projectId} AND user_id = ${user.id}`;
    throw err;
  }
}

/** Anzahl Kopien der App (1 bis 3), die Datenbank geht mit (dbInstances). Wirkt sofort, ohne neuen Build. */
export async function setReplicas(user: User, projectId: number, replicas: number): Promise<void> {
  validateReplicas(replicas);
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  const refuseFolder = (mib: number | null) => { if (replicas > 1 && mib) throw new Error('Ein dauerhafter Ordner hängt nur an einem Pod, im Cluster-Modus geht das nicht'); };
  refuseFolder(project.volume_mib);
  const hadDatabase = !!(await getDatabase(user.id, projectId));
  const started = await checkCopies(user, project, hadDatabase, replicas);
  // zuerst im Cluster, dann speichern: sonst liefe die zweite Instanz bei einem Fehler weiter, ohne dass ihr Platz noch zählt
  if (hadDatabase && dbInstances(replicas) === 1) {
    await refuseBuilding(sql, user.id, projectId);
    await scaleDatabase(user, project.name, 1);
  }
  // Kubernetes davor und danach, nie darin: bleibt die API stumm, hielte die Sperre minutenlang das ganze Konto und eine Verbindung fest
  const database = await sql.begin(async (tx) => {
    // FOR UPDATE: users wie in setVolume (Grenze, Ordner), projects gegen einen Deploy, der gerade beginnt
    const [u] = await tx<{ limit: number; used: number }[]>`SELECT u.volume_limit AS limit, (${allocatedMib(user.id)}) AS used FROM users u WHERE u.id = ${user.id} FOR UPDATE`;
    const [p] = await tx<{ replicas: number; volume_mib: number | null; size_mib: number | null }[]>`
      SELECT p.replicas, p.volume_mib, d.size_mib FROM projects p LEFT JOIN project_databases d ON d.project_id = p.id
      WHERE p.id = ${projectId} AND p.user_id = ${user.id} FOR UPDATE OF p`;
    if (!u || !p) throw new Error('Projekt nicht gefunden');
    await refuseBuilding(tx, user.id, projectId);
    refuseFolder(p.volume_mib);
    const more = (p.size_mib ?? 0) * (dbInstances(replicas) - dbInstances(p.replicas));
    if (more < 0 && !hadDatabase) throw new Error('Die Datenbank wird gerade angelegt oder gelöscht, gleich nochmals versuchen');
    if (more > 0 && u.used + more > u.limit) throw new Error(`Ordner und Datenbanken dürfen zusammen ${gb(u.limit)} haben, frei sind noch ${gb(u.limit - u.used)}; im Cluster-Modus zählt die Datenbank doppelt (${gb(p.size_mib! * 2)}). Frag den Admin nach mehr.`);
    await tx`UPDATE projects SET replicas = ${replicas} WHERE id = ${projectId} AND user_id = ${user.id}`;
    return !!p.size_mib;
  });
  if (!started) return;
  try {
    // danach nochmals fragen: wer inzwischen stoppt oder eine andere Zahl speichert, soll nicht überschrieben werden
    let done: typeof project | undefined;
    for (let now; (now = await getProject(user.id, projectId)) && (now.replicas !== done?.replicas || now.stopped !== done.stopped); done = now) {
      // ein Zurückholen, das eben begann, hält die App selbst an und startet sie mit der neuen Zahl
      await refuseRestoring(sql, user.id, projectId);
      await scaleCopies(user, now, database);
    }
  } catch (err) {
    console.warn(`Kopien von ${user.name}/${project.name}: ${(err as Error).message}`);
    throw new Error('Die Zahl der Kopien ist gespeichert, aber im Cluster noch nicht überall umgesetzt. Speichere sie gleich nochmals.');
  }
}

type Started = Awaited<ReturnType<typeof startDeploy>>;

/**
 * Startet den Commit, dessen Push während eines Builds kam (projects.pending_sha). Wer ihn aus der Zeile nimmt, startet
 * ihn, auch bei zwei Replikas also nur einmal. built: der eben gebaute Commit, nochmals bauen brächte nichts.
 * pending_sha gehört immer zum Branch in derselben Zeile: deployPushed merkt sich nur, was dazu passt, setBranch leert es.
 */
export async function startPending(projectId: number, built?: string): Promise<Started | undefined> {
  const [p] = await sql<(User & { sha: string; branch: string | null; setting: string | null; stopped: boolean })[]>`
    UPDATE projects p SET pending_sha = NULL, pending_branch = NULL
    FROM (SELECT id, pending_sha, pending_branch FROM projects WHERE id = ${projectId} AND pending_sha IS NOT NULL FOR UPDATE) alt, users u
    WHERE p.id = alt.id AND u.id = p.user_id AND NOT EXISTS (SELECT 1 FROM deployments WHERE project_id = p.id AND status = 'building')
      AND NOT EXISTS (SELECT 1 FROM restores WHERE project_id = p.id AND status IN ('waiting', 'running'))
    RETURNING u.id, u.email, u.name, alt.pending_sha AS sha, alt.pending_branch AS branch, p.branch AS setting, p.stopped`;
  if (!p || p.stopped || p.sha === built) return undefined;
  const { sha, branch, setting, stopped: _, ...user } = p;
  // gemerkt von einem Shipli vor den Branches (Update während des Builds): das kannte nur den Standard-Branch
  if (setting !== null && setting !== branch) return undefined;
  return deployPushed(user, projectId, sha, { branch, setting });
}

/**
 * Deploy für einen Push; läuft schon ein Build oder ein Zurückholen, merkt sich das Projekt den Commit und baut ihn danach. from.setting: der
 * Branch des Projekts, zu dem der Push passte; wurde er inzwischen gewechselt, geschieht nichts.
 */
async function deployPushed(user: User, projectId: number, sha: string, from: { branch: string | null; setting: string | null }): Promise<Started | undefined> {
  try {
    return await startDeploy(user, projectId, sha, undefined, from);
  } catch (err) {
    if ((err as { otherBranch?: boolean }).otherBranch) return undefined;
    if (!(err as { building?: boolean }).building) throw err;
    await sql`UPDATE projects SET pending_sha = ${sha}, pending_branch = ${from.branch}
      WHERE id = ${projectId} AND (branch IS NOT DISTINCT FROM ${from.setting} OR branch = ${from.branch})`;
    // endete der Build genau dazwischen, hat er den Commit nicht mehr gesehen
    return startPending(projectId);
  }
}

/** Gemerkte Pushes, deren Build mit seiner Replika starb oder die während eines Zurückholens kamen; läuft mit der Messung (src/metrics.ts). */
export async function resumePending(): Promise<void> {
  const rows = await sql<{ id: number }[]>`SELECT id FROM projects p WHERE pending_sha IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM deployments WHERE project_id = p.id AND status = 'building')
    AND NOT EXISTS (SELECT 1 FROM restores WHERE project_id = p.id AND status IN ('waiting', 'running'))`;
  for (const { id } of rows) {
    const next = await startPending(id);
    if (next) void next.run().catch((err) => console.warn(`Gemerkter Push für Projekt ${id}: ${(err as Error).message}`));
  }
}

/** Was Shipli aus dem push-Webhook von GitHub liest. */
export type Push = { ref: string; after: string; deleted?: boolean; repository: { id?: number; full_name: string; default_branch: string } };

/**
 * Heisst das Repo eines Projekts auf GitHub inzwischen anders, trägt das den neuen Namen ein. Erkannt wird es an der Nummer:
 * Den alten Namen kann ein fremdes Repo übernommen haben, und der Name im Webhook kann veraltet sein. Nach einer Nummer
 * gefragt wird einmal pro Projekt (antwortet GitHub nicht, beim nächsten Push wieder), oder gar nicht, wenn vorher ein Push unter
 * dem eingetragenen Namen kam.
 */
async function followRename(userId: number, { id, full_name }: Push['repository']): Promise<void> {
  const url = `https://github.com/${full_name}`;
  if (!id || !repoName(url)) return;
  await sql`UPDATE projects SET repo_id = ${id} WHERE user_id = ${userId} AND lower(repo) = lower(${url}) AND repo_id IS DISTINCT FROM ${id}`;
  const others = await sql<{ id: number; repo: string; known: boolean }[]>`SELECT id, repo, repo_id IS NOT NULL AS known FROM projects
    WHERE user_id = ${userId} AND lower(repo) <> lower(${url}) AND (repo_id IS NULL OR repo_id = ${id})`;
  const app = others.length ? await githubApp(userId) : undefined;
  if (!app?.installation_id) return;
  const token = await installationToken(app);
  await Promise.all(others.map(async (p) => {
    try {
      const now = await findRepo(p.known ? full_name : repoName(p.repo)!, token);
      if (now.id === id) await sql`UPDATE projects SET repo_id = ${id}, repo = ${`https://github.com/${now.full_name}`} WHERE id = ${p.id} AND user_id = ${userId}`;
      else if (!p.known) await sql`UPDATE projects SET repo_id = ${now.id} WHERE id = ${p.id} AND user_id = ${userId}`;
    } catch (err) {
      // 0: GitHub findet es nicht (gelöscht oder nicht freigegeben). Ein Push unter dem eingetragenen Namen trägt die Nummer noch nach
      if ((err as { status?: number }).status === 404) await sql`UPDATE projects SET repo_id = 0 WHERE id = ${p.id} AND user_id = ${userId} AND repo_id IS NULL`;
      console.warn(`Repo von Projekt ${p.id} nicht abgeglichen: ${(err as Error).message}`);
    }
  }));
}

/**
 * Push-Webhook: alle Projekte des Users (dem die App gehört) mit diesem Repo und diesem Branch neu deployen, ausser
 * gestoppte. Pro Projekt verglichen, weil zwei dasselbe Repo mit verschiedenen Branches nutzen können.
 */
export async function startDeploysForPush(userId: number, { ref, after: sha, deleted, repository }: Push, githubMs = 5000) {
  // Tags heissen refs/tags/…
  if (deleted || !ref.startsWith('refs/heads/')) return [];
  const branch = ref.slice('refs/heads/'.length);
  // GitHub wartet 10 s auf die Antwort; was hier länger dauert, läuft weiter und gilt für den nächsten Push
  const unchecked = (why: string) => console.warn(`Push von ${repository.full_name}, Umbenennen nicht geprüft: ${why}`);
  const late = await Promise.race([
    followRename(userId, repository).catch((err) => unchecked((err as Error).message)),
    sleep(githubMs, true, { ref: false }),
  ]);
  if (late) unchecked('GitHub antwortet nicht');
  const rows = await sql<(User & { project_id: number; setting: string | null })[]>`
    SELECT u.id, u.email, u.name, p.id AS project_id, p.branch AS setting FROM projects p JOIN users u ON u.id = p.user_id
    WHERE u.id = ${userId} AND lower(p.repo) = lower(${'https://github.com/' + repository.full_name})
      AND coalesce(p.branch, ${repository.default_branch}) = ${branch} AND NOT p.stopped AND u.suspended_at IS NULL`;
  const started = [];
  for (const { project_id, setting, ...user } of rows) {
    try {
      const d = await deployPushed(user, project_id, sha, { branch, setting });
      if (d) started.push(d);
    } catch (err) {
      console.warn(`Push-Deploy für Projekt ${project_id} übersprungen: ${(err as Error).message}`);
    }
  }
  return started;
}

const gb = (mib: number) => `${(mib / 1024).toLocaleString('de-CH', { maximumFractionDigits: 2 })} GB`;

/** Ordner anlegen, verschieben oder vergrössern; gilt ab dem nächsten Deploy. */
export async function setVolume(userId: number, projectId: number, path: string, mib: number): Promise<void> {
  validateVolumePath(path);
  if (!Number.isSafeInteger(mib) || mib < 100) throw new Error('Grösse: mindestens 0,1 GB');
  await sql.begin(async (tx) => {
    // FOR UPDATE: zwei gleichzeitige Anfragen können die Grenze nicht gemeinsam überschreiten
    const [u] = await tx<{ limit: number; others: number; current: number | null; replicas: number }[]>`
      SELECT u.volume_limit AS limit,
        (SELECT replicas FROM projects WHERE user_id = u.id AND id = ${projectId}) AS replicas,
        -- alles Zugeteilte (Ordner und Datenbanken) ausser dem Ordner dieses Projekts
        (${allocatedMib(userId)}) - (SELECT coalesce(volume_mib, 0) FROM projects WHERE id = ${projectId}) AS others,
        (SELECT volume_mib FROM projects WHERE user_id = u.id AND id = ${projectId}) AS current
      FROM users u WHERE u.id = ${userId} AND EXISTS (SELECT 1 FROM projects WHERE id = ${projectId} AND user_id = u.id) FOR UPDATE`;
    if (!u) throw new Error('Projekt nicht gefunden');
    if (u.replicas > 1) throw new Error('Im Cluster-Modus gibt es keinen dauerhaften Ordner, er hängt immer nur an einem Pod');
    // Longhorn kann ein Volume nur vergrössern
    if (u.current && mib < u.current) throw new Error(`Ein Ordner lässt sich nicht verkleinern (jetzt ${gb(u.current)})`);
    if (u.others + mib > u.limit) throw new Error(`Ordner und Datenbanken dürfen zusammen ${gb(u.limit)} haben, frei sind noch ${gb(u.limit - u.others)}. Frag den Admin nach mehr.`);
    await tx`UPDATE projects SET volume_path = ${path}, volume_mib = ${mib} WHERE id = ${projectId} AND user_id = ${userId}`;
  });
}

/** Ordner entfernen; die Daten löscht der nächste Deploy, bis dahin läuft die App mit ihnen weiter. */
export async function removeVolume(userId: number, projectId: number, confirm: string): Promise<void> {
  const project = await getProject(userId, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (confirm.trim() !== project.name) throw new Error(`Zum Entfernen genau "${project.name}" eintippen`);
  await sql`UPDATE projects SET volume_path = NULL, volume_mib = NULL WHERE id = ${projectId} AND user_id = ${userId}`;
}

/** Railpack oder Dockerfile; gilt ab dem nächsten Deploy. */
export async function setBuild(userId: number, projectId: number, build: Build): Promise<void> {
  validateBuild(build);
  const d = build.type === 'dockerfile' ? build : undefined;
  const [p] = await sql`UPDATE projects SET dockerfile = ${d?.file ?? null}, docker_context = ${d?.context ?? null}, docker_target = ${d?.target ?? null}
    WHERE id = ${projectId} AND user_id = ${userId} RETURNING id`;
  if (!p) throw new Error('Projekt nicht gefunden');
}

/** Healthcheck-Pfad und Befehl vor dem Umschalten, leer = ohne; gilt ab dem nächsten Deploy. */
export async function setChecks(userId: number, projectId: number, healthPath: string | null, command: string | null): Promise<void> {
  const [health, cmd] = [healthPath?.trim() || null, command?.trim() || null];
  if (health) validateHealthPath(health);
  if (cmd) validateCommand(cmd);
  const [p] = isId(projectId) ? await sql`UPDATE projects SET health_path = ${health}, pre_deploy_command = ${cmd} WHERE id = ${projectId} AND user_id = ${userId} RETURNING id` : [];
  if (!p) throw new Error('Projekt nicht gefunden');
}

/**
 * Branch wechseln, leer = Standard-Branch; gilt ab dem nächsten Deploy. Ein Push, der auf das Ende eines Builds wartet, war
 * auf dem alten und fällt weg, ausser der neue heisst gleich (vom Standard-Branch auf main). Was gerade vom alten baut, geht nicht mehr live (runDeploy).
 */
export async function setBranch(userId: number, projectId: number, branchName: string | null): Promise<void> {
  const branch = toBranch(branchName);
  // derselbe nochmals gespeichert: nichts ändern, sonst ginge ein gemerkter Push verloren
  if (isId(projectId)) await sql`UPDATE projects SET branch = ${branch}, pending_sha = CASE WHEN pending_branch = ${branch} THEN pending_sha END
    WHERE id = ${projectId} AND user_id = ${userId} AND branch IS DISTINCT FROM ${branch}`;
  if (!(await getProject(userId, projectId))) throw new Error('Projekt nicht gefunden');
}

export async function listEnvKeys(userId: number, projectId: number): Promise<string[]> {
  const rows = await sql<{ key: string }[]>`
    SELECT e.key FROM project_env e JOIN projects p ON p.id = e.project_id
    WHERE e.project_id = ${projectId} AND p.user_id = ${userId} ORDER BY e.key`;
  return rows.map((r) => r.key);
}

const MAX_ENV_BYTES = 2 ** 20;

export const setEnv = (userId: number, projectId: number, key: string, value: string): Promise<void> => setEnvs(userId, projectId, { [key]: value });

/** Mehrere auf einmal, alle oder keine; andere Variablen des Projekts bleiben. */
export async function setEnvs(userId: number, projectId: number, env: Record<string, string>): Promise<void> {
  const entries = Object.entries(env);
  if (!entries.length) throw new Error('Keine Variablen gefunden');
  for (const [key, value] of entries) {
    validateEnvKey(key);
    if (value.length > 32_768) throw new Error(entries.length > 1 ? `Wert von ${key} ist zu lang (höchstens 32 KB)` : 'Wert ist zu lang (höchstens 32 KB)');
  }
  if (!isId(projectId)) throw new Error('Projekt nicht gefunden');
  await sql.begin(async (tx) => {
    // FOR UPDATE: gleichzeitige Anfragen können die Grenze nicht gemeinsam überschreiten
    const [p] = await tx`SELECT id FROM projects WHERE id = ${projectId} AND user_id = ${userId} FOR UPDATE`;
    if (!p) throw new Error('Projekt nicht gefunden');
    const others = await tx<{ key: string; value: string }[]>`SELECT key, value FROM project_env WHERE project_id = ${projectId} AND key <> ALL(${entries.map(([key]) => key)})`;
    const size = (list: [string, string][]) => list.reduce((n, [key, value]) => n + Buffer.byteLength(key + value), 0);
    // mehr fasst das Secret in Kubernetes ohnehin nicht, der Deploy bräche erst dort ab
    if (size(others.map((e) => [e.key, unseal(e.value, envAt(projectId, e.key))])) + size(entries) > MAX_ENV_BYTES) throw new Error('Die Variablen eines Projekts dürfen zusammen höchstens 1 MB haben');
    for (const [key, value] of entries) {
      await tx`INSERT INTO project_env (project_id, key, value) VALUES (${projectId}, ${key}, ${seal(value, envAt(projectId, key))})
        ON CONFLICT (project_id, key) DO UPDATE SET value = EXCLUDED.value`;
    }
  });
}

export async function unsetEnv(userId: number, projectId: number, key: string): Promise<void> {
  await sql`DELETE FROM project_env e USING projects p WHERE p.id = e.project_id AND p.user_id = ${userId} AND e.project_id = ${projectId} AND e.key = ${key}`;
}

/**
 * Log eines laufenden Deploys, jede Sekunde ein Stück. An deployments.log angehängt, schriebe Postgres jedes Mal das ganze
 * Log neu. Scheitert ein Stück (Datenbank kurz weg), kommt es mit derselben Stelle nochmals, so fehlt nichts und nichts
 * steht doppelt da. Solange sammelt sich höchstens an, was clipLog (src/deploy.ts) durchlässt, gut 1 MiB pro Container.
 */
function deployLog(id: number) {
  const decoder = new StringDecoder(); // ein Zeichen kann auf zwei Pakete verteilt ankommen
  let pending = '';
  let part = ''; // unterwegs oder gescheitert, beginnt bei Byte pos
  let pos = 0;
  let building = true;
  let saving: Promise<void> | undefined;
  const save = async () => {
    if (!part) [part, pending] = [pending, ''];
    if (!part) return;
    // FOR KEY SHARE: endDeploy kommt ganz davor oder ganz danach, sonst bliebe ein Stück liegen
    const [d] = await sql`WITH d AS (SELECT id FROM deployments WHERE id = ${id} AND status = 'building' FOR KEY SHARE),
      neu AS (INSERT INTO deployment_log_chunks (deployment_id, pos, text) SELECT id, ${pos}, ${part} FROM d ON CONFLICT DO NOTHING)
      SELECT id FROM d`;
    // gilt schon als abgebrochen, sein Log liegt am Stück da: den Rest hängt end an
    if (!d) return void (building = false);
    pos += Buffer.byteLength(part);
    part = '';
  };
  // nacheinander, sonst kann der Log durcheinander geraten
  const flush = () => saving ??= save().finally(() => { saving = undefined; });
  const timer = setInterval(() => { if (building) flush().catch(() => {}); }, 1000);
  return {
    // Nullzeichen nimmt Postgres nicht an, der Deploy bliebe ohne Ende stehen
    out: new Writable({ write(chunk, _enc, cb) { pending += decoder.write(chunk).replaceAll('\0', ''); cb(); } }),
    /** Wie endDeploy. Ist die Datenbank gerade weg, versucht es das weiter: sonst gälte der Deploy als abgebrochen, obwohl die App läuft. */
    async end(result: DeployResult): Promise<string | undefined> {
      clearInterval(timer);
      for (let tries = 1; ; tries++) {
        try {
          while (building && (part || pending)) await flush();
          return await endDeploy(id, result, part + pending);
        } catch (err) {
          if (tries === 600) throw err;
          if (tries === 1) console.warn(`Ende von Deploy #${id} nicht gespeichert, neuer Versuch: ${(err as Error).message}`);
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    },
  };
}

/** Ob der letzte Klick während dieses Deploys „Stoppen“ war; ab dem Ausrollen gilt er auch für das Projekt, selbst wenn der Deploy noch scheitert. */
const lastClick = (id: number): Promise<boolean> => sql.begin(async (tx) => {
  // zuerst sperren, wie setStopped: in einer Abfrage gälte nach dem Warten für deployments noch der Stand von davor
  await tx`SELECT 1 FROM projects WHERE id = (SELECT project_id FROM deployments WHERE id = ${id}) FOR UPDATE`;
  const [p] = await tx<{ stopped: boolean }[]>`UPDATE projects p SET stopped = d.keep_stopped FROM deployments d WHERE d.id = ${id} AND p.id = d.project_id RETURNING p.stopped`;
  if (!p) throw new Error('Der Deploy wurde inzwischen abgebrochen');
  return p.stopped;
});

/** Gibt den gebauten Commit zurück, bei einem Fehler nichts. setting: projects.branch beim Start, null = Standard-Branch. */
async function runDeploy(id: number, userId: number, input: Omit<DeployInput, 'limits'>, setting: string | null): Promise<string | undefined> {
  const { out, end } = deployLog(id);
  const beat = setInterval(() => void sql`UPDATE deployments SET alive_at = now() WHERE id = ${id}`.catch(() => {}), 20_000);
  const notSuspended = async () => { if (await isSuspended(userId)) throw new Error('Das Konto ist gesperrt'); };
  // war die Datenbank länger weg, gilt der Deploy als abgebrochen, und das Projekt kann schon gelöscht sein
  const stillWanted = async () => {
    const [p] = await sql<{ branch: string | null; env_name: string | null }[]>`SELECT p.branch, b.env_name FROM deployments d JOIN projects p ON p.id = d.project_id
      LEFT JOIN project_databases b ON b.project_id = p.id WHERE d.id = ${id} AND d.status = 'building'`;
    if (!p) throw new Error('Der Deploy wurde inzwischen abgebrochen');
    // Zurückrollen hängt nicht am Branch
    if (!input.digest && p.branch !== setting && p.branch !== input.branch) throw new Error('Das Projekt wurde inzwischen auf einen anderen Branch umgestellt, darum geht dieser Stand nicht live. Einfach neu deployen.');
    return { database: { env: p.env_name } };
  };
  let result: DeployResult;
  let room: Awaited<ReturnType<typeof registryRoom>> | undefined;
  let uploaded = 0;
  try {
    // vor den Variablen und dem Git-Token (1 h gültig), damit beide beim Start aktuell sind
    if (!input.digest) await waitForTurn(id, out);
    // das Warten kann lange dauern, für einen alten Branch gar nicht erst bauen
    await stillWanted();
    await notSuspended();
    const env = await sql<{ project_id: number; key: string; value: string }[]>`SELECT e.project_id, e.key, e.value FROM project_env e JOIN projects p ON p.id = e.project_id
      WHERE p.user_id = ${userId} AND p.name = ${input.project}`;
    const [checks] = await sql<{ health_path: string | null; pre_deploy_command: string | null; sha: string | null; digest: string | null }[]>`
      SELECT p.health_path, p.pre_deploy_command, d.sha, d.digest FROM projects p
      LEFT JOIN LATERAL (SELECT sha, digest FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY -id LIMIT 1) d ON true
      WHERE p.user_id = ${userId} AND p.name = ${input.project}`;
    // Zurückrollen baut nichts: es braucht weder GitHub noch Platz in zot
    const app = input.digest ? undefined : await githubApp(userId);
    const gitToken = app?.installation_id ? await cloneToken(app) : undefined;
    if (!input.sha && input.branch === undefined) {
      // Standard-Branch von Hand: den Namen nur für Liste und Log; ohne ihn gilt HEAD
      const name = await defaultBranch(input.repo, gitToken);
      if (name) {
        input = { ...input, branch: name };
        await sql`UPDATE deployments SET branch = ${name} WHERE id = ${id}`;
      }
    }
    if (!input.sha) {
      input = { ...input, sha: await headSha(input.repo, input.branch, gitToken) };
      await sql`UPDATE deployments SET sha = ${input.sha!} WHERE id = ${id}`;
      void reportDeploy(id);
    }
    if (!input.digest) room = await registryRoom(userId, input.user);
    result = {
      status: 'done',
      ...(await deploy({
        ...input,
        env: Object.fromEntries(env.map((e) => [e.key, unseal(e.value, envAt(e.project_id, e.key))])),
        gitToken,
        limits: await getLimits(userId),
        uploadLimit: room?.left,
        onUpload: (bytes) => { uploaded = bytes; },
        beforeRollout: stillWanted,
        beforeCommand: async (digest) => { await notSuspended(); await sql`UPDATE deployments SET digest = ${digest} WHERE id = ${id}`; },
        health: checks?.health_path ?? undefined,
        command: checks?.pre_deploy_command ?? undefined,
        previous: checks?.sha ? { deploy: id, sha: checks.sha, digest: checks.digest } : undefined,
        rollout: async (apply) => {
          const [d] = await sql<{ keep_stopped: boolean }[]>`SELECT keep_stopped FROM deployments WHERE id = ${id}`;
          let stopped = !!d?.keep_stopped;
          await apply(stopped ? 0 : undefined);
          // ein Klick während des Anwendens ist sonst überschrieben (setStopped)
          for (let now: boolean; (now = await lastClick(id)) !== stopped; stopped = now) await scaleApp(input.user, input.project, now ? 0 : input.replicas ?? 1);
        },
      }, out)),
    };
  } catch (err) {
    out.write(`\n${FAIL}${(err as Error).message}\n`);
    result = { status: 'failed' };
  }
  if (room) await countLostUploads(userId, input.user, room.stored, uploaded).catch((err) => console.error(`Upload von ${input.user} nicht gezählt: ${(err as Error).message}`));
  clearInterval(beat);
  const before = await end(result);
  // galt er schon als abgebrochen, hat failStaleDeploys gemailt
  if (result.status === 'failed' && before === 'building') void mailFailedDeploy(id);
  void reportDeploy(id);
  // ältere als die Liste zeigt (listDeployments): sonst wächst die Datenbank mit jedem Deploy weiter
  const old = () => sql`project_id = (SELECT project_id FROM deployments WHERE id = ${id})
    AND id < (SELECT min(id) FROM (SELECT id FROM deployments WHERE project_id = (SELECT project_id FROM deployments WHERE id = ${id}) ORDER BY -id LIMIT 20) neu)`;
  await sql`UPDATE deployments SET log = '' WHERE log <> '' AND ${old()}`;
  // Stücke bleiben nur liegen, wenn eine Replika mit altem Stand den Deploy abgebrochen hat
  await sql`DELETE FROM deployment_log_chunks WHERE deployment_id IN (SELECT id FROM deployments WHERE ${old()})`;
  // während des Builds gesperrt: die App ist trotzdem ausgerollt, auch wenn der Deploy scheiterte
  if (await isSuspended(userId)) await scaleApp(input.user, input.project, 0).catch((err) => console.error(`App von gesperrtem Konto ${input.user}/${input.project} läuft noch: ${(err as Error).message}`));
  if (result.status === 'done') await sql`UPDATE projects SET crash_mailed_at = NULL WHERE id = (SELECT project_id FROM deployments WHERE id = ${id})`;
  if (result.sha) {
    // nur für „Nutzung“; fehlt die Grösse, zählt das Image bis zum nächsten Deploy nicht zum Speicher
    await imageBytes(input.user, input.project, result.sha)
      .then((bytes) => sql`UPDATE deployments SET image_bytes = ${bytes} WHERE id = ${id}`)
      .catch((err) => console.warn(`Imagegrösse für ${input.user}/${input.project}: ${(err as Error).message}`));
  }
  return result.sha;
}
