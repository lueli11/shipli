// Was einen Deploy absichert (src/deploy.ts): der Befehl vor dem Umschalten und der Weg zurück, wenn die neue Version nicht
// läuft. Ohne ihn bliebe die kaputte Version im Deployment stehen: die alte liefe zwar weiter, aber der nächste Neustart
// (Stoppen und Starten, geänderte Datenbank-Variable) brächte die kaputte hoch.
import { AppsV1Api, BatchV1Api, CoreV1Api, KubeConfig, KubernetesObjectApi, type KubernetesObject, type V1Deployment, type V1DeploymentSpec, type V1Job, type V1PodTemplateSpec } from '@kubernetes/client-node';
import { apply, containerState, copyLog, defaultPod, deleteIfExists, labels, namespaceOf, quotaShortfall, STEP, syncDatabase, waitFor, type DeployInput } from './deploy.ts';

export function validateHealthPath(v: string): void {
  if (v.length > 200 || !/^\/[!-~]*$/.test(v) || v.includes('#')) throw new Error(`Healthcheck "${v.slice(0, 100)}": ein Pfad mit / am Anfang, z. B. /health`);
}

export function validateCommand(v: string): void {
  if (v.length > 500 || !v.isWellFormed() || /[\x00-\x1f\x7f]/.test(v)) throw new Error('Befehl vor dem Umschalten: eine Zeile, höchstens 500 Zeichen');
}

// ---- Befehl vor dem Umschalten

const COMMAND_SECONDS = 600;
const COMMAND_LABEL = 'shipli/command'; // nicht shipli/project: der Service der App wählt seine Pods danach aus

/** Derselbe Pod wie die App (Image, Variablen, Grenzen, Abschottung), nur mit dem Befehl statt dem Start und ohne Ordner. */
export function commandJob(input: Pick<DeployInput, 'user' | 'project'>, command: string, template: V1PodTemplateSpec, secret: string): V1Job {
  const { containers: [app], volumes: _v, topologySpreadConstraints: _t, ...pod } = template.spec!;
  const { ports: _p, readinessProbe: _r, lifecycle: _l, volumeMounts: _m, ...container } = app;
  const meta = { labels: { ...labels(input.user), [COMMAND_LABEL]: input.project } };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    // Kubernetes hängt beim Job und beim Pod je fünf Zeichen an: so zählt der Pod zum Projekt (projectOfPod)
    metadata: { generateName: `${input.project}-r`, namespace: namespaceOf(input.user), ...meta },
    spec: {
      backoffLimit: 0, // eine halbe Migration nie von selbst wiederholen
      activeDeadlineSeconds: COMMAND_SECONDS,
      ttlSecondsAfterFinished: 600,
      template: {
        metadata: meta,
        spec: {
          ...pod,
          restartPolicy: 'Never',
          containers: [{
            ...container,
            envFrom: [{ secretRef: { name: secret } }],
            // die Shell aus dem Image des Users. $$ ist für Kubernetes ein $: sonst ersetzte es $(NAME) selbst
            // Die Pause: k3s lässt einen frischen Pod erst nach bis zu 0,4 s an die Datenbank (NetworkPolicy, gemessen in k3d am
            // 02.01.2027). Eine App startet dann neu, der Befehl läuft nur einmal
            command: ['/bin/sh', '-c', 'sleep 5; exec /bin/sh -c "$1"', 'sh', command.replaceAll('$', () => '$$')],
          }],
        },
      },
    },
  };
}

const ended = (job: V1Job, type: string) => job.status?.conditions?.find((c) => c.type === type && c.status === 'True');
const over = (job: V1Job) => !!ended(job, 'Complete') || !!ended(job, 'Failed');

