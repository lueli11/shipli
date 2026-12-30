// Neuer Cluster aus Backups: alles, was laut Datenbank da sein sollte und im Cluster fehlt (shipli restore all, README).
// Läuft im Pod von Shipli mit dessen Rechten. Was schon da ist, bleibt unberührt, darum beliebig oft aufrufbar.
import { AppsV1Api, CoreV1Api, CustomObjectsApi, KubeConfig, KubernetesObjectApi } from '@kubernetes/client-node';
import { sql } from './db.ts';
import { apply, dbOf, namespaceManifests, namespaceOf, volumeOf } from './deploy.ts';
import { dbManifests, refreshDbPolicy, type Database } from './databases.ts';
import { checkDomains } from './domains.ts';
import { getLimits } from './limits.ts';
import { lastRestore, listBackups, startRestore, untilSynced, type Kind, type Restore } from './restore.ts';
import type { User } from './auth.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wartet auf das Ende eines Auftrags; step: jede Änderung des Stands. */
export async function follow(user: User, projectId: number, kind: Kind, id: number, step: (r: Restore) => void = () => {}, ms = 2000): Promise<Restore> {
  for (let last = ''; ; await wait(ms)) {
    // ein Umschalten der Datenbank soll das Zusehen nicht abbrechen
    const r = await lastRestore(user.id, projectId, kind).catch(() => undefined);
    if (!r || r.id !== id) continue;
    const now = `${r.status} ${r.step} ${r.progress} ${r.stalled}`;
    if (now !== last) step(r);
    last = now;
    if (r.status === 'done' || r.status === 'failed') return r;
  }
}

type Project = { id: number; name: string; volume_mib: number | null; replicas: number; stopped: boolean; user_id: number; user: string; email: string; sha: string | null };

/** say: eine Zeile pro Ergebnis. Gibt zurück, wie viele Projekte nicht vollständig zurückkamen. only: nur diese User (Tests). */
export async function restoreAll(say: (line: string) => void, ms = 2000, only?: number[]): Promise<number> {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  const objects = KubernetesObjectApi.makeApiClient(kc);
  const core = kc.makeApiClient(CoreV1Api);
  const apps = kc.makeApiClient(AppsV1Api);
  const custom = kc.makeApiClient(CustomObjectsApi);
  const there = (p: Promise<unknown>) => p.then(() => true, (err) => { if ((err as { code?: number }).code === 404) return false; throw err; });

  const projects = await sql<Project[]>`
    SELECT p.id, p.name, p.volume_mib, p.replicas, p.stopped, u.id AS user_id, u.name AS "user", u.email,
      (SELECT sha FROM deployments WHERE project_id = p.id AND status = 'done' AND sha IS NOT NULL ORDER BY -id LIMIT 1) AS sha
    FROM projects p JOIN users u ON u.id = p.user_id ${only ? sql`WHERE u.id IN ${sql(only)}` : sql``} ORDER BY u.name, p.name`;
  let bad = 0;
  let synced: Promise<void> | undefined;

  const restore = async (p: Project, user: User, kind: Kind): Promise<void> => {
    const at = `${p.user}/${p.name} ${kind}`;
    // sonst holte es einen älteren Stand oder hielte das Projekt für eines ohne Backup
    await (synced ??= untilSynced());
    const [backup] = await listBackups(user.id, p.id, kind);
    if (!backup) {
      say(`${at}: no backup, starting empty`);
      if (kind === 'folder') return; // den Ordner legt der Deploy an
      const [db] = await sql<Database[]>`SELECT size_mib, env_name, created_at FROM project_databases WHERE project_id = ${p.id}`;
      for (const obj of namespaceManifests(p.user, await getLimits(user.id))) await apply(objects, obj);
      await refreshDbPolicy(p.user, p.name, db, p.replicas);
      return void await apply(objects, dbManifests(p.user, p.name, db.size_mib, p.replicas, { ips: [], port: 0 })[1]);
    }
    const id = await startRestore(user, p.id, kind, backup.source, p.name);
    const r = await follow(user, p.id, kind, id, undefined, ms);
    if (r.status === 'failed') throw new Error(r.error ?? 'failed');
    say(`${at}: restored from ${backup.at.toISOString()}`);
  };

  // nacheinander pro Projekt (es darf nur ein Auftrag offen sein), alle Projekte nebeneinander
  await Promise.all(projects.map(async (p) => {
    const user: User = { id: p.user_id, email: p.email, name: p.user };
    const namespace = namespaceOf(p.user);
    try {
      const [db] = await sql`SELECT 1 FROM project_databases WHERE project_id = ${p.id}`;
      if (db && !(await there(custom.getNamespacedCustomObject({ group: 'postgresql.cnpg.io', version: 'v1', plural: 'clusters', namespace, name: dbOf(p.name) })))) await restore(p, user, 'database');
      if (p.volume_mib && !(await there(core.readNamespacedPersistentVolumeClaim({ name: volumeOf(p.name), namespace })))) await restore(p, user, 'folder');
      // erst jetzt: ein Deploy ohne die Daten legte einen leeren Ordner an, und der nächste Aufruf hielte ihn für fertig
      if (p.sha && !p.stopped && !(await there(apps.readNamespacedDeployment({ name: p.name, namespace })))) {
        // resumePending (src/metrics.ts) startet ihn in der nächsten Minute; die Images im alten zot gibt es nicht mehr
        await sql`UPDATE projects SET pending_sha = ${p.sha}, pending_branch = branch WHERE id = ${p.id}`;
        say(`${p.user}/${p.name}: deploys commit ${p.sha.slice(0, 7)} within a minute`);
      }
      // Zertifikate und Routen; ohne passendes DNS holt es die Seite „Domains“ später nach
      await checkDomains(user, p.id);
    } catch (err) {
      bad++;
      say(`${p.user}/${p.name}: FAILED, ${(err as Error).message}`);
    }
  }));
  return bad;
}
