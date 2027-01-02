import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { KubeConfig, Log } from '@kubernetes/client-node';
import { followLog, waitFor, headSha, toName, validate, validateBranch, validateBuild, validateEnvKey, validateVolumePath, hostOf, appManifests, buildJob, digestOf } from './deploy.ts';
import { parseQuantity } from './metrics.ts';
import { commandJob } from './rollout.ts';

const ok = { user: 'nino', project: 'blog', repo: 'https://github.com/lueli11/webseite', limits: { cpu_limit: 1000, memory_limit: 2048, storage_limit: 5120, max_projects: 3, volume_limit: 1024 } };

test('gültige Eingabe geht durch', () => validate(ok));

test('ungültige Namen und Repos werden abgelehnt', () => {
  for (const bad of [
    { ...ok, user: 'Nino' },
    { ...ok, user: 'a--b' },
    { ...ok, project: '-blog' },
    { ...ok, project: 'x'.repeat(21) },
    { ...ok, repo: 'https://gitlab.com/a/b' },
    { ...ok, repo: 'https://github.com/a/b;rm -rf /' },
    { ...ok, repo: 'file:///etc' },
  ]) assert.throws(() => validate(bad), JSON.stringify(bad));
});

test('Projektnamen werden zu gültigen Namen', () => {
  assert.equal(toName('Jass app'), 'jass-app');
  assert.equal(toName('  Mein  Blog!! 2 '), 'mein-blog-2');
  assert.equal(toName('a--b'), 'a-b');
  validate({ ...ok, project: toName('Jass app') });
});

test('Branch-Namen: die Regeln von git check-ref-format', () => {
  for (const good of ['main', 'release/1.0', 'a@b', 'feature/#12-über', 'x;rm', '$(id)', 'heads/main', 'x'.repeat(244)]) validateBranch(good);
  for (const bad of ['', '@', 'HEAD', '-x', '/a', 'a/', 'a//b', '.a', 'a/.b', 'a.', 'a..b', 'a.lock', 'a.lock/b', 'a b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[b', 'a\\b', 'a@{1}', 'a\nb', 'a\0', 'a\x7f', '\ud800', 'ü'.repeat(123)]) {
    assert.throws(() => validateBranch(bad), /kein gültiger Name/, JSON.stringify(bad));
  }
});

test('Commit eines Branches: ganz kodiert in der Adresse, und klar, ob Branch oder Repo fehlt', async (t) => {
  let status = 200;
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    asked.push(url);
    return new Response(status === 200 ? 'a'.repeat(40) : '{}', { status });
  });
  assert.equal(await headSha(ok.repo, 'release/status?x=#1'), 'a'.repeat(40));
  await headSha(ok.repo);
  const api = 'https://api.github.com/repos/lueli11/webseite/commits';
  assert.deepEqual(asked, [`${api}/heads%2Frelease%2Fstatus%3Fx%3D%231`, `${api}/HEAD`]);
  status = 422;
  await assert.rejects(headSha(ok.repo, 'release/1.0'), /Branch "release\/1\.0" gibt es in lueli11\/webseite nicht/);
  status = 404;
  await assert.rejects(headSha(ok.repo, 'release/1.0'), /Repo .* nicht gefunden/);
});

test('Der Branch-Name kommt nicht in den Build-Job', () => {
  assert.ok(!JSON.stringify(buildJob({ ...ok, branch: 'zweig/$(id)' }, 'f'.repeat(40), { env: 'e' })).includes('zweig'));
});

test('Hosts zweier User kollidieren nicht', () => {
  // ohne Verbot von "--" wären "a-b"/"c" und "a"/"b-c" derselbe Host
  assert.notEqual(hostOf('c', 'a-b'), hostOf('b-c', 'a'));
});

test('Manifeste landen im Namespace des Users', () => {
  const objs = appManifests(ok, 'f'.repeat(40));
  assert.deepEqual(objs.map((o) => o.kind), ['Namespace', 'NetworkPolicy', 'ResourceQuota', 'LimitRange', 'Secret', 'Deployment', 'Service', 'IngressRoute']);
  for (const o of objs.slice(1)) assert.equal(o.metadata?.namespace, 'shipli-u-nino');
});

