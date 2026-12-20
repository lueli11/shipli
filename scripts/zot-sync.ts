// Hält die zot-Konten alle 15 s mit den Usern und offenen Einladungen in der DB gleich (siehe src/zot-sync.ts).
// Im Cluster: Deployment zot-sync in deploy/shipli.yaml.
import { CoreV1Api, KubeConfig } from '@kubernetes/client-node';
import { sql } from '../src/db.ts';
import { buildAccounts, dockerConfig, instanceConfig, orphansOf, passwordFromDockerConfig, pushSecret, syncAuth, zotInstance } from '../src/zot-sync.ts';

const kc = new KubeConfig();
kc.loadFromDefault();
const core = kc.makeApiClient(CoreV1Api);
const registry = process.env.SHIPLI_REGISTRY_PUSH ?? 'zot.zot.svc.cluster.local:5000';
const system = { release: process.env.ZOT_RELEASE_PASSWORD ?? '', puller: process.env.ZOT_PULLER_PASSWORD ?? '' };
if (!system.release || !system.puller) throw new Error('ZOT_RELEASE_PASSWORD und ZOT_PULLER_PASSWORD fehlen (Secret zot-konten)');
const decode = (v?: string) => (v ? Buffer.from(v, 'base64').toString() : '');
const is404 = (err: unknown) => (err as { code?: number }).code === 404;

const headers = { Authorization: `Basic ${Buffer.from(`puller:${system.puller}`).toString('base64')}` };
async function catalog(i: number): Promise<string[]> {
  const res = await fetch(`http://${zotInstance(i)}/v2/_catalog`, { headers, signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`zot-${i} antwortet ${res.status}`);
  return ((await res.json()) as { repositories?: string[] }).repositories ?? [];
}

// bleibt stehen, wenn eine Instanz nicht antwortet: sonst wechselte die Konfiguration bei jedem Aussetzer hin und her
let orphans: string[] = [];

async function sync() {
  // Katalog vor der DB: ein Repo darin hatte sein Projekt schon, als die Abfrage kam
  const repos = await Promise.all([0, 1].map(catalog)).then((r) => r.flat(), () => undefined);
  const deployed = [...await sql<{ repo: string; shas: string[] }[]>`
    SELECT u.name || '/' || p.name AS repo, ARRAY(
      SELECT sha FROM deployments WHERE project_id = p.id AND status = 'done' AND sha IS NOT NULL GROUP BY sha ORDER BY max(id) DESC LIMIT 3) AS shas
    FROM projects p JOIN users u ON u.id = p.user_id ORDER BY 1`];
  if (repos) orphans = orphansOf(repos, deployed.map((d) => d.repo));
  const users = (await sql<{ name: string }[]>`
    SELECT name FROM users UNION SELECT name FROM invites WHERE used_at IS NULL AND expires_at > now() ORDER BY 1`).map((r) => r.name);
  const secrets = (await core.listNamespacedSecret({ namespace: 'shipli-builds', labelSelector: 'shipli/zot-push=true' })).items;
  const known = new Map<string, string>();
  for (const s of secrets) {
    const pw = passwordFromDockerConfig(decode(s.data?.['.dockerconfigjson']));
    if (pw) known.set(s.metadata!.name!.slice('zot-push-'.length), pw);
  }
  const current = await core.readNamespacedSecret({ name: 'zot-zugang', namespace: 'zot' }).catch((err) => (is404(err) ? undefined : Promise.reject(err)));
  const acc = await buildAccounts(users, known, system, decode(current?.data?.htpasswd));

  const files: Record<string, string> = {
    htpasswd: acc.htpasswd,
    'config-0.json': instanceConfig(acc.config, 0, { deployed, orphans }),
    'config-1.json': instanceConfig(acc.config, 1, { deployed, orphans }),
    'sync-auth.json': syncAuth(system.puller),
  };
  if (Object.entries(files).some(([k, v]) => decode(current?.data?.[k]) !== v) || current?.data?.['config.json'] === undefined) {
    // config.json: für das zot vor Dezember 2026 (eine Instanz, Helm-Chart), bis infra/manifests/zot.yaml es ablöst
    const body = { metadata: { name: 'zot-zugang', namespace: 'zot' }, stringData: { ...files, 'config.json': acc.config } };
    await (current ? core.replaceNamespacedSecret({ name: 'zot-zugang', namespace: 'zot', body }) : core.createNamespacedSecret({ namespace: 'zot', body }));
    console.log(`zot-Konten: release, puller, ${users.map((u) => `u-${u}`).join(', ')}${orphans.length ? `; Images ohne Projekt, werden gelöscht: ${orphans.join(', ')}` : ''}`);
  }
  // zot kennt ein neues Konto erst, wenn das Kubelet zot-zugang nachgeladen hat (bis etwa 1 min)
  const pushJson = new Map(secrets.map((s) => [s.metadata!.name!, decode(s.data?.['.dockerconfigjson'])]));
  for (const u of users) {
    const json = dockerConfig(registry, u, acc.passwords.get(u)!);
    if (pushJson.get(pushSecret(u)) === json) continue;
    const body = { metadata: { name: pushSecret(u), labels: { 'shipli/zot-push': 'true' } }, type: 'kubernetes.io/dockerconfigjson', stringData: { '.dockerconfigjson': json } };
    // ältere Secrets kennen die zot-Instanzen noch nicht (vor Dezember 2026 nur der Service). Löschen und neu anlegen
    // statt update: update gälte per RBAC für alle Secrets in shipli-builds, auch die Variablen der Builds
    if (pushJson.has(pushSecret(u))) await core.deleteNamespacedSecret({ name: pushSecret(u), namespace: 'shipli-builds' });
    await core.createNamespacedSecret({ namespace: 'shipli-builds', body });
  }
  for (const u of known.keys()) {
    if (users.includes(u)) continue;
    await core.deleteNamespacedSecret({ name: pushSecret(u), namespace: 'shipli-builds' }).catch((err) => (is404(err) ? undefined : Promise.reject(err)));
    console.log(`zot-Konto von ${u} entfernt`);
  }
}

// Namen gelöschter Konten von vor deleted_names (04.12.2026) nachtragen: Repos in zot ohne User dazu. Katalog vor der
// DB-Abfrage: jedes Repo darin hat dann einen User oder steht schon in deleted_names
async function lockOrphans() {
  const repos = await Promise.all([0, 1].map((i) => catalog(i).catch((err) => (console.error(`Katalog: ${(err as Error).message}`), []))));
  const names = [...new Set(repos.flat().map((r) => r.split('/')[0]))].filter((n) => n !== 'shipli');
  if (!names.length) return;
  const added = await sql<{ name: string }[]>`INSERT INTO deleted_names (name) SELECT n FROM unnest(${names}::text[]) AS n
    WHERE n NOT IN (SELECT name FROM users) ON CONFLICT DO NOTHING RETURNING name`;
  if (added.length) console.log(`gesperrt, Repos in zot ohne User: ${added.map((r) => r.name).join(', ')}`);
}

for (;;) {
  await sync().catch((err) => console.error(`zot-sync: ${(err as Error).message}`));
  await lockOrphans().catch((err) => console.error(`zot-sync: ${(err as Error).message}`));
  await new Promise((r) => setTimeout(r, 15_000));
}
