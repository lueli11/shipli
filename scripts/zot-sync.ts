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

// Repos gelöschter Projekte; bleibt stehen, wenn eine Instanz nicht antwortet: sonst wechselte die Konfiguration bei
// jedem Aussetzer hin und her
let orphans: string[] = [];
// gelöschte User, deren Images noch in zot liegen; purgeImages() füllt die Liste, sync() gibt release dort das Löschrecht
let purge: string[] = [];

async function sync() {
  // Katalog vor der DB: ein Repo darin hatte sein Projekt schon, als die Abfrage kam
  const repos = await Promise.all([0, 1].map(catalog)).then((r) => r.flat(), () => undefined);
  const deployed = [...await sql<{ repo: string; shas: string[] }[]>`
    SELECT u.name || '/' || p.name AS repo, ARRAY(
      SELECT sha FROM deployments WHERE project_id = p.id AND status = 'done' AND sha IS NOT NULL GROUP BY sha ORDER BY max(id) DESC LIMIT 3) AS shas
    FROM projects p JOIN users u ON u.id = p.user_id ORDER BY 1`];
  const users = (await sql<{ name: string }[]>`
    SELECT name FROM users UNION SELECT name FROM invites WHERE used_at IS NULL AND expires_at > now() ORDER BY 1`).map((r) => r.name);
  if (repos) orphans = orphansOf(repos, deployed.map((d) => d.repo), users);
  const secrets = (await core.listNamespacedSecret({ namespace: 'shipli-builds', labelSelector: 'shipli/zot-push=true' })).items;
  const known = new Map<string, string>();
  for (const s of secrets) {
    const pw = passwordFromDockerConfig(decode(s.data?.['.dockerconfigjson']));
    if (pw) known.set(s.metadata!.name!.slice('zot-push-'.length), pw);
  }
  const current = await core.readNamespacedSecret({ name: 'zot-zugang', namespace: 'zot' }).catch((err) => (is404(err) ? undefined : Promise.reject(err)));
  const acc = await buildAccounts(users, known, system, decode(current?.data?.htpasswd), purge.filter((n) => !users.includes(n)));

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
    console.log(`zot-Konten: release, puller, ${users.map((u) => `u-${u}`).join(', ')}${orphans.length ? `; Images gelöschter Projekte, werden entfernt: ${orphans.join(', ')}` : ''}`);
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

const zot = async (i: number, path: string, account: 'puller' | 'release' = 'puller', init: RequestInit = {}) => {
  const res = await fetch(`http://${zotInstance(i)}/v2/${path}`, { ...init, signal: AbortSignal.timeout(10_000),
    headers: { ...init.headers, Authorization: `Basic ${Buffer.from(`${account}:${system[account]}`).toString('base64')}` } });
  if (!res.ok) throw new Error(`zot-${i} antwortet ${res.status} auf ${init.method ?? 'GET'} ${path}`);
  return res;
};
const catalog = async (i: number) => ((await (await zot(i, '_catalog')).json()) as { repositories?: string[] }).repositories ?? [];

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

const PURGE_MS = 10 * 60_000;
let lastPurge = 0;

/**
 * Images gelöschter User: 7 Tage nach dem Löschen alle Tags aus beiden Instanzen nehmen, den Platz gibt zots GC frei.
 * Der erste Durchlauf findet sie nur, erst mit dem Löschrecht aus sync() (zot lädt es nach etwa 1 min) klappt der nächste.
 * Die Frist schützt auch vor einer leeren oder alten DB: lockOrphans() hielte dann lebende User für gelöscht.
 */
async function purgeImages() {
  if (Date.now() - lastPurge < PURGE_MS) return;
  lastPurge = Date.now();
  const gone = new Set((await sql<{ name: string }[]>`SELECT name FROM deleted_names WHERE deleted_at < now() - interval '7 days'
    AND name NOT IN (SELECT name FROM users) AND name NOT IN (SELECT name FROM invites WHERE used_at IS NULL AND expires_at > now())`).map((r) => r.name));
  const left = new Set<string>();
  const allowed = new Set(purge);
  for (const i of [0, 1]) {
    for (const repo of (await catalog(i)).filter((r) => gone.has(r.split('/')[0]))) {
      const owner = repo.split('/')[0];
      const tags = ((await (await zot(i, `${repo}/tags/list`)).json()) as { tags?: string[] | null }).tags ?? [];
      if (!tags.length) continue;
      left.add(owner);
      if (!allowed.has(owner)) continue;
      for (const tag of tags) {
        const head = await zot(i, `${repo}/manifests/${tag}`, 'release', { method: 'HEAD', headers: { Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json' } });
        const digest = head.headers.get('docker-content-digest');
        if (!digest) throw new Error(`zot-${i} nennt keinen Digest für ${repo}:${tag}`);
        // mehrere Tags auf dasselbe Image: der erste nimmt sie alle mit
        await zot(i, `${repo}/manifests/${digest}`, 'release', { method: 'DELETE' }).catch((err) => { if (!/antwortet 404/.test((err as Error).message)) throw err; });
      }
      console.log(`zot-${i}: ${repo} gelöscht (${tags.length} Tags)`);
    }
  }
  purge = [...left].sort();
}

for (;;) {
  await sync().catch((err) => console.error(`zot-sync: ${(err as Error).message}`));
  await lockOrphans().catch((err) => console.error(`zot-sync: ${(err as Error).message}`));
  await purgeImages().catch((err) => console.error(`zot-sync: ${(err as Error).message}`));
  await new Promise((r) => setTimeout(r, 15_000));
}
