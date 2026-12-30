import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { KubeConfig, KubernetesObjectApi } from '@kubernetes/client-node';
import { appManifests, apply, quotaShortfall, validate } from './deploy.ts';
import { dbManifests, dbPods, isReady } from './databases.ts';
import { dumpManifests } from './db-dump.ts';
import { loadManifests } from './db-load.ts';

const limits = { cpu_limit: 1000, memory_limit: 2048, storage_limit: 5120, max_projects: 3, volume_limit: 1024 };
const api = { ips: ['10.0.0.11', 'fd00::1'], port: 6443 };
type Obj = { kind: string; metadata: { name: string; namespace: string; labels: Record<string, string> }; spec: any };

test('Datenbank: Cluster und Policy im Namespace des Users, Grösse, Ressourcen, keine App-Labels', () => {
  const [policy, cluster] = dbManifests('nino', 'blog', 1024, 2, api) as unknown as Obj[];
  for (const o of [policy, cluster]) assert.equal(o.metadata.namespace, 'shipli-u-nino');
  assert.equal(cluster.metadata.name, 'blog-db');
  assert.equal(cluster.spec.instances, 2);
  assert.equal((dbManifests('nino', 'blog', 1024, 3, api)[1] as unknown as Obj).spec.instances, 2, 'drei Kopien der App, zwei der Datenbank');
  assert.equal(cluster.spec.storage.size, '1024Mi');
  assert.equal(cluster.spec.resources.limits.memory, '512Mi');
  assert.match(cluster.spec.imageName, /^ghcr\.io\/cloudnative-pg\/postgresql:\d+\.\d+-/);
  // sonst wählte der Service der App die Postgres-Pods aus
  assert.equal(cluster.metadata.labels['shipli/project'], undefined);
  // keine Hintertüren: kein Superuser, kein eigenes SQL beim Start
  assert.equal(cluster.spec.enableSuperuserAccess, undefined);
  assert.equal(cluster.spec.bootstrap, undefined);
  assert.equal(cluster.spec.postgresql.parameters.max_slot_wal_keep_size, '256MB');
  assert.equal(cluster.spec.postgresql.parameters.wal_keep_size, '256MB');
  // zwei Instanzen: ein Commit wartet auf die Replika, ohne sie läuft es weiter; mit einer lehnt CNPG die Angabe ab
  assert.deepEqual(cluster.spec.postgresql.synchronous, { method: 'any', number: 1, dataDurability: 'preferred' });
  assert.equal((dbManifests('nino', 'blog', 1024, 1, api)[1] as unknown as Obj).spec.postgresql.synchronous, undefined);
  assert.deepEqual(cluster.spec.affinity.tolerations.map((t: any) => t.tolerationSeconds), [30, 30]);
});

test('Datenbank-Policy: nur CNPG-Pods, nur zu den API-Servern und vom Operator', () => {
  const [policy] = dbManifests('nino', 'blog', 1024, 1, api) as unknown as Obj[];
  assert.deepEqual(policy.spec.podSelector, { matchExpressions: [{ key: 'cnpg.io/cluster', operator: 'Exists' }] });
  assert.deepEqual(policy.spec.egress, [{ to: [{ ipBlock: { cidr: '10.0.0.11/32' } }, { ipBlock: { cidr: 'fd00::1/128' } }], ports: [{ protocol: 'TCP', port: 6443 }] }]);
  assert.deepEqual(policy.spec.ingress[0]._from, [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'cnpg-system' } } }]);
  assert.deepEqual(policy.spec.ingress[0].ports, [{ protocol: 'TCP', port: 8000 }]);
});