test('Variablen-Namen: gültige gehen, reservierte und kaputte nicht', () => {
  validateEnvKey('DATABASE_URL');
  validateEnvKey('next_public_x');
  for (const bad of ['1A', 'A-B', 'A B', '', 'PORT', 'SHIPLI_GIT_TOKEN']) assert.throws(() => validateEnvKey(bad), bad);
});

test('NetworkPolicy sperrt private Netze', () => {
  const np = appManifests(ok, 'f'.repeat(40))[1] as unknown as { spec: { egress: { to: { ipBlock?: { except: string[] } }[] }[] } };
  const except = np.spec.egress[0].to[0].ipBlock!.except;
  for (const net of ['10.0.0.0/8', '192.168.0.0/16']) assert.ok(except.includes(net));
});

test('Git-Token nur im clone-Container, dort weder Variablen noch Code aus dem Repo', () => {
  const pod = buildJob({ ...ok, env: { B: '2', A: '1' }, gitToken: 'x' }, 'f'.repeat(40), { env: 'e', git: 'g' }).spec.template.spec;
  const [clone, prepare] = pod.initContainers;
  assert.deepEqual([clone.name, prepare.name], ['clone', 'prepare']);
  assert.ok(JSON.stringify(clone.env).includes('SHIPLI_GIT_TOKEN'));
  assert.ok(!('envFrom' in clone) && !clone.command[2].includes('railpack'));
  // Railpack liest das Repo, BuildKit führt es aus: beide sehen nur die Variablen des Projekts
  for (const c of [prepare, pod.containers[0]]) {
    assert.ok(!JSON.stringify(c).includes('SHIPLI_GIT_TOKEN') && !JSON.stringify(c).includes('"g"'), c.name);
    assert.deepEqual(c.envFrom, [{ secretRef: { name: 'e' } }]);
  }
  const args = pod.containers[0].args.join(' ');
  assert.ok(args.includes('id=A,env=A') && args.includes('id=B,env=B') && args.includes('secrets-hash='));
});

test('Build: alles von aussen per Prüfsumme, ein Tag könnte jemand austauschen', () => {
  const pod = buildJob(ok, 'f'.repeat(40), { env: 'e' }).spec.template.spec;
  for (const c of [...pod.initContainers, ...pod.containers]) assert.match(c.image, /@sha256:[0-9a-f]{64}$/, c.name);
  assert.match(pod.containers[0].args.find((a: string) => a.startsWith('source='))!, /@sha256:[0-9a-f]{64}$/);
  const prepare = pod.initContainers.find((c) => c.name === 'prepare')!;
  assert.ok(prepare.command[2].indexOf('sha256sum -c') < prepare.command[2].indexOf('tar -x'));
});

test('Namespace mit PSA restricted, App im eigenen User-Namespace und per Digest', () => {
  const digest = `sha256:${'a'.repeat(64)}`;
  const objs = appManifests(ok, 'f'.repeat(40), digest) as unknown as { kind: string; metadata: { labels: Record<string, string> }; spec: any }[];
  assert.equal(objs[0].metadata.labels['pod-security.kubernetes.io/enforce'], 'restricted');
  const pod = objs.find((o) => o.kind === 'Deployment')!.spec.template.spec;
  assert.equal(pod.hostUsers, false);
  assert.deepEqual(pod.containers[0].securityContext.capabilities.drop, ['ALL']);
  assert.ok(pod.containers[0].image.endsWith(`:${'f'.repeat(40)}@${digest}`));
});

test('Digest aus den Build-Metadaten, sonst nichts', () => {
  const d = `sha256:${'b'.repeat(64)}`;
  assert.equal(digestOf(JSON.stringify({ 'containerimage.digest': d, 'image.name': 'x' })), d);
  for (const bad of [undefined, '', 'kaputt', '{}', '{"containerimage.digest":"sha256:xyz"}']) assert.equal(digestOf(bad), undefined, bad);
});

