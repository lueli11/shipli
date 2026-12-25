import { Writable } from 'node:stream';
import type { TransactionSql } from 'postgres';
import { sql } from './db.ts';
import { deploy, FAIL, STEP, imageBytes, removeApp, removeNamespace, scaleApp, hideAppUrl, toName, validate, validateBuild, validateEnvKey, validateVolumePath, type Build, type DeployInput } from './deploy.ts';
import { githubApp, installationToken } from './github.ts';
import { envAt, seal, unseal } from './crypt.ts';
import { deleteDomainObjects, listDomains } from './domains.ts';
import { checkPassword, type User } from './auth.ts';
import { checkStorage, countLostUploads, getLimits, registryRoom } from './limits.ts';
import { allocatedMib, getDatabase, refreshDbPolicy } from './databases.ts';

// Jede Abfrage filtert nach user_id: das ist die Grenze zwischen den Usern (bei Kubero fehlte genau das)

export type Project = { id: number; name: string; repo: string; status: string | null; url: string | null; stopped: boolean };
export type Deployment = { id: number; status: 'building' | 'done' | 'failed'; sha: string | null; url: string | null; log: string; created_at: Date };

/** live: Adresse zum Öffnen, die Hauptdomain wenn sie ein Zertifikat hat, sonst die Shipli-Adresse; nur wenn je ein Deploy klappte. */
export async function listProjects(userId: number): Promise<(Project & { live: string | null; deployment_id: number | null })[]> {
  return sql<(Project & { live: string | null; deployment_id: number | null })[]>`
    SELECT p.id, p.name, p.repo, p.stopped, d.status, d.url, d.id AS deployment_id,
      CASE WHEN ok.url IS NOT NULL THEN coalesce('https://' || dom.name, CASE WHEN ${!hideAppUrl()} THEN ok.url END) END AS live
    FROM projects p
    LEFT JOIN LATERAL (SELECT id, status, url FROM deployments WHERE project_id = p.id ORDER BY id DESC LIMIT 1) d ON true
    LEFT JOIN LATERAL (SELECT url FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY id DESC LIMIT 1) ok ON true
    LEFT JOIN domains dom ON dom.project_id = p.id AND dom.is_primary AND dom.status = 'cert'
    WHERE p.user_id = ${userId} ORDER BY p.name`;
}

// IDs kommen aus der URL; "abc" oder ein fehlender Wert ergibt NaN, und Postgres würde dann abbrechen
const isId = (n: number) => Number.isSafeInteger(n) && n > 0;

type ProjectDetails = Project & { google_verification: string | null; volume_path: string | null; volume_mib: number | null;
  dockerfile: string | null; docker_context: string | null; docker_target: string | null; replicas: number; stopped: boolean };

export async function getProject(userId: number, projectId: number): Promise<ProjectDetails | undefined> {
  if (!isId(projectId)) return undefined;
  const [p] = await sql<ProjectDetails[]>`
    SELECT p.id, p.name, p.repo, p.google_verification, p.volume_path, p.volume_mib, p.dockerfile, p.docker_context, p.docker_target, p.replicas, p.stopped, d.status, d.url FROM projects p
    LEFT JOIN LATERAL (SELECT status, url FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY id DESC LIMIT 1) d ON true
    WHERE p.id = ${projectId} AND p.user_id = ${userId}`;
  return p;
}

export async function createProject(user: User, name: string, repo: string, replicas = 1): Promise<number> {
  repo = repo.trim().replace(/\.git$|\/$/, '');
  name = toName(name);
  validate({ user: user.name, project: name, repo, replicas });
  try {
    return await sql.begin(async (tx) => {
      // FOR UPDATE: zwei gleichzeitige Anfragen können die Grenze nicht gemeinsam überschreiten
      const [u] = await tx<{ max: number; n: number }[]>`
        SELECT max_projects AS max, (SELECT count(*)::int FROM projects WHERE user_id = ${user.id}) AS n FROM users WHERE id = ${user.id} FOR UPDATE`;
      if (u && u.n >= u.max) throw new Error(`Du hast schon ${u.n} von ${u.max} Projekten. Lösche eines oder frag den Admin nach mehr.`);
      const [p] = await tx<{ id: number }[]>`INSERT INTO projects (user_id, name, repo, replicas) VALUES (${user.id}, ${name}, ${repo}, ${replicas}) RETURNING id`;
      return p.id;
    });
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new Error(`Projekt "${name}" gibt es schon`);
    throw err;
  }
}