/** Führt den Befehl einmal aus und wirft, wenn er nicht mit 0 endet. Der Namespace samt NetworkPolicy muss schon stehen. */
export async function runCommand(kc: KubeConfig, input: DeployInput, template: V1PodTemplateSpec, out: NodeJS.WritableStream): Promise<void> {
  const core = kc.makeApiClient(CoreV1Api);
  const batch = kc.makeApiClient(BatchV1Api);
  const namespace = namespaceOf(input.user);
  // fiel die Shipli-Replika beim letzten Deploy aus, läuft dessen Befehl noch bis zu seiner Frist: nie zwei Migrationen zugleich
  const busy = async () => !(await batch.listNamespacedJob({ namespace, labelSelector: `${COMMAND_LABEL}=${input.project}` })).items.every(over);
  if (await busy()) {
    out.write(`${STEP}Warten, bis der Befehl des letzten Deploys fertig ist\n`);
    await waitFor('Befehl des letzten Deploys', (COMMAND_SECONDS + 60) * 1000, async () => ((await busy()) ? undefined : true));
  }
  // vorher prüfen: sonst nimmt Kubernetes den Job an, und sein Pod kommt nie
  const quota = await core.readNamespacedResourceQuota({ name: 'shipli-default', namespace }).catch(() => undefined);
  const pod = defaultPod(input.user, input.limits);
  if (quotaShortfall(input.user, input.limits, quota?.status, pod)) {
    throw new Error(`Für den Befehl vor dem Umschalten ist in deiner Grenze kein Platz: er braucht kurz so viel wie eine Kopie der App (${parseInt(pod['limits.memory'])} MiB RAM). Stoppe etwas, oder frag den Admin nach mehr.`);
  }

  out.write(`${STEP}Befehl vor dem Umschalten: ${input.command}\n`);
  // eigenes Secret, das mit dem Job verschwindet, wie beim Build: die laufende App behält ihre Variablen
  const secret = (await core.createNamespacedSecret({ namespace, body: { metadata: { generateName: `${input.project}-r`, labels: labels(input.user) }, stringData: input.env ?? {} } })).metadata!.name!;
  const job = await batch.createNamespacedJob({ namespace, body: commandJob(input, input.command!, template, secret) }).catch(async (err) => {
    await core.deleteNamespacedSecret({ name: secret, namespace }).catch(() => {});
    throw err;
  });
  const name = job.metadata!.name!;
  await core.patchNamespacedSecret({ name: secret, namespace, body: [{ op: 'add', path: '/metadata/ownerReferences', value: [{ apiVersion: 'batch/v1', kind: 'Job', name, uid: job.metadata!.uid! }] }] });

  const readJob = () => batch.readNamespacedJob({ name, namespace });
  const readPod = async () => (await core.listNamespacedPod({ namespace, labelSelector: `job-name=${name}` })).items[0];
  // so lange, wie der Job lebt: gäbe Shipli vorher auf, liefe der Befehl später doch noch an, und der Deploy gälte schon als gescheitert
  const limit = (COMMAND_SECONDS + 120) * 1000;
  const started = await waitFor('Befehl vor dem Umschalten', limit, async () => {
    const p = await readPod();
    const s = p && containerState(p, 'app');
    return s?.running || s?.terminated ? p.metadata!.name! : over(await readJob()) ? '' : undefined;
  });
  if (started) {
    await copyLog(kc, namespace, started, 'app', async () => over(await readJob()) || !!containerState(await core.readNamespacedPod({ name: started, namespace }), 'app')?.terminated, out);
    out.write('\n');
  }
  const done = await waitFor('Befehl vor dem Umschalten', limit, async () => { const j = await readJob(); return over(j) ? j : undefined; });
  if (ended(done, 'Complete')) return;
  if (ended(done, 'Failed')?.reason === 'DeadlineExceeded') throw new Error(`Der Befehl vor dem Umschalten war nach ${COMMAND_SECONDS / 60} Minuten nicht fertig und wurde abgebrochen. Die neue Version geht nicht live.`);
  const last = await readPod();
  const end = last && containerState(last, 'app')?.terminated;
  if (!end) throw new Error('Der Befehl vor dem Umschalten wurde unterbrochen, zum Beispiel weil ein Server ausfiel. Die neue Version geht nicht live.');
  if (end.reason === 'StartError') throw new Error('Der Befehl vor dem Umschalten startet nicht, im Image fehlt /bin/sh. Die neue Version geht nicht live.');
  if (end.reason === 'OOMKilled') throw new Error(`Der Befehl vor dem Umschalten braucht mehr RAM als erlaubt (${parseInt(pod['limits.memory'])} MiB). Die neue Version geht nicht live.`);
  throw new Error(`Der Befehl vor dem Umschalten ist gescheitert (Exit-Code ${end.exitCode}), seine Ausgabe steht oben. Die neue Version geht nicht live.`);
}

// ---- Zurück auf die letzte gute Version

// Am Deployment, solange ein Rollout offen ist: welcher Deploy, und wie es davor aussah. Im Cluster statt im Speicher, damit
// auch die andere Replika zurückstellen kann. Geheimes steht nicht darin, Variablen kommen aus Secrets
const ROLLOUT = 'shipli/rollout';
const PREVIOUS = 'shipli/previous';

export const envSecretIn = (spec?: V1DeploymentSpec) => spec?.template.spec?.containers[0].envFrom?.[0]?.secretRef?.name;

/** Worauf es zurückgeht. image: das des letzten geglückten Deploys; ein älteres Shipli liess nach einem Fehler das kaputte stehen. */
export function previousSpec(before: V1Deployment, image: string): V1DeploymentSpec {
  const saved = before.metadata?.annotations?.[PREVIOUS];
  const spec: V1DeploymentSpec = structuredClone(saved ? JSON.parse(saved) : before.spec);
  spec.replicas = before.spec!.replicas;
  const app = spec.template.spec!.containers[0];
  // von vor dem 28.12.2026 ist nur der Commit bekannt, das Deployment nennt auch den Digest
  if (!app.image?.startsWith(image)) app.image = image;
  return spec;
}

export const openRollout = (deploy: number, previous: V1DeploymentSpec) => ({ labels: { [ROLLOUT]: String(deploy) }, annotations: { [PREVIOUS]: JSON.stringify(previous) } });
export const isOpen = (d: V1Deployment, deploy: number) => d.metadata?.labels?.[ROLLOUT] === String(deploy);