test('Build hat Limits und den zot-Zugang nur im Wächter', () => {
  const pod = buildJob(ok, 'f'.repeat(40), { env: 'e' }).spec.template.spec;
  assert.ok(pod.containers[0].resources.limits.memory && pod.initContainers[0].resources.limits.memory);
  assert.ok(pod.volumes.every((v: { emptyDir?: { sizeLimit?: string } }) => !v.emptyDir || v.emptyDir.sizeLimit));
  // im build-Container läuft fremder Code: er schiebt über den Wächter, der Repo, Tags und Menge prüft
  const push = pod.initContainers.find((c) => c.name === 'push')!;
  for (const c of [...pod.initContainers, ...pod.containers]) assert.equal(c.volumeMounts?.some((m: { name: string }) => m.name === 'zot') ?? false, c === push, c.name);
  assert.ok(!('envFrom' in push));
  const env = Object.fromEntries(push.env!.map((e: { name: string; value?: string }) => [e.name, e.value]));
  assert.deepEqual([env.REPO, env.SHA, env.LIMIT], ['nino/blog', 'f'.repeat(40), String(5120 * 2 ** 20)]);
  // eigenes zot-Konto pro User, sonst überschreibt ein Build Images und Cache anderer
  assert.equal(pod.volumes.find((v: { name: string }) => v.name === 'zot')?.secret?.secretName, 'zot-push-nino');
  // seccomp Unconfined geht nur mit eigenem User-Namespace
  assert.equal(pod.hostUsers, false);
  assert.ok(pod.containers[0].volumeMounts.some((m: { mountPath: string }) => m.mountPath === '/etc/subuid'));
});

