import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appManifests, quotaShortfall, validate } from './deploy.ts';
import { dbManifests, dbPods, isReady } from './databases.ts';

const limits = { cpu_limit: 1000, memory_limit: 2048, storage_limit: 5120, max_projects: 3, volume_limit: 1024 };
const api = { ips: ['10.0.0.11', 'fd00::1'], port: 6443 };
type Obj = { kind: string; metadata: { name: string; namespace: string; labels: Record<string, string> }; spec: any };

test('Datenbank: Cluster und Policy im Namespace des Users, Grösse, Ressourcen, keine App-Labels', () => {
  const [policy, cluster] = dbManifests('nino', 'blog', 1024, 2, api) as unknown as Obj[];
  for (const o of [policy, cluster]) assert.equal(o.metadata.namespace, 'shipli-u-nino');
  assert.equal(cluster.metadata.name, 'blog-db');
  assert.equal(cluster.spec.instances, 2);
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
  assert.deepEqual(cluster.spec.affinity.tolerations.map((t: any) => t.tolerationSeconds), [30, 30]);
});

test('Datenbank-Policy: nur CNPG-Pods, nur zu den API-Servern und vom Operator', () => {
  const [policy] = dbManifests('nino', 'blog', 1024, 1, api) as unknown as Obj[];
  assert.deepEqual(policy.spec.podSelector, { matchExpressions: [{ key: 'cnpg.io/cluster', operator: 'Exists' }] });
  assert.deepEqual(policy.spec.egress, [{ to: [{ ipBlock: { cidr: '10.0.0.11/32' } }, { ipBlock: { cidr: 'fd00::1/128' } }], ports: [{ protocol: 'TCP', port: 6443 }] }]);
  assert.deepEqual(policy.spec.ingress[0].from, [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'cnpg-system' } } }]);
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