/** Ein laufender Build würde die App nach dem Löschen wieder anlegen. */
async function refuseBuilding(db: typeof sql | TransactionSql, userId: number, projectId: number | null = null): Promise<void> {
  const [building] = await db`SELECT 1 FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE p.user_id = ${userId} AND p.id = coalesce(${projectId}::int, p.id) AND d.status = 'building' AND d.alive_at > now() - interval '2 minutes'`;
  if (building) throw new Error('Es läuft noch ein Build, bitte warten bis er fertig ist');
}

export async function deleteProject(user: User, projectId: number, confirm: string): Promise<void> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (confirm.trim() !== project.name) throw new Error(`Zum Löschen genau "${project.name}" eintippen`);
  await refuseBuilding(sql, user.id, projectId);
  // zuerst im Cluster: schlägt das fehl, bleibt das Projekt in der Liste und Löschen lässt sich wiederholen
  for (const d of await listDomains(user.id, projectId)) await deleteDomainObjects(user.name, project.name, d);
  await removeApp(user.name, project.name);
  await sql.begin(async (tx) => {
    // nochmals prüfen, inzwischen kann ein Deploy begonnen haben; FOR UPDATE: ab hier beginnt keiner mehr
    await tx`SELECT id FROM projects WHERE id = ${projectId} AND user_id = ${user.id} FOR UPDATE`;
    await refuseBuilding(tx, user.id, projectId);
    await tx`DELETE FROM projects WHERE id = ${projectId} AND user_id = ${user.id}`;
  });
}

export async function deleteAccount(user: User, password: string, confirm: string): Promise<void> {
  if (confirm.trim() !== user.name) throw new Error(`Zum Löschen genau "${user.name}" eintippen`);
  await checkPassword(user, password);
  // sonst gäbe es keinen Admin mehr, und ohne User legte der nächste Start ihn mit dem Anfangspasswort neu an
  const [other] = await sql`SELECT 1 FROM users WHERE is_admin AND suspended_at IS NULL AND id <> ${user.id} UNION ALL SELECT 1 FROM users WHERE id = ${user.id} AND NOT is_admin`;
  if (!other) throw new Error('Du bist der letzte Admin. Lade zuerst einen anderen Admin ein.');
  await removeAccount(user);
}