test('Build hört vor der Frist des Jobs auf, sonst fehlt das Log des Wächters', () => {
  const { activeDeadlineSeconds, template } = buildJob(ok, 'f'.repeat(40), { env: 'e' }).spec;
  const build = template.spec.containers[0];
  const end = Number(build.env.find((e: { name: string }) => e.name === 'SHIPLI_BUILD_END')!.value);
  assert.ok(end > Date.now() / 1000 && end <= Date.now() / 1000 + activeDeadlineSeconds - 60);
  assert.match(build.command[2], /timeout \$\(\(SHIPLI_BUILD_END/);
});

test('Build: Platte auch ausserhalb der Volumes begrenzt, sonst schreibt ein Build die Node voll', () => {
  const pod = buildJob(ok, 'f'.repeat(40), { env: 'e' }).spec.template.spec;
  const gi = (v?: string) => parseQuantity(v ?? '') / 2 ** 30;
  const build = pod.containers[0].resources;
  for (const r of [...pod.initContainers.map((c) => c.resources), build]) {
    assert.ok(gi(r.limits['ephemeral-storage']) > 0);
    // ohne eigene Anforderung gälte das Limit als Anforderung, und Builds fänden auf kleinen Nodes keinen Platz
    assert.ok(gi(r.requests['ephemeral-storage']) <= 1);
  }
  // das Limit des Pods zählt die Volumes mit: ein Build, der sie ausnutzt, darf nicht daran scheitern
  const volumes = pod.volumes.reduce((n: number, v: { emptyDir?: { sizeLimit: string } }) => n + (v.emptyDir ? gi(v.emptyDir.sizeLimit) : 0), 0);
  assert.ok(gi(build.limits['ephemeral-storage']) >= volumes + 2);
});

test('Ordner: PVC, Mount und Recreate, ohne Ordner nichts davon', () => {
  const kinds = (o: unknown[]) => (o as { kind: string }[]).map((x) => x.kind);
  const deployment = (o: unknown[]) => (o as { kind: string; spec: any }[]).find((x) => x.kind === 'Deployment')!.spec;
  const plain = appManifests(ok, 'f'.repeat(40));
  assert.ok(!kinds(plain).includes('PersistentVolumeClaim'));
  assert.equal(deployment(plain).strategy.type, 'RollingUpdate');
  assert.equal(deployment(plain).template.spec.volumes, undefined);

  const objs = appManifests({ ...ok, volume: { path: '/app/data', mib: 1024 } }, 'f'.repeat(40));
  const pvc = (objs as unknown as { kind: string; metadata: { name: string; namespace: string }; spec: any }[]).find((o) => o.kind === 'PersistentVolumeClaim')!;
  assert.deepEqual([pvc.metadata.name, pvc.metadata.namespace, pvc.spec.resources.requests.storage, pvc.spec.accessModes[0]], ['blog-data', 'shipli-u-nino', '1024Mi', 'ReadWriteOnce']);
  const d = deployment(objs);
  assert.deepEqual(d.strategy, { type: 'Recreate' });
  assert.equal(d.template.spec.volumes[0].persistentVolumeClaim.claimName, 'blog-data');
  assert.equal(d.template.spec.containers[0].volumeMounts[0].mountPath, '/app/data');
  // auch ohne Ordner: nach 30 s auf einen anderen Node, wenn der eigene ausfällt
  for (const t of [d.template.spec.tolerations, deployment(plain).template.spec.tolerations]) assert.deepEqual(t.map((x: any) => x.tolerationSeconds), [30, 30]);
});

test('Ordner-Pfad: nur eigene Ordner, nichts vom System oder der Code', () => {
  for (const good of ['/app/data', '/data', '/app/storage/db', '/var/lib/app', '/home/node/.cache']) validateVolumePath(good);
  for (const bad of ['/', 'app/data', '/app', '/app/', '/etc', '/etc/x', '/proc/1', '/usr/local', '/run', '/app/../etc', '/tmp', '/tmp/cache', '/app/./data', '/a b', '/a;rm', '//x', `/${'a'.repeat(200)}`]) {
    assert.throws(() => validateVolumePath(bad), bad);
  }
});

test('Dockerfile-Build: Pfad, Kontext, Stage und Variablen als Build-Argumente', () => {
  const build = { type: 'dockerfile' as const, file: 'docker/web.Dockerfile', context: 'apps/web', target: 'runner' };
  const pod = buildJob({ ...ok, env: { A: '1' }, build }, 'f'.repeat(40), { env: 'e' }).spec.template.spec;
  const args = pod.containers[0].args.join(' ');
  for (const part of ['--frontend=dockerfile.v0', 'context=/work/src/apps/web', 'dockerfile=/work/src/docker', 'filename=web.Dockerfile', 'target=runner', 'id=A,env=A']) assert.ok(args.includes(part), part);
  assert.ok(!args.includes('railpack') && !args.includes('secrets-hash'));
  // Werte nie im Job-Spec, nur die Namen
  assert.ok(!JSON.stringify(pod).includes('build-arg:A='));
  assert.equal(pod.containers[0].env.find((e: { name: string }) => e.name === 'SHIPLI_BUILD_ARGS')!.value, 'A');
  assert.equal(pod.initContainers[0].env.find((e: { name: string }) => e.name === 'SHIPLI_DOCKERFILE')!.value, 'docker/web.Dockerfile');
  const railpack = buildJob(ok, 'f'.repeat(40), { env: 'e' }).spec.template.spec;
  assert.equal(railpack.containers[0].env.find((e: { name: string }) => e.name === 'SHIPLI_BUILD_ARGS')!.value, '');
  // das Repo holen beide Build-Arten, Railpack plant nur ohne Dockerfile (Fehler bis 01.12.2026: Dockerfile-Builds ohne Code)
  assert.deepEqual(pod.initContainers.map((c) => c.name), ['clone', 'push']);
  assert.ok(pod.initContainers[0].command[2].includes('git fetch'));
});

test('Ordner ist für Images mit eigenem USER beschreibbar', () => {
  const dep = appManifests({ ...ok, volume: { path: '/app/data', mib: 256 } }, 'f'.repeat(40)).find((o) => o.kind === 'Deployment') as { spec: { template: { spec: { securityContext: { fsGroup?: number } } } } };
  assert.equal(dep.spec.template.spec.securityContext.fsGroup, 1000);
});

test('Build schiebt dasselbe Image an jede erreichbare Registry-Instanz', () => {
  const pod = buildJob(ok, 'f'.repeat(40), { env: 'e' }, ['zot-0:5000', 'zot-1:5000']).spec.template.spec;
  const output = pod.containers[0].args[pod.containers[0].args.indexOf('--output') + 1];
  // Anführungszeichen: BuildKit liest --output als CSV, sonst wäre der zweite Name ein eigenes Feld
  assert.match(output, /^type=image,"name=127\.0\.0\.1:5000\/[^,]+:f{40},127\.0\.0\.1:5001\/[^,]+:f{40}",push=true/);
  assert.equal(pod.initContainers.find((c) => c.name === 'push')!.env!.find((e: { name: string }) => e.name === 'TARGETS')!.value, 'zot-0:5000 zot-1:5000');
  // Cache immer an dieselbe Instanz, sonst findet der nächste Build ihn nur zufällig
  for (const flag of ['--export-cache', '--import-cache']) {
    assert.match(pod.containers[0].args[pod.containers[0].args.indexOf(flag) + 1], /ref=127\.0\.0\.1:5000\/[^,]+:buildcache,/);
  }
  // sonst gilt ein fertig hochgeladenes Image als fehlgeschlagener Build (11.12.2026)
  assert.match(pod.containers[0].args[pod.containers[0].args.indexOf('--export-cache') + 1], /,ignore-error=true$/);
});

test('Dockerfile-Pfade bleiben im Repo', () => {
  validateBuild({ type: 'dockerfile', file: 'Dockerfile', context: '.' });
  for (const bad of [{ file: '../x', context: '.' }, { file: '/etc/passwd', context: '.' }, { file: 'Dockerfile', context: 'a/../..' }, { file: 'Dockerfile', context: '.', target: '-x' }]) {
    assert.throws(() => validateBuild({ type: 'dockerfile', ...bad }), JSON.stringify(bad));
  }
});

test('Gestoppter Pod antwortet noch, bis Traefik ihn nicht mehr benutzt, aber nur wenn der neue schon läuft', () => {
  const lifecycle = (input: Parameters<typeof appManifests>[0], surge?: boolean) => (appManifests(input, 'f'.repeat(40), undefined, surge) as unknown as { kind: string; spec: any }[])
    .find((o) => o.kind === 'Deployment')!.spec.template.spec.containers[0].lifecycle;
  const waits = { preStop: { sleep: { seconds: 5 } } };
  assert.deepEqual(lifecycle(ok), waits);
  assert.deepEqual(lifecycle({ ...ok, replicas: 2 }), waits);
  // hier stoppt die alte Version zuerst, Warten hiesse nur länger offline
  assert.equal(lifecycle(ok, false), undefined);
  assert.equal(lifecycle({ ...ok, volume: { path: '/app/data', mib: 1024 } }), undefined);
});

test('Cluster-Modus: zwei Pods auf verschiedene Nodes verteilt, ohne Ordner', () => {
  const deployment = (o: unknown[]) => (o as { kind: string; spec: any }[]).find((x) => x.kind === 'Deployment')!.spec;
  const single = deployment(appManifests(ok, 'f'.repeat(40)));
  assert.equal(single.replicas, 1);
  const cluster = deployment(appManifests({ ...ok, replicas: 2 }, 'f'.repeat(40)));
  assert.equal(cluster.replicas, 2);
  const [spread] = cluster.template.spec.topologySpreadConstraints;
  assert.deepEqual([spread.topologyKey, spread.whenUnsatisfiable, spread.labelSelector.matchLabels], ['kubernetes.io/hostname', 'ScheduleAnyway', { 'shipli/project': 'blog' }]);
  validate({ ...ok, replicas: 2 });
  assert.throws(() => validate({ ...ok, replicas: 2, volume: { path: '/app/data', mib: 1024 } }), /Cluster/);
  validate({ ...ok, replicas: 3 });
  for (const bad of [0, 4, 1.5, NaN]) assert.throws(() => validate({ ...ok, replicas: bad }), /Kopien/);
});

test('Healthcheck: nur mit Pfad, mit der Adresse der App als Host; ohne zählt wie bisher der Port', () => {
  const spec = (health?: string) => (appManifests({ ...ok, health }, 'f'.repeat(40)) as unknown as { kind: string; spec: any }[]).find((o) => o.kind === 'Deployment')!.spec;
  const plain = spec();
  assert.deepEqual([plain.minReadySeconds, plain.template.spec.containers[0].readinessProbe], [undefined, { tcpSocket: { port: 3000 }, periodSeconds: 2 }]);
  const { minReadySeconds, template } = spec('/health');
  const { httpGet, tcpSocket } = template.spec.containers[0].readinessProbe;
  assert.deepEqual([minReadySeconds, tcpSocket, httpGet.path, httpGet.port, httpGet.httpHeaders], [10, undefined, '/health', 3000, [{ name: 'Host', value: hostOf('nino', 'blog') }]]);
});

test('Befehl vor dem Umschalten: gleich abgeschottet wie die App, ohne Ordner, einmal und mit Frist', () => {
  const input = { ...ok, env: { A: '1' }, volume: { path: '/app/data', mib: 256 }, database: { env: 'DATABASE_URL' }, health: '/health' };
  const app = (appManifests(input, 'f'.repeat(40)) as unknown as { kind: string; spec: any }[]).find((o) => o.kind === 'Deployment')!.spec.template;
  const job = commandJob(input, 'echo $(date) $$ "$A"', app, 'geheim');
  const pod = job.spec!.template.spec!;
  const [c] = pod.containers;
  assert.deepEqual([pod.hostUsers, pod.automountServiceAccountToken, pod.securityContext, c.securityContext, c.resources], [false, false, app.spec.securityContext, app.spec.containers[0].securityContext, app.spec.containers[0].resources]);
  assert.deepEqual([c.image, c.env, c.envFrom], [app.spec.containers[0].image, app.spec.containers[0].env, [{ secretRef: { name: 'geheim' } }]]);
  assert.deepEqual([pod.volumes, c.volumeMounts, c.readinessProbe, c.ports, pod.restartPolicy, job.spec!.backoffLimit], [undefined, undefined, undefined, undefined, 'Never', 0]);
  assert.ok(job.spec!.activeDeadlineSeconds && job.spec!.ttlSecondsAfterFinished);
  // Kubernetes macht aus $$ ein $, sonst ersetzte es $(NAME) selbst
  assert.equal(c.command!.at(-1)!.replaceAll('$$', () => '$'), 'echo $(date) $$ "$A"');
  assert.match(c.command![2], /^sleep \d+; /, 'sonst weist die NetworkPolicy die erste Verbindung zur Datenbank ab');
  for (const key of ['shipli/project', 'cnpg.io/cluster']) assert.equal(job.spec!.template.metadata!.labels![key], undefined);
});

test('Build-Log: reisst die Verbindung ab oder bleibt sie still, geht es an derselben Stelle weiter', async () => {
  const lines = ['Zeile 1\n', 'Zeile 2 mit ä\n', 'Zeile 3\n'];
  // wie der API-Server: jede Anfrage bekommt das Log von vorn
  const follow = async (answers: ((res: ServerResponse) => void)[], over = (n: number) => n >= answers.length) => {
    let n = 0;
    const server = createServer((_req, res) => { res.writeHead(200); answers[Math.min(n++, answers.length - 1)](res); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const kc = new KubeConfig();
    kc.loadFromOptions({
      clusters: [{ name: 'c', server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, skipTLSVerify: true }],
      users: [{ name: 'u' }], contexts: [{ name: 'x', cluster: 'c', user: 'u' }], currentContext: 'x',
    });
    let text = Buffer.alloc(0);
    const out = new Writable({ write(chunk, _enc, cb) { text = Buffer.concat([text, chunk]); cb(); } });
    try {
      await followLog((to) => new Log(kc).log('ns', 'pod', 'build', to, { follow: true }), async () => over(n), out, 2000, 5); // 200 ms überschritt ein ausgelasteter Rechner schon mit der ersten Antwort
    } finally {
      server.closeAllConnections();
      server.close();
    }
    return { text: text.toString(), n };
  };
  const whole = (res: ServerResponse) => void res.end(lines.join(''));
  const half = Buffer.from(lines.join('')).subarray(0, 21); // mitten im ä
  const cut = (res: ServerResponse) => void res.write(half, () => setTimeout(() => res.destroy(), 20));
  const still = (res: ServerResponse) => void res.write(lines[0]);

  assert.deepEqual(await follow([whole]), { text: lines.join(''), n: 1 });
  assert.deepEqual(await follow([cut, whole]), { text: lines.join(''), n: 2 });
  assert.deepEqual(await follow([still, cut, whole]), { text: lines.join(''), n: 3 });
  // Log sauber zu Ende, aber der Container läuft noch: nichts doppelt, nichts fehlt
  assert.deepEqual(await follow([(res) => void res.end(lines[0]), whole]), { text: lines.join(''), n: 2 });
  // Container fertig, sein Log nicht mehr zu bekommen: nicht ewig warten
  assert.deepEqual(await follow([cut], () => true), { text: half.toString(), n: 3 });
});

test('Build-Log: antwortet Kubernetes lange nicht, scheitert der Deploy, statt zu hängen', async () => {
  const none = async () => { throw new Error('API weg'); };
  await assert.rejects(followLog(none, none, new Writable(), 10, 5), /API weg/);
});

// wie client-node 2.0.2 sie wirft, gemessen: HTTP-Fehler haben einen code, Abbrüche sind ein TypeError mit cause
const http = (code: number) => Object.assign(new Error(`HTTP-Code: ${code}\nHeaders: {"x-kopf":"geheim"}`), { code });
const cut = () => new TypeError('fetch failed', { cause: new Error('other side closed') });

test('Warten: Aussetzer der Kubernetes-API überstehen, echte Fehler sofort melden', async () => {
  const wait = async (errors: Error[]) => {
    let asked = 0;
    const value = await waitFor('Rollout', 60_000, async () => { const err = errors[asked++]; if (err) throw err; return 'da'; }).catch((err) => err);
    return { asked, value };
  };
  const [http503, http429, lost, ...real] = await Promise.all([
    wait([http(503)]), wait([http(429)]), wait([cut()]),
    ...[new Error('Die App stürzt beim Start ab'), new TypeError('x is undefined'), http(403), http(404)].map(async (err) => ({ err, ...(await wait([err])) })),
  ]);
  for (const r of [http503, http429, lost]) assert.deepEqual(r, { asked: 2, value: 'da' });
  for (const r of real) assert.deepEqual([r.asked, r.value], [1, r.err]);
});

test('Warten: normal kurze Pausen, nach jedem Aussetzer der Kubernetes-API längere', async (t) => {
  const real = setTimeout;
  const pauses: number[] = [];
  // keine echte Zeit: jede Pause wird notiert und gleich beendet, die Frist einer stummen Abfrage (1 ms) auch
  t.mock.method(globalThis, 'setTimeout', (fn: () => void, ms: number) => { if (ms > 1) pauses.push(ms); return real(fn, 0); });
  const silent = new Promise<undefined>(() => {});
  const answers = [undefined, undefined, http(503), http(429), cut(), silent, undefined, 'da'];
  const value = await waitFor('Rollout', 60_000, async () => { const a = answers.shift(); if (a instanceof Error) throw a; return a; }, 1);
  assert.equal(value, 'da');
  assert.deepEqual(pauses, [500, 500, 2000, 2000, 2000, 2000, 500]);
});

test('Warten: bleibt die Kubernetes-API bis zur Frist weg oder stumm, sagt die Meldung das, ohne HTTP-Header', async () => {
  const gone = /^Error: Die Kubernetes-API war zu lange nicht erreichbar \(Rollout\)\. Versuch es in ein paar Minuten nochmals\.$/;
  const never = () => new Promise<undefined>(() => {});
  let back = 0, silent = 0;
  await Promise.all([
    assert.rejects(waitFor('Rollout', 100, async () => { throw http(503); }), gone),
    assert.rejects(waitFor('Rollout', 100, async () => { throw cut(); }), gone),
    assert.rejects(waitFor('Rollout', 100, never, 50), gone),
    // API wieder da, aber nicht fertig: daran lag es nicht
    assert.rejects(waitFor('Rollout', 2100, async () => { if (!back++) throw http(503); return undefined; }), /^Error: Zeitüberschreitung: Rollout$/),
    // eine stumme Anfrage hält die nächste nicht auf
    waitFor('Rollout', 60_000, () => (silent++ < 1 ? never() : Promise.resolve('da')), 50).then((v) => assert.equal(v, 'da')),
    assert.rejects(followLog(async () => { throw http(503); }, async () => { throw http(503); }, new Writable(), 10, 5), /^Error: Die Kubernetes-API war zu lange nicht erreichbar \(Build-Log\)/),
  ]);
});
