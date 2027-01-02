import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { globSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { acceptInvite, createInvite, userBySession, type User } from './auth.ts';
import { createDatabase, deleteDatabase, getDatabase, setDatabaseEnv } from './databases.ts';
import { dumpDatabase } from './db-dump.ts';
import { importState, lastImport, sendChunk, startImport } from './db-import.ts';
import { addDomains, checkDomains, listDomains, removeDomain, setGoogleVerification, setPrimaryDomain, testDomain } from './domains.ts';
import { translator } from './i18n.ts';
import { createProject, deleteProject, getDeployment, getDeploymentState, getLogSince, getProject, listDeployments, listEnvKeys, removeVolume, rollbackTargets, setBranch, setBuild, setChecks, setEnv, setEnvs, setReplicas, setStopped, setVolume, startDeploy, startRestart, startRollback, unsetEnv } from './projects.ts';
import { lastRestore, listBackups, startRestore } from './restore.ts';
import { refuseRestoring } from './restore-lock.ts';
import { sql } from './db.ts';

// Wer darf was: jede neue Action und jede neue Funktion mit einem Projekt kommt hier von selbst vorbei
const db = { skip: !process.env.DATABASE_URL && 'DATABASE_URL fehlt' };
const suffix = randomBytes(3).toString('hex');
after(async () => {
  if (!process.env.DATABASE_URL) return;
  await sql`DELETE FROM users WHERE name LIKE ${`z${suffix}-%`}`;
  await sql`DELETE FROM invites WHERE name LIKE ${`z${suffix}-%`}`;
  await sql.end();
});

// ohne Login aufrufbar. Wer hier etwas einträgt, macht es für das ganze Internet auf
const PUBLIC_ACTIONS = ['loginAction', 'loginCodeAction', 'loginSetupAction', 'setLangAction', 'logoutAction', 'acceptInviteAction', 'forgotPasswordAction', 'resetPasswordAction', 'registerAction', 'unsubscribeAction'];

test('jede Action prüft zuerst das Login, die Actions der Admin-Seiten auch den Admin', () => {
  const sources = globSync('app/**/*.{ts,tsx}').map((file) => ({ file, text: readFileSync(file, 'utf8') }));
  // Actions sind von aussen aufrufbar, auch ohne die Seite: alle an einem Ort, sonst prüft sie dieser Test nicht
  assert.deepEqual(sources.filter((s) => /^\s*['"]use server['"]/m.test(s.text)).map((s) => s.file), ['app/actions.ts']);
  const adminActions = new Set(sources.filter((s) => s.file.startsWith('app/admin/')).flatMap((s) => s.text.match(/\b\w+Action\b/g) ?? []));
  assert.ok(adminActions.size >= 5);
  const actions = ts.createSourceFile('actions.ts', sources.find((s) => s.file === 'app/actions.ts')!.text, ts.ScriptTarget.Latest, true).statements
    .filter((s) => ts.isFunctionDeclaration(s)).filter((f) => f.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  assert.ok(actions.length >= 30);
  for (const f of actions) {
    const name = f.name!.text;
    const [first, second] = f.body!.statements.map((s) => s.getText());
    if (!PUBLIC_ACTIONS.includes(name)) assert.ok(first.includes('await requireUser()'), `${name}: the first line has to call requireUser()`);
    if (adminActions.has(name)) assert.equal(second, 'if (!admin.is_admin) notFound();', `${name}: the second line has to check is_admin`);
  }
});

type Target = { project: number; name: string; deployment: number; domain: number; import: number };
// Jede Funktion mit projectId oder deploymentId, aufgerufen vom falschen User
const CALLS: Record<string, (user: User, t: Target) => Promise<unknown>> = {
  getProject: (u, t) => getProject(u.id, t.project),
  deleteProject: (u, t) => deleteProject(u, t.project, t.name),
  listDeployments: (u, t) => listDeployments(u.id, t.project),
  getDeployment: (u, t) => getDeployment(u.id, t.deployment),
  getDeploymentState: (u, t) => getDeploymentState(u.id, t.deployment),
  // mit und ohne after sind es verschiedene Abfragen
  getLogSince: async (u, t) => await getLogSince(u.id, t.deployment, 1) ?? getLogSince(u.id, t.deployment),
  startDeploy: (u, t) => startDeploy(u, t.project),
  startRestart: (u, t) => startRestart(u, t.project),
  startRollback: (u, t) => startRollback(u, t.project, t.deployment),
  rollbackTargets: (u, t) => rollbackTargets(u, t.project),
  setStopped: (u, t) => setStopped(u, t.project, true),
  setReplicas: (u, t) => setReplicas(u, t.project, 2),
  setVolume: (u, t) => setVolume(u.id, t.project, '/app/data', 200),
  removeVolume: (u, t) => removeVolume(u.id, t.project, t.name),
  setBuild: (u, t) => setBuild(u.id, t.project, { type: 'dockerfile', file: 'Dockerfile', context: '.' }),
  setChecks: (u, t) => setChecks(u.id, t.project, '/neu', 'neu'),
  setBranch: (u, t) => setBranch(u.id, t.project, 'neu'),
  listEnvKeys: (u, t) => listEnvKeys(u.id, t.project),
  setEnv: (u, t) => setEnv(u.id, t.project, 'KEY', 'neu'),
  setEnvs: (u, t) => setEnvs(u.id, t.project, { KEY: 'neu' }),
  unsetEnv: (u, t) => unsetEnv(u.id, t.project, 'KEY'),
  listDomains: (u, t) => listDomains(u.id, t.project),
  addDomains: (u, t) => addDomains(u.id, t.project, [`neu${suffix}.example.ch`]),
  setPrimaryDomain: (u, t) => setPrimaryDomain(u, t.project, t.domain),
  removeDomain: (u, t) => removeDomain(u, t.project, t.domain),
  setGoogleVerification: (u, t) => setGoogleVerification(u, t.project, 'google1a2b3c4d5e6f7a8b.html'),
  checkDomains: (u, t) => checkDomains(u, t.project),
  testDomain: (u, t) => testDomain(u, t.project, t.domain, translator('de')),
  getDatabase: (u, t) => getDatabase(u.id, t.project),
  createDatabase: (u, t) => createDatabase(u, t.project, 1024),
  setDatabaseEnv: (u, t) => setDatabaseEnv(u, t.project, 'NEU'),
  deleteDatabase: (u, t) => deleteDatabase(u, t.project, t.name),
  dumpDatabase: (u, t) => dumpDatabase(u, t.project, AbortSignal.timeout(5000)),
  lastImport: (u, t) => lastImport(u.id, t.project),
  importState: (u, t) => importState(u, t.project),
  startImport: (u, t) => startImport(u, t.project, { size: 1000 }),
  // 410: diesen Import gibt es für ihn nicht
  sendChunk: async (u, t) => { const status = await sendChunk(u, t.project, t.import, 'a'.repeat(64), 0, true, new Uint8Array(1)); return status === 410 ? undefined : status; },
  listBackups: (u, t) => listBackups(u.id, t.project, 'folder'),
  lastRestore: (u, t) => lastRestore(u.id, t.project, 'folder'),
  startRestore: (u, t) => startRestore(u, t.project, 'folder', `b${suffix}`, t.name),
  refuseRestoring: (u, t) => refuseRestoring(sql, u.id, t.project),
};
// liest und ändert nichts für einen User: startPending, patchAppEnv und follow ruft nur Shipli selbst auf, envAt baut nur einen Text
const INTERNAL = ['envAt', 'follow', 'patchAppEnv', 'startPending'];

test('jede Funktion mit einem Projekt steht oben in CALLS', () => {
  const found = globSync('src/*.ts', { exclude: ['src/*.test.ts'] }).flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/^export (?:(?:async )?function|const) (\w+)[^(\n]*\(([^)]*)/gm)].filter((m) => /\b(projectId|deploymentId)\b/.test(m[2])).map((m) => m[1]));
  assert.ok(found.length >= 25);
  const known = [...Object.keys(CALLS), ...INTERNAL];
  assert.deepEqual(found.filter((name) => !known.includes(name)), [], 'add these to CALLS, called with a user who does not own the project');
});

test('ein anderer User sieht und ändert mit keiner davon etwas', db, async () => {
  // kein Cluster: wer erst dort scheitert, hat den Besitzer nicht geprüft
  process.env.KUBECONFIG = '/gibt/es/nicht';
  const user = async (tag: string) => (await userBySession(await acceptInvite(await createInvite(`z${suffix}-${tag}@example.com`, `z${suffix}-${tag}`), 'langes-passwort')))!;
  const [owner, other] = [await user('a'), await user('b')];
  const project = await createProject(owner, 'app', 'https://github.com/a/b');
  await setEnv(owner.id, project, 'KEY', 'wert');
  await setVolume(owner.id, project, '/app/data', 100);
  await addDomains(owner.id, project, [`z${suffix}.example.ch`]);
  await sql`INSERT INTO project_databases (project_id, size_mib, env_name) VALUES (${project}, 512, 'DATABASE_URL')`;
  const [d] = await sql<{ id: number }[]>`INSERT INTO deployments (project_id, status, sha, digest) VALUES (${project}, 'done', ${'a'.repeat(40)}, ${`sha256:${'a'.repeat(64)}`}) RETURNING id`;
  const [i] = await sql<{ id: number }[]>`INSERT INTO database_imports (project_id, source, job) VALUES (${project}, 'file', 'app-i1') RETURNING id`;
  await sql`INSERT INTO project_volumes (volume, project_id, kind) VALUES (${`v${suffix}`}, ${project}, 'folder')`;
  await sql`INSERT INTO volume_backups (name, volume, at, size_mib) VALUES (${`b${suffix}`}, ${`v${suffix}`}, now(), 100)`;
  await sql`INSERT INTO restores (project_id, kind, source, at, status) VALUES (${project}, 'folder', ${`b${suffix}`}, now(), 'running')`;
  const target = { project, import: i.id, name: 'app', deployment: d.id, domain: (await listDomains(owner.id, project))[0].id };
  const state = async () => JSON.stringify(await Promise.all([
    sql`SELECT * FROM projects WHERE id = ${project}`, sql`SELECT * FROM project_env WHERE project_id = ${project}`, sql`SELECT * FROM domains WHERE project_id = ${project}`,
    sql`SELECT * FROM project_databases WHERE project_id = ${project}`, sql`SELECT id, status FROM deployments WHERE project_id = ${project}`,
    sql`SELECT * FROM database_imports WHERE project_id = ${project}`, sql`SELECT * FROM restores WHERE project_id = ${project}`,
  ]));
  // Gegenprobe: für den Besitzer ist etwas da, sonst bewiese ein leeres Ergebnis nichts
  assert.ok(await lastImport(owner.id, project) && await lastRestore(owner.id, project, 'folder') && (await listBackups(owner.id, project, 'folder')).length);
  await assert.rejects(refuseRestoring(sql, owner.id, project), /zurückgeholt/);
  const before = await state();
  for (const [name, call] of Object.entries(CALLS)) {
    const result = await call(other, target).catch((err: Error) => err);
    if (result instanceof Error) assert.match(result.message, /nicht gefunden/, name);
    else assert.ok(result === undefined || (Array.isArray(result) && !result.length), `${name} returns something: ${JSON.stringify(result)}`);
    assert.equal(await state(), before, name);
  }
});