/** Ein Admin löscht das Konto eines anderen, mit seinem eigenen Passwort. */
export async function deleteUser(admin: User, userId: number, password: string, confirm: string): Promise<void> {
  const user = await sql.begin((tx) => otherUser(tx, admin, userId));
  if (confirm.trim() !== user.name) throw new Error(`Zum Löschen genau "${user.name}" eintippen`);
  await checkPassword(admin, password);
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
  const projects = await sql<{ name: string; replicas: number }[]>`SELECT name, replicas FROM projects WHERE user_id = ${user.id} AND NOT stopped`;
  const results = await Promise.allSettled(projects.map((p) => scaleApp(user.name, p.name, suspended ? 0 : p.replicas)));
  const failed = projects.filter((_, i) => results[i].status === 'rejected').map((p) => p.name);
  if (failed.length) throw new Error(suspended
    ? `Das Konto ist gesperrt, aber diese Apps liessen sich nicht stoppen: ${failed.join(', ')}. Entsperre und sperre es nochmals.`
    : `Das Konto ist entsperrt, aber diese Apps liessen sich nicht starten: ${failed.join(', ')}. Sperre und entsperre es nochmals.`);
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
    SELECT d.id, d.status, d.sha, d.url, d.created_at FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE d.project_id = ${projectId} AND p.user_id = ${userId} ORDER BY d.id DESC LIMIT 20`;
}

export async function getDeployment(userId: number, deploymentId: number): Promise<Deployment | undefined> {
  if (!isId(deploymentId)) return undefined;
  const [d] = await sql<Deployment[]>`
    SELECT d.id, d.status, d.sha, d.url, d.log, d.created_at FROM deployments d JOIN projects p ON p.id = d.project_id
    WHERE d.id = ${deploymentId} AND p.user_id = ${userId}`;
  return d && { ...d, url: hideAppUrl() ? null : d.url };
}

/**
 * Deploys, deren Replika kein Lebenszeichen mehr schickt (Node ausgefallen, Pod hart beendet), als abgebrochen
 * markieren; sonst sperrt der Eintrag "building" das Projekt. Der Build-Job im Cluster läuft eventuell noch fertig.
 */
export const failStaleDeploys = () => sql`UPDATE deployments SET status = 'failed', finished_at = now(),
  log = log || ${'\nAbgebrochen: die Shipli-Replika, die den Deploy ausführte, antwortet nicht mehr. Einfach neu deployen.\n'}
  WHERE status = 'building' AND alive_at < now() - interval '2 minutes'`;

/** SHIPLI_CONCURRENT_BUILDS: so viele Deploys laufen höchstens gleichzeitig, über alle User. Ohne Grenze legte ein User
 * mit vielen Projekten alle Nodes lahm. */
export const concurrentBuilds = () => {
  const n = Number(process.env.SHIPLI_CONCURRENT_BUILDS);
  return n >= 1 ? Math.floor(n) : 2;
};

/** Laufende und wartende Deploys, die vor diesem an der Reihe sind. Über die DB, weil jede Replika eigene Deploys ausführt. */
export async function deploysAhead(id: number): Promise<number[]> {
  await failStaleDeploys();
  return (await sql<{ id: number }[]>`SELECT id FROM deployments WHERE status = 'building' AND id < ${id}`).map((d) => d.id);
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

/** Legt den Deploy an und gibt eine Funktion zurück, die ihn ausführt (für after()). */
export async function startDeploy(user: User, projectId: number, sha?: string): Promise<{ id: number; run: () => Promise<void> }> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  if (await isSuspended(user.id)) throw new Error('Das Konto ist gesperrt');
  await checkStorage(user.id);
  await failStaleDeploys();
  let id: number;
  try {
    [{ id }] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id) VALUES (${projectId}) RETURNING id`;
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw Object.assign(new Error('Es läuft schon ein Build'), { building: true });
    throw err;
  }
  // von Hand gestartet: nimmt den neuesten Commit, ein gemerkter Push ist darin schon enthalten
  if (!sha) await sql`UPDATE projects SET pending_sha = NULL WHERE id = ${projectId}`;
  const volume = project.volume_path && project.volume_mib ? { path: project.volume_path, mib: project.volume_mib } : undefined;
  const db = await getDatabase(user.id, projectId);
  const build: Build = project.dockerfile
    ? { type: 'dockerfile', file: project.dockerfile, context: project.docker_context ?? '.', target: project.docker_target ?? undefined }
    : { type: 'railpack' };
  const database = db ? { env: db.env_name } : undefined;
  return {
    id,
    run: async () => {
      // nur warnen: die bisherige Policy gilt weiter, daran soll kein Deploy scheitern
      if (db) await refreshDbPolicy(user.name, project.name, db, project.replicas).catch((err) => console.warn(`Policy der Datenbank ${user.name}/${project.name}: ${(err as Error).message}`));
      const built = await runDeploy(id, user.id, { user: user.name, project: project.name, repo: project.repo, sha, volume, build, replicas: project.replicas, database });
      const next = await startPending(projectId, built).catch((err) => console.warn(`Gemerkter Push für Projekt ${projectId}: ${(err as Error).message}`));
      if (next) await next.run();
    },
  };
}

/** Stoppen: Deployment auf 0 Pods, ein Push startet es nicht wieder. Starten: so viele Pods wie die Betriebsart, ein
 * manueller Deploy startet ein gestopptes Projekt auch (runDeploy setzt stopped zurück). */
export async function setStopped(user: User, projectId: number, stopped: boolean): Promise<void> {
  const project = await getProject(user.id, projectId);
  if (!project) throw new Error('Projekt nicht gefunden');
  // zuerst im Cluster: schlägt das fehl, stimmt die Anzeige weiter
  if (!(await scaleApp(user.name, project.name, stopped ? 0 : project.replicas))) throw new Error('Das Projekt läuft noch nicht, zuerst deployen');
  await sql`UPDATE projects SET stopped = ${stopped} WHERE id = ${projectId} AND user_id = ${user.id}`;
}

type Started = Awaited<ReturnType<typeof startDeploy>>;

/**
 * Startet den Commit, dessen Push während eines Builds kam (projects.pending_sha). Wer ihn aus der Zeile nimmt, startet
 * ihn, auch bei zwei Replikas also nur einmal. built: der eben gebaute Commit, nochmals bauen brächte nichts.
 */
export async function startPending(projectId: number, built?: string): Promise<Started | undefined> {
  const [p] = await sql<(User & { sha: string; stopped: boolean })[]>`
    UPDATE projects p SET pending_sha = NULL
    FROM (SELECT id, pending_sha FROM projects WHERE id = ${projectId} AND pending_sha IS NOT NULL FOR UPDATE) alt, users u
    WHERE p.id = alt.id AND u.id = p.user_id AND NOT EXISTS (SELECT 1 FROM deployments WHERE project_id = p.id AND status = 'building')
    RETURNING u.id, u.email, u.name, alt.pending_sha AS sha, p.stopped`;
  if (!p || p.stopped || p.sha === built) return undefined;
  const { sha, stopped: _, ...user } = p;
  return deployPushed(user, projectId, sha);
}