/** Die neue Version gilt. Wirft, wenn inzwischen jemand zurückgestellt hat (test), weil der Deploy als abgebrochen galt. */
export async function closeRollout(apps: AppsV1Api, user: string, project: string, deploy: number): Promise<void> {
  const label = `/metadata/labels/${ROLLOUT.replace('/', '~1')}`;
  await apps.patchNamespacedDeployment({
    name: project, namespace: namespaceOf(user),
    body: [{ op: 'test', path: label, value: String(deploy) }, { op: 'remove', path: label }, { op: 'remove', path: `/metadata/annotations/${PREVIOUS.replace('/', '~1')}` }],
  }).catch((err) => { throw (err as { code?: number }).code === 422 ? new Error('Der Deploy wurde inzwischen abgebrochen') : err; });
}

/**
 * Stellt die Version von vor diesem Deploy wieder her und gibt zurück, wie viele Kopien laufen sollen; undefined, wenn es
 * nichts zurückzustellen gibt. Kubernetes findet zur alten Vorlage das alte ReplicaSet: was davon noch läuft, läuft weiter.
 */
export async function undoRollout(kc: KubeConfig, user: string, project: string, deploy: number): Promise<number | undefined> {
  const apps = kc.makeApiClient(AppsV1Api);
  const objects = KubernetesObjectApi.makeApiClient(kc);
  const at = { name: project, namespace: namespaceOf(user) };
  for (let tries = 1; ; tries++) {
    let live = await apps.readNamespacedDeployment(at);
    if (!isOpen(live, deploy)) return undefined;
    const old = JSON.parse(live.metadata!.annotations![PREVIOUS]) as V1DeploymentSpec;
    // der letzte Klick auf „Stoppen“ oder „Starten“ gilt, wie in der Datenbank (lastClick in projects.ts)
    const replicas = live.spec!.replicas ?? 1;
    try {
      // sonst bleibt die Strategie dieses Deploys: war kein Platz für einen zweiten Pod, muss der kaputte auch jetzt zuerst weg
      if (old.template.spec!.volumes?.length) live = await recreate(apps, at);
      const spec = { ...old, replicas, strategy: live.spec!.strategy };
      // resourceVersion: nur, wenn seit dem Lesen niemand etwas geändert hat, zum Beispiel der nächste Deploy
      await apply(objects, { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { ...at, labels: labels(user, project), resourceVersion: live.metadata!.resourceVersion }, spec } as KubernetesObject);
      const broken = envSecretIn(live.spec);
      if (broken && broken !== envSecretIn(old)) await deleteIfExists(objects, 'v1', 'Secret', broken, at.namespace);
      return replicas;
    } catch (err) {
      if ((err as { code?: number }).code !== 409 || tries === 10) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}

/** rollingUpdate setzt Kubernetes als Standard, Server-Side Apply entfernt es dann nicht, und zusammen mit Recreate lehnt die API es ab (422). */
export const recreate = (apps: AppsV1Api, at: { name: string; namespace: string }) =>
  apps.patchNamespacedDeployment({ ...at, body: [{ op: 'replace', path: '/spec/strategy', value: { type: 'Recreate' } }] });

/** Nach einem gescheiterten Rollout; wirft nie, im Log soll der Grund des Scheiterns stehen. */
export async function goBack(kc: KubeConfig, input: DeployInput, deploy: number, out: NodeJS.WritableStream): Promise<void> {
  const { user, project } = input;
  try {
    const replicas = await undoRollout(kc, user, project, deploy);
    if (replicas === undefined) return;
    // die alte Vorlage kennt nur die Datenbank von damals
    await syncDatabase(input);
    if (!replicas) return void out.write(`${STEP}Zurück auf die bisherige Version, die App bleibt gestoppt\n`);
    out.write(`${STEP}Zurück auf die bisherige Version\n`);
    const apps = kc.makeApiClient(AppsV1Api);
    const back = await waitFor('', 120_000, async () => {
      const d = await apps.readNamespacedDeployment({ name: project, namespace: namespaceOf(user) });
      return d.status?.observedGeneration === d.metadata?.generation && (d.status?.availableReplicas ?? 0) >= replicas ? true : undefined;
    }).catch(() => false);
    out.write(back ? `${STEP}Die bisherige Version läuft\n` : `${STEP}Die bisherige Version ist noch nicht bereit, schau unter „Logs“ nach\n`);
  } catch (err) {
    console.warn(`Zurückstellen von ${user}/${project}: ${(err as Error).message}`);
    out.write(`${STEP}Die bisherige Version liess sich nicht zurückstellen, Shipli versucht es gleich nochmals\n`);
  }
}

/** Alle Deployments mit offenem Rollout, auch von Deploys, deren Replika nicht mehr lebt. */
export async function openRollouts(kc: KubeConfig): Promise<{ user: string; project: string; deploy: number }[]> {
  const { items } = await kc.makeApiClient(AppsV1Api).listDeploymentForAllNamespaces({ labelSelector: ROLLOUT });
  return items.map((d) => ({ user: d.metadata!.labels!['shipli/user'], project: d.metadata!.name!, deploy: Number(d.metadata!.labels![ROLLOUT]) }));
}