test('Datenbank-URL als Variable per secretKeyRef, nie als Wert', () => {
  const input = { user: 'nino', project: 'blog', repo: 'https://github.com/lueli11/webseite', limits };
  const env = (database?: { env: string | null }) =>
    (appManifests({ ...input, database }, 'f'.repeat(40)) as unknown as Obj[]).find((o) => o.kind === 'Deployment')!.spec.template.spec.containers[0].env;
  assert.deepEqual(env(), [{ name: 'PORT', value: '3000' }]);
  assert.deepEqual(env({ env: null }), [{ name: 'PORT', value: '3000' }]);
  assert.deepEqual(env({ env: 'DATABASE_URL' })[1], { name: 'DATABASE_URL', valueFrom: { secretKeyRef: { name: 'blog-db-app', key: 'uri' } } });
});

test('Datenbank passt in die Quota oder sagt, was fehlt', () => {
  // leerer Namespace: eine Instanz passt, mit 2 GB RAM auch zwei
  assert.equal(quotaShortfall('nino', limits, undefined, dbPods('nino', limits, 2)), undefined);
  // 1,75 GB schon belegt: 512 MiB für die Datenbank fehlen
  const used = { used: { 'limits.memory': '1792Mi' } };
  assert.equal(quotaShortfall('nino', limits, used, dbPods('nino', limits, 1))?.key, 'limits.memory');
});

test('Projektnamen, die wie Services einer Datenbank heissen, gehen nicht', () => {
  const input = { user: 'nino', repo: 'https://github.com/lueli11/webseite' };
  for (const bad of ['blog-db-rw', 'blog-db-ro', 'blog-db-r']) assert.throws(() => validate({ ...input, project: bad }), bad);
  for (const good of ['blog-db', 'db-rw', 'blog-dbr']) validate({ ...input, project: good });
});

test('Bereit erst mit allen Instanzen und gesundem Cluster', () => {
  assert.equal(isReady(undefined), false);
  assert.equal(isReady({ phase: 'Cluster in healthy state', ready: 1, instances: 2, primary: 'x' }), false);
  assert.equal(isReady({ phase: 'Cluster in healthy state', ready: 2, instances: 2, primary: 'x' }), true);
});

test('Was Shipli anwendet, kommt vollständig bei Kubernetes an', async () => {
  // client-node schreibt nur Felder, die sein Modell kennt, der Rest fällt still weg: "from" heisst dort _from, "default"
  // _default. Ohne das liess die NetworkPolicy jede Herkunft zu
  const kinds: Record<string, string> = { Namespace: 'namespaces', NetworkPolicy: 'networkpolicies', ResourceQuota: 'resourcequotas', LimitRange: 'limitranges', Secret: 'secrets', PersistentVolumeClaim: 'persistentvolumeclaims', Deployment: 'deployments', Service: 'services', Job: 'jobs', IngressRoute: 'ingressroutes', Cluster: 'clusters' };
  let got: unknown;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'PATCH') got = JSON.parse(body);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(req.method === 'PATCH' ? got : { resources: Object.entries(kinds).map(([kind, name]) => ({ kind, name, namespaced: kind !== 'Namespace' })) }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const kc = new KubeConfig();
    kc.loadFromClusterAndUser({ name: 'test', server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, skipTLSVerify: true }, { name: 'test' });
    const objects = KubernetesObjectApi.makeApiClient(kc);
    const input = { user: 'nino', project: 'blog', repo: 'https://github.com/lueli11/webseite', limits, env: { A: 'b' }, database: { env: 'DATABASE_URL' } };
    const sent = [
      ...appManifests({ ...input, volume: { path: '/data', mib: 512 } }, 'f'.repeat(40)), ...appManifests({ ...input, replicas: 2 }, 'f'.repeat(40)),
      ...dbManifests('nino', 'blog', 1024, 2, api), ...dumpManifests('nino', 'blog', 'geheim'),
      ...loadManifests('nino', 'blog', { name: 'blog-i1', sizeMib: 1024, replace: true, from: { secret: 'blog-i1' } }),
    ];
    for (const obj of sent) {
      await apply(objects, obj);
      const expected = JSON.parse(JSON.stringify(obj).replaceAll('"_from":', '"from":').replaceAll('"_default":', '"default":'));
      assert.deepEqual(got, expected, obj.kind);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