/** Deploy für einen Push; läuft schon ein Build, merkt sich das Projekt den Commit und baut ihn danach. */
async function deployPushed(user: User, projectId: number, sha: string): Promise<Started | undefined> {
  try {
    return await startDeploy(user, projectId, sha);
  } catch (err) {
    if (!(err as { building?: boolean }).building) throw err;
    await sql`UPDATE projects SET pending_sha = ${sha} WHERE id = ${projectId}`;
    // endete der Build genau dazwischen, hat er den Commit nicht mehr gesehen
    return startPending(projectId);
  }
}

/** Gemerkte Pushes, deren Build mit seiner Replika starb; läuft mit der Messung (src/metrics.ts). */
export async function resumePending(): Promise<void> {
  const rows = await sql<{ id: number }[]>`SELECT id FROM projects p WHERE pending_sha IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM deployments WHERE project_id = p.id AND status = 'building')`;
  for (const { id } of rows) {
    const next = await startPending(id);
    if (next) void next.run().catch((err) => console.warn(`Gemerkter Push für Projekt ${id}: ${(err as Error).message}`));
  }
}

/** Push-Webhook: alle Projekte des Users (dem die App gehört) mit diesem Repo neu deployen, ausser gestoppte. */
export async function startDeploysForPush(userId: number, repoFullName: string, sha: string) {
  const rows = await sql<(User & { project_id: number })[]>`
    SELECT u.id, u.email, u.name, p.id AS project_id FROM projects p JOIN users u ON u.id = p.user_id
    WHERE u.id = ${userId} AND lower(p.repo) = lower(${'https://github.com/' + repoFullName}) AND NOT p.stopped AND u.suspended_at IS NULL`;
  const started = [];
  for (const { project_id, ...user } of rows) {
    try {
      const d = await deployPushed(user, project_id, sha);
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

export async function listEnvKeys(userId: number, projectId: number): Promise<string[]> {
  const rows = await sql<{ key: string }[]>`
    SELECT e.key FROM project_env e JOIN projects p ON p.id = e.project_id
    WHERE e.project_id = ${projectId} AND p.user_id = ${userId} ORDER BY e.key`;
  return rows.map((r) => r.key);
}

const MAX_ENV_BYTES = 2 ** 20;

export async function setEnv(userId: number, projectId: number, key: string, value: string): Promise<void> {
  validateEnvKey(key);
  if (value.length > 32_768) throw new Error('Wert ist zu lang (höchstens 32 KB)');
  if (!isId(projectId)) throw new Error('Projekt nicht gefunden');
  await sql.begin(async (tx) => {
    // FOR UPDATE: gleichzeitige Anfragen können die Grenze nicht gemeinsam überschreiten
    const [p] = await tx`SELECT id FROM projects WHERE id = ${projectId} AND user_id = ${userId} FOR UPDATE`;
    if (!p) throw new Error('Projekt nicht gefunden');
    const others = await tx<{ key: string; value: string }[]>`SELECT key, value FROM project_env WHERE project_id = ${projectId} AND key <> ${key}`;
    const bytes = others.reduce((n, e) => n + Buffer.byteLength(e.key + unseal(e.value, envAt(projectId, e.key))), 0);
    // mehr fasst das Secret in Kubernetes ohnehin nicht, der Deploy bräche erst dort ab
    if (bytes + Buffer.byteLength(key + value) > MAX_ENV_BYTES) throw new Error('Die Variablen eines Projekts dürfen zusammen höchstens 1 MB haben');
    await tx`INSERT INTO project_env (project_id, key, value) VALUES (${projectId}, ${key}, ${seal(value, envAt(projectId, key))})
      ON CONFLICT (project_id, key) DO UPDATE SET value = EXCLUDED.value`;
  });
}

export async function unsetEnv(userId: number, projectId: number, key: string): Promise<void> {
  await sql`DELETE FROM project_env e USING projects p WHERE p.id = e.project_id AND p.user_id = ${userId} AND e.project_id = ${projectId} AND e.key = ${key}`;
}

/** Gibt den gebauten Commit zurück, bei einem Fehler nichts. */
async function runDeploy(id: number, userId: number, input: Omit<DeployInput, 'limits'>): Promise<string | undefined> {
  let pending = '';
  let chain = Promise.resolve();
  const flush = () => {
    // Nullzeichen nimmt Postgres nicht an, der Deploy bliebe ohne Ende stehen
    const text = pending.replaceAll('\0', '');
    pending = '';
    // nacheinander anhängen, sonst kann der Log durcheinander geraten
    if (text) chain = chain.then(async () => { await sql`UPDATE deployments SET log = log || ${text} WHERE id = ${id}`; });
  };
  const out = new Writable({ write(chunk, _enc, cb) { pending += chunk.toString(); cb(); } });
  const timer = setInterval(flush, 1000);
  const beat = setInterval(() => void sql`UPDATE deployments SET alive_at = now() WHERE id = ${id}`.catch(() => {}), 20_000);
  let result: { status: 'done' | 'failed'; sha?: string; url?: string };
  let room: Awaited<ReturnType<typeof registryRoom>> | undefined;
  let uploaded = 0;
  try {
    // vor den Variablen und dem Git-Token (1 h gültig), damit beide beim Start aktuell sind
    await waitForTurn(id, out);
    if (await isSuspended(userId)) throw new Error('Das Konto ist gesperrt');
    const env = await sql<{ project_id: number; key: string; value: string }[]>`SELECT e.project_id, e.key, e.value FROM project_env e JOIN projects p ON p.id = e.project_id
      WHERE p.user_id = ${userId} AND p.name = ${input.project}`;
    const app = await githubApp(userId);
    room = await registryRoom(userId, input.user);
    result = {
      status: 'done',
      ...(await deploy({
        ...input,
        env: Object.fromEntries(env.map((e) => [e.key, unseal(e.value, envAt(e.project_id, e.key))])),
        gitToken: app?.installation_id ? await installationToken(app) : undefined,
        limits: await getLimits(userId),
        uploadLimit: room.left,
        onUpload: (bytes) => { uploaded = bytes; },
        // war die Datenbank länger weg, gilt der Deploy als abgebrochen, und das Projekt kann schon gelöscht sein
        beforeRollout: async () => {
          const [d] = await sql`SELECT 1 FROM deployments WHERE id = ${id} AND status = 'building'`;
          if (!d) throw new Error('Der Deploy wurde inzwischen abgebrochen');
        },
      }, out)),
    };
  } catch (err) {
    pending += `\n${FAIL}${(err as Error).message}\n`;
    result = { status: 'failed' };
  }
  if (room) await countLostUploads(userId, input.user, room.stored, uploaded).catch((err) => console.error(`Upload von ${input.user} nicht gezählt: ${(err as Error).message}`));
  clearInterval(timer);
  clearInterval(beat);
  flush();
  await chain;
  await sql`UPDATE deployments SET status = ${result.status}, sha = ${result.sha ?? null}, url = ${result.url ?? null}, finished_at = now() WHERE id = ${id}`;
  // ältere als die Liste zeigt (listDeployments): sonst wächst die Datenbank mit jedem Deploy weiter
  await sql`UPDATE deployments SET log = '' WHERE log <> '' AND project_id = (SELECT project_id FROM deployments WHERE id = ${id})
    AND id < (SELECT min(id) FROM (SELECT id FROM deployments WHERE project_id = (SELECT project_id FROM deployments WHERE id = ${id}) ORDER BY id DESC LIMIT 20) neu)`;
  // während des Builds gesperrt: die App ist trotzdem ausgerollt, auch wenn der Deploy scheiterte
  if (await isSuspended(userId)) await scaleApp(input.user, input.project, 0).catch((err) => console.error(`App von gesperrtem Konto ${input.user}/${input.project} läuft noch: ${(err as Error).message}`));
  // ein erfolgreicher Deploy hat die App mit voller Pod-Zahl ausgerollt, sie läuft also wieder
  if (result.status === 'done') await sql`UPDATE projects SET stopped = false WHERE id = (SELECT project_id FROM deployments WHERE id = ${id})`;
  if (result.sha) {
    // nur für „Nutzung“; fehlt die Grösse, zählt das Image bis zum nächsten Deploy nicht zum Speicher
    await imageBytes(input.user, input.project, result.sha)
      .then((bytes) => sql`UPDATE deployments SET image_bytes = ${bytes} WHERE id = ${id}`)
      .catch((err) => console.warn(`Imagegrösse für ${input.user}/${input.project}: ${(err as Error).message}`));
  }
  return result.sha;
}
