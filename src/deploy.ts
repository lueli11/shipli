import { createHash, randomBytes } from 'node:crypto';
import { posix } from 'node:path';
import { Transform, Writable } from 'node:stream';
import {
  BatchV1Api,
  CoreV1Api,
  AppsV1Api,
  KubeConfig,
  KubernetesObjectApi,
  Log,
  PatchStrategy,
  type KubernetesObject,
  type V1Deployment,
  type V1Job,
  type V1Pod,
  type V1ResourceQuotaStatus,
} from '@kubernetes/client-node';
import { quotaManifests, type Limits } from './limits.ts';
import { validateEnvKey } from './env-file.ts';
import { parseQuantity } from './metrics.ts';
import { GATE_PORT, PUSH_GATE, readGateLog } from './push-gate.ts';
import { closeRollout, envSecretIn, goBack, isOpen, openRollout, previousSpec, recreate, runCommand } from './rollout.ts';
import { deadline } from './watch.ts';

export { validateEnvKey };

const registryPush = process.env.SHIPLI_REGISTRY_PUSH ?? process.env.SHIPLI_REGISTRY ?? 'k3d-shipli-registry:5000';
const config = {
  // BuildKit schiebt aus dem Pod (Service-Name), containerd holt über den NodePort; in k3d ist beides gleich
  registryPush,
  registryPull: process.env.SHIPLI_REGISTRY_PULL ?? registryPush,
  domain: process.env.SHIPLI_DOMAIN ?? '127.0.0.1.sslip.io',
  buildNamespace: 'shipli-builds',
  railpackVersion: 'v0.43.0',
  // alles, was Builds von aussen holen, per Prüfsumme: ein Tag kann jemand nachträglich austauschen. Beim Aktualisieren
  // Version und Prüfsumme zusammen ändern (die vom Index: docker buildx imagetools inspect <image>)
  railpackSha256: '248a8f60f36854aabed6124113631078a802de3461660855fc4de9c26065c1fb',
  railpackFrontend: 'ghcr.io/railwayapp/railpack-frontend:v0.43.0@sha256:355ef61fae6f2551103cd8b10c710cb07167dd353d561f15c69b8d7ac1c676cc',
  buildkitImage: 'moby/buildkit:v0.35.0-rootless@sha256:5987568f92dafbfb679879de59c1cd8d26597f5f6635c314e166164e2615870c',
  alpineImage: 'alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f',
  // dasselbe wie im Dockerfile, die Nodes haben es meist schon
  nodeImage: 'node:24.24.0-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f',
};

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/; // kein "--", damit "<projekt>--<user>" eindeutig bleibt
const REPO = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;
/** "owner/name" aus der Adresse, undefined wenn sie keine von GitHub ist. */
export const repoName = (repo: string) => repo.match(REPO)?.slice(1).join('/');
const PORT = 3000;
const BUILD_SECONDS = 900;
// Schritt-Zeilen von Shipli; die normale Log-Ansicht zeigt nur diese, Fehler und was vor einem Fehler kam
export const STEP = '▸ ';
export const FAIL = '✖ ';

export type DeployInput = {
  user: string;
  project: string;
  repo: string;
  sha?: string; // vom Webhook; sonst der aktuelle Stand des Branches
  branch?: string; // ohne: Standard-Branch
  digest?: string; // fertiges Image dieses Commits starten statt neu bauen (Zurückrollen, Neustart)
  restart?: string; // Neustart mit digest: eigener Wert pro Neustart, sonst liesse Kubernetes unveränderte Pods einfach laufen
  gitToken?: string; // Installation-Token der GitHub App, für private Repos
  env?: Record<string, string>;
  limits: Limits; // ResourceQuota und LimitRange des Namespace
  volume?: { path: string; mib: number }; // dauerhafter Ordner, sonst nur Wegwerf-Dateisystem
  replicas?: number; // 1 = einzeln (Standard), 2 oder 3 = Cluster: Pods auf verschiedenen Nodes
  rollout?: (apply: (replicas?: number) => Promise<void>) => Promise<void>; // ruft apply auf, mit 0, wenn die App inzwischen gestoppt wurde
  build?: Build; // ohne: Railpack
  health?: string; // Pfad, der mit 2xx oder 3xx antworten muss; ohne: nur der Port
  command?: string; // läuft nach dem Build einmal mit dem neuen Image, vor dem Umschalten
  beforeCommand?: (digest: string) => Promise<void>; // der Build ist fertig, der nächste darf anfangen
  previous?: { deploy: number; sha: string; digest: string | null }; // letzter geglückter Deploy, darauf geht es nach einem Fehler zurück; deploy: dieser hier
  uploadLimit?: number; // Bytes, die der Build noch nach zot schieben darf (registryRoom in limits.ts)
  onUpload?: (bytes: number) => void; // so viele hat er geschoben, auch wenn er scheitert
  beforeRollout?: () => Promise<Pick<DeployInput, 'database'>>; // die Datenbank von jetzt; wirft, wenn der Deploy inzwischen abgebrochen oder das Projekt gelöscht ist
  afterApply?: () => Promise<void>; // gleicht ab, was sich seit beforeRollout an der Datenbank geändert hat
  https?: boolean; // die Shipli-Adresse hat ein Zertifikat (src/app-https.ts)
  database?: { env: string | null }; // Postgres des Projekts (src/databases.ts); env: Variable mit der Verbindungs-URL
};

// wie bei Dokploy: Railpack erkennt alles selbst, Dockerfile mit Pfad, Kontext und optional Stage
export type Build = { type: 'railpack' } | { type: 'dockerfile'; file: string; context: string; target?: string };

const REPO_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function validateBuild(b: Build): void {
  if (b.type === 'railpack') return;
  for (const [what, v] of [['Dockerfile', b.file], ['Kontext', b.context]]) {
    if (v.length > 200 || !REPO_PATH.test(v) || v.split('/').includes('..')) throw new Error(`${what} "${v}": Pfad im Repo, z. B. Dockerfile oder apps/web`);
  }
  if (b.target && (b.target.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(b.target))) throw new Error(`Stage "${b.target}": nur Buchstaben, Ziffern, . _ -`);
}

/** Die Regeln von git check-ref-format --branch. Der Name kommt vom User und steht in einer URL an GitHub, nie in einer Shell. */
export function validateBranch(v: string): void {
  const bad = !v.isWellFormed() || Buffer.byteLength(v) > 244 // so viel nimmt GitHub an
    || /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\.$/.test(v) || v === '@' || v === 'HEAD' || v.startsWith('-')
    || v.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.lock'));
  if (bad) throw new Error(`Branch "${v.slice(0, 100)}": kein gültiger Name, z. B. main oder release/1.0`);
}

export function validateName(what: string, v: string): void {
  if (v.length > 20 || !NAME.test(v)) throw new Error(`${what} "${v}": nur a-z, 0-9 und einzelne Bindestriche, höchstens 20 Zeichen`);
  // so heissen die Services der Datenbank eines anderen Projekts (<projekt>-db-rw usw.)
  if (what === 'Projekt' && /-db-(rw|ro|r)$/.test(v)) throw new Error(`Projekt "${v}": darf nicht auf -db-rw, -db-ro oder -db-r enden`);
}

/** „Jass App“ → „jass-app“: aus dem Namen wird ein Teil der Adresse. */
export const toName = (v: string) => v.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

// Ordner über diesen Pfaden machen den Container kaputt; /app ist der Code aus dem Image
const SYSTEM_PATHS = ['/app', '/proc', '/sys', '/dev', '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/run', '/var/run', '/tmp'];

export function validateVolumePath(path: string): void {
  const parts = path.split('/').slice(1);
  if (path.length > 200 || !/^(\/[A-Za-z0-9._-]+)+$/.test(path) || parts.some((p) => p === '.' || p === '..')) {
    throw new Error(`Pfad "${path}": absolut, z. B. /app/data, nur Buchstaben, Ziffern, . _ -`);
  }
  const hit = SYSTEM_PATHS.find((s) => path === s || (s !== '/app' && path.startsWith(`${s}/`)));
  if (hit) throw new Error(`Pfad "${path}" geht nicht, ${hit === '/app' ? 'dort liegt der Code der App. Nimm z. B. /app/data' : `${hit} braucht der Container selbst`}`);
}

export function validateReplicas(n: number): void {
  if (![1, 2, 3].includes(n)) throw new Error('Kopien: 1, 2 oder 3');
}

export function validate({ user, project, repo, branch, env = {}, build, replicas = 1, volume }: Omit<DeployInput, 'limits'>): void {
  validateName('User', user);
  validateReplicas(replicas);
  if (replicas > 1 && volume) throw new Error('Ein dauerhafter Ordner hängt nur an einem Pod, im Cluster-Modus geht das nicht');
  validateName('Projekt', project);
  if (repo.length > 200 || !REPO.test(repo)) throw new Error(`Repo "${repo}": nur https://github.com/<owner>/<repo>`);
  if (branch !== undefined) validateBranch(branch);
  Object.keys(env).forEach(validateEnvKey);
  if (build) validateBuild(build);
}

export const namespaceOf = (user: string) => `shipli-u-${user}`;
export const hostOf = (user: string, project: string) => `${project}--${user}.${config.domain}`;
// SHIPLI_HIDE_APP_URL: die Shipli-Adressen sind von aussen nicht erreichbar (z. B. Heim-IP versteckt); Routen bleiben, nur die Anzeige fällt weg
export const hideAppUrl = () => !!process.env.SHIPLI_HIDE_APP_URL;
const imageOf = (registry: string, user: string, project: string, sha: string) => `${registry}/${user}/${project}:${sha}`;
const cacheOf = (registry: string, user: string, project: string) => `${registry}/${user}/${project}:buildcache`;
// pro Inhalt ein eigenes: nach einem gescheiterten Deploy startet die alte Version so auch mit ihren alten Variablen neu
const envSecretOf = (project: string, env: Record<string, string>) => `${project}-env-${envHash(env).slice(0, 10)}`;
export const volumeOf = (project: string) => `${project}-data`;
export const dbOf = (project: string) => `${project}-db`;
// doppelter Bindestrich: kein Projekt kann so heissen (validateName)
export const httpsOf = (project: string) => `${project}--https`;

/** Container-Variablen der App; die Datenbank-URL kommt aus dem Secret von CloudNativePG, Shipli kopiert sie nirgends hin. */
export const appEnv = (project: string, dbEnv?: string | null) => [
  { name: 'PORT', value: String(PORT) },
  ...(dbEnv ? [{ name: dbEnv, valueFrom: { secretKeyRef: { name: `${dbOf(project)}-app`, key: 'uri' } } }] : []),
];
export const envHash = (env: Record<string, string>) =>
  createHash('sha256').update(JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))).digest('hex');

export const labels = (user: string, project?: string) => ({
  'app.kubernetes.io/managed-by': 'shipli',
  'shipli/user': user,
  ...(project && { 'shipli/project': project }),
});

// Nur hier gibt es den Git-Token, und hier läuft nichts aus dem Repo
const CLONE = `
apk add --no-cache git >/dev/null
git init -q /work/src && cd /work/src
if [ -n "\${SHIPLI_GIT_TOKEN:-}" ]; then
  git config http.extraHeader "Authorization: Basic $(printf 'x-access-token:%s' "$SHIPLI_GIT_TOKEN" | base64 | tr -d '\\n')"
fi
git fetch -q --depth 1 "$REPO" "$SHA" && git checkout -q FETCH_HEAD
# .git enthält Zeitstempel (und den Token) und würde sonst bei jedem Build den Cache für "copy /app" brechen
rm -rf .git
if [ -n "$SHIPLI_DOCKERFILE" ] && [ ! -f "$SHIPLI_DOCKERFILE" ]; then
  echo "✖ $SHIPLI_DOCKERFILE gibt es im Repo nicht"; exit 1
fi
`;

const PREPARE = `
apk add --no-cache curl >/dev/null
# shortcut: nur x86_64, für arm64-Nodes die Architektur aus uname ableiten
curl -fsSL -o /tmp/railpack.tar.gz "https://github.com/railwayapp/railpack/releases/download/$RAILPACK_VERSION/railpack-$RAILPACK_VERSION-x86_64-unknown-linux-musl.tar.gz"
echo "$RAILPACK_SHA256  /tmp/railpack.tar.gz" | sha256sum -c -s
tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack
mkdir -p /work/plan
set --
for k in $SHIPLI_ENV_KEYS; do set -- "$@" --env "$k=$(printenv "$k")"; done
railpack prepare /work/src --plan-out /work/plan/railpack-plan.json "$@"
`;

export function buildJob(input: DeployInput, sha: string, secrets: { env: string; git?: string }, registries = [config.registryPush]) {
  const { user, project, repo, env = {}, build = { type: 'railpack' } } = input;
  const keys = Object.keys(env).sort();
  const docker = build.type === 'dockerfile' ? build : undefined;
  const frontend = docker
    ? [
      '--frontend=dockerfile.v0',
      '--local', `context=${posix.join('/work/src', docker.context)}`,
      '--local', `dockerfile=${posix.join('/work/src', posix.dirname(docker.file))}`,
      '--opt', `filename=${posix.basename(docker.file)}`,
      ...(docker.target ? ['--opt', `target=${docker.target}`] : []),
    ]
    : [
      '--frontend=gateway.v0',
      '--opt', `source=${config.railpackFrontend}`,
      '--local', 'context=/work/src',
      '--local', 'dockerfile=/work/plan',
    ];
  const envFrom = [{ secretRef: { name: secrets.env } }];
  // BuildKit spricht mit dem Wächter im selben Pod statt mit zot (src/push-gate.ts)
  const gates = registries.map((_, i) => `127.0.0.1:${GATE_PORT + i}`);
  const prepareResources = { requests: { cpu: '100m', memory: '128Mi', 'ephemeral-storage': '1Gi' }, limits: { cpu: '1', memory: '512Mi', 'ephemeral-storage': '2Gi' } };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: secrets.env, namespace: config.buildNamespace, labels: labels(user, project) },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: BUILD_SECONDS,
      ttlSecondsAfterFinished: 3600,
      template: {
        metadata: { labels: labels(user, project) },
        spec: {
          restartPolicy: 'Never',
          automountServiceAccountToken: false,
          // eigener User-Namespace: Builds laufen mit seccomp Unconfined, ein Kernel-Exploit wäre sonst root auf der Node
          hostUsers: false,
          volumes: [
            { name: 'work', emptyDir: { sizeLimit: '2Gi' } },
            // das rootless-Image vergibt IDs ab 100000, im User-Namespace des Pods gibt es nur 0–65535 (deploy/shipli.yaml)
            { name: 'ids', configMap: { name: 'buildkit-ids' } },
            { name: 'buildkit', emptyDir: { sizeLimit: '10Gi' } },
            // zot-Konto des Users (scripts/zot-sync.ts), darf nur <user>/** schreiben; nur für den Wächter
            { name: 'zot', secret: { secretName: `zot-push-${user}`, items: [{ key: '.dockerconfigjson', path: 'config.json' }] } },
          ],
          // Werte nur als Env, nie ins Skript eingesetzt: keine Shell-Injection über Repo-URL oder Variablen
          initContainers: [
            {
              name: 'clone',
              image: config.alpineImage,
              command: ['sh', '-euc', CLONE],
              resources: prepareResources,
              env: [
                { name: 'REPO', value: repo },
                { name: 'SHA', value: sha },
                { name: 'SHIPLI_DOCKERFILE', value: docker?.file ?? '' },
                ...(secrets.git ? [{ name: 'SHIPLI_GIT_TOKEN', valueFrom: { secretKeyRef: { name: secrets.git, key: 'token' } } }] : []),
              ],
              volumeMounts: [{ name: 'work', mountPath: '/work' }],
            },
            ...(docker ? [] : [{
              name: 'prepare',
              image: config.alpineImage,
              command: ['sh', '-euc', PREPARE],
              resources: prepareResources,
              envFrom,
              env: [
                { name: 'RAILPACK_VERSION', value: config.railpackVersion },
                { name: 'RAILPACK_SHA256', value: config.railpackSha256 },
                { name: 'SHIPLI_ENV_KEYS', value: keys.join(' ') },
              ],
              volumeMounts: [{ name: 'work', mountPath: '/work' }],
            }]),
            {
              name: 'push',
              // läuft neben dem Build weiter und endet mit ihm
              restartPolicy: 'Always',
              image: config.nodeImage,
              command: ['node', '-e', PUSH_GATE],
              env: [
                { name: 'TARGETS', value: registries.join(' ') },
                { name: 'REPO', value: `${user}/${project}` },
                { name: 'SHA', value: sha },
                { name: 'LIMIT', value: String(input.uploadLimit ?? input.limits.storage_limit * 2 ** 20) },
              ],
              startupProbe: {
                exec: { command: ['node', '-e', `require('node:net').connect(${GATE_PORT}, '127.0.0.1', () => process.exit(0)).on('error', () => process.exit(1))`] },
                periodSeconds: 1, timeoutSeconds: 5, failureThreshold: 60,
              },
              resources: { requests: { cpu: '50m', memory: '64Mi', 'ephemeral-storage': '16Mi' }, limits: { cpu: '1', memory: '256Mi', 'ephemeral-storage': '64Mi' } },
              securityContext: { runAsUser: 1000, runAsGroup: 1000, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } },
              volumeMounts: [{ name: 'zot', mountPath: '/zot', readOnly: true }],
            },
          ],
          containers: [{
            name: 'build',
            image: config.buildkitImage,
            // Shipli liest den Digest aus der Termination-Message, damit ein überschriebener Tag keine laufende App
            // austauscht; buildctl schreibt atomar über eine Temp-Datei, das geht in /dev nicht
            // Dockerfile: Variablen zusätzlich als Build-Argumente (ARG), wie bei Dokploy; die Werte erst hier aus der
            // Umgebung lesen, damit sie nicht im Job-Spec stehen
            // eine Minute vor der Frist des Jobs selbst aufhören: danach löscht Kubernetes den Pod samt dem Log des Wächters,
            // und was der Build hochgeladen hat, zählte nicht
            command: ['sh', '-c', 'for k in $SHIPLI_BUILD_ARGS; do set -- "$@" --opt "build-arg:$k=$(printenv "$k")"; done; timeout $((SHIPLI_BUILD_END - $(date +%s))) buildctl-daemonless.sh "$@" --metadata-file /tmp/meta.json && cat /tmp/meta.json > /dev/termination-log', 'sh'],
            args: [
              'build',
              ...frontend,
              ...keys.flatMap((k) => ['--secret', `id=${k},env=${k}`]),
              // ohne Hash baut Railpack bei geänderten Werten nicht neu
              ...(keys.length && !docker ? ['--opt', `build-arg:secrets-hash=${envHash(env)}`] : []),
              // shortcut: registry.insecure erlaubt HTTP, nötig für zot ohne TLS; mit TLS-zot entfernen
              // mehrere Namen in Anführungszeichen (CSV), dasselbe Image an jede Registry-Instanz
              '--output', `type=image,"name=${gates.map((r) => imageOf(r, user, project, sha)).join(',')}",push=true,registry.insecure=true`,
              // BuildKit-State ist ein emptyDir, also Cache pro Projekt in zot; mode=max behält auch die Zwischenschritte (yarn install)
              // Cache nur an die erste erreichbare Instanz: der Abgleich nimmt buildcache aus (src/zot-sync.ts), über den
              // Service zot landete er zufällig mal hier, mal dort, und jeder zweite Build fand ihn nicht
              // ignore-error: bricht nur der Cache-Upload ab, ist das Image trotzdem da und der Deploy gültig
              '--export-cache', `type=registry,ref=${cacheOf(gates[0], user, project)},mode=max,registry.insecure=true,ignore-error=true`,
              '--import-cache', `type=registry,ref=${cacheOf(gates[0], user, project)},registry.insecure=true`,
            ],
            // Platte: beide Volumes (12Gi) zählen mit, dazu 2Gi für den Container selbst; ohne Limit schriebe ein Build
            // neben den Volumes die Node voll, samt den Daten der anderen
            resources: { requests: { cpu: '500m', memory: '1Gi', 'ephemeral-storage': '1Gi' }, limits: { cpu: '2', memory: '3Gi', 'ephemeral-storage': '14Gi' } },
            // der Git-Token bleibt draussen: ohne Prozess-Sandbox könnten Build-Schritte die Umgebung von buildkitd lesen
            envFrom,
            env: [{ name: 'BUILDKITD_FLAGS', value: '--oci-worker-no-process-sandbox' }, { name: 'SHIPLI_BUILD_ARGS', value: docker ? keys.join(' ') : '' },
              { name: 'SHIPLI_BUILD_END', value: String(Math.floor(Date.now() / 1000) + BUILD_SECONDS - 60) }],
            // rootless BuildKit braucht Unconfined, deshalb laufen Builds im eigenen Namespace statt beim User
            securityContext: {
              runAsUser: 1000,
              runAsGroup: 1000,
              seccompProfile: { type: 'Unconfined' },
              appArmorProfile: { type: 'Unconfined' },
            },
            volumeMounts: [
              { name: 'work', mountPath: '/work', readOnly: true },
              { name: 'buildkit', mountPath: '/home/user/.local/share/buildkit' },
              { name: 'ids', mountPath: '/etc/subuid', subPath: 'subuid', readOnly: true },
              { name: 'ids', mountPath: '/etc/subgid', subPath: 'subgid', readOnly: true },
            ],
          }],
        },
      },
    },
  };
}

// Apps eines Users erreichen sich gegenseitig, aber nichts im Cluster oder im LAN ausser DNS
const PRIVATE_NETS = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', '169.254.0.0/16'];

/** Namespace des Users samt Grenzen; Shipli legt ihn bei jedem Deploy und jeder Domain neu an (Server-Side Apply). */
export function namespaceManifests(user: string, limits: Limits): KubernetesObject[] {
  const namespace = namespaceOf(user);
  const meta = { name: 'shipli-default', namespace, labels: labels(user) };
  return [
    {
      apiVersion: 'v1',
      kind: 'Namespace',
      // die Admission-Policy shipli-nur-eigene-namespaces lässt Shipli nur Namespaces mit restricted anlegen
      metadata: { name: namespace, labels: { ...labels(user), 'pod-security.kubernetes.io/enforce': 'restricted', 'pod-security.kubernetes.io/enforce-version': 'latest' } },
    },
    {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: meta,
      spec: {
        podSelector: {},
        policyTypes: ['Ingress', 'Egress'],
        // _from: so heisst das Feld bei client-node; "from" fiele still weg und liesse jede Herkunft zu
        ingress: [
          { _from: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } } }] },
          { _from: [{ podSelector: {} }] },
        ],
        egress: [
          { to: [{ ipBlock: { cidr: '0.0.0.0/0', except: PRIVATE_NETS } }] },
          { to: [{ podSelector: {} }] },
          {
            to: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } } }],
            ports: [{ protocol: 'UDP', port: 53 }, { protocol: 'TCP', port: 53 }],
          },
        ],
      },
    },
    // Grenzen pro User aus der DB (Phase 4.5), der Admin ändert sie unter /admin
    ...quotaManifests(user, limits),
  ] as KubernetesObject[];
}

/** Passt während des Rollouts ein zweiter Pod in die Quota? Rechnet mit den Standardwerten der LimitRange. */
export function surgeFits(user: string, limits: Limits, status?: V1ResourceQuotaStatus): boolean {
  return !quotaShortfall(user, limits, status, defaultPod(user, limits));
}

/** Was ein Pod ohne eigene Angaben bekommt (Standardwerte der LimitRange), als Quota-Schlüssel. */
export function defaultPod(user: string, limits: Limits): Record<string, string> {
  const range = quotaManifests(user, limits)[1] as unknown as { spec: { limits: Record<string, Record<string, string>>[] } };
  const { defaultRequest, _default } = range.spec.limits[0];
  return { 'requests.cpu': defaultRequest.cpu, 'limits.cpu': _default.cpu, 'limits.memory': _default.memory, 'limits.ephemeral-storage': _default['ephemeral-storage'], pods: '1' };
}

/** Erster Quota-Schlüssel, der für need nicht mehr reicht, samt freiem Rest (in der Einheit von parseQuantity). */
export function quotaShortfall(user: string, limits: Limits, status: V1ResourceQuotaStatus | undefined, need: Record<string, string>): { key: string; free: number } | undefined {
  const quota = quotaManifests(user, limits)[0] as unknown as { spec: { hard: Record<string, string> } };
  for (const [key, hard] of Object.entries(quota.spec.hard)) {
    const cpu = key.endsWith('cpu');
    const free = parseQuantity(hard, cpu) - parseQuantity(status?.used?.[key], cpu);
    if (parseQuantity(need[key], cpu) > free) return { key, free };
  }
  return undefined;
}

export function appManifests(input: DeployInput, sha: string, digest?: string, surge = true): KubernetesObject[] {
  const { user, project, env = {} } = input;
  const namespace = namespaceOf(user);
  const meta = { name: project, namespace, labels: labels(user, project) };
  const selector = { 'shipli/project': project };
  const { volume, replicas = 1 } = input;
  return [
    ...namespaceManifests(user, input.limits),
    { apiVersion: 'v1', kind: 'Secret', metadata: { ...meta, name: envSecretOf(project, env) }, type: 'Opaque', stringData: env },
    // ohne storageClassName nimmt Kubernetes die Standardklasse: im Cluster longhorn mit 3 Replikas, in k3d local-path
    ...(volume ? [{
      apiVersion: 'v1',
      kind: 'PersistentVolumeClaim',
      metadata: { ...meta, name: volumeOf(project) },
      spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: `${volume.mib}Mi` } } },
    }] : []),
    {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: meta,
      spec: {
        replicas,
        // wer gleich nach dem Start noch abstürzt, gilt nicht als gesund
        ...(input.health && { minReadySeconds: 10 }),
        // ohne Platz für einen zweiten Pod erst den alten stoppen (kurz offline), sonst bricht jeder Redeploy an der Quota ab
        // Ordner hängt nur an einem Pod (RWO): erst den alten ganz stoppen, sonst wartet der neue auf einem anderen Node ewig darauf
        strategy: volume ? { type: 'Recreate' }
          : { type: 'RollingUpdate', rollingUpdate: surge ? { maxSurge: 1, maxUnavailable: 0 } : { maxSurge: 0, maxUnavailable: 1 } },
        selector: { matchLabels: selector },
        template: {
          // geänderte Variablen sollen auch ohne neuen Commit einen Neustart auslösen
          metadata: { labels: labels(user, project), annotations: { 'shipli/env-hash': envHash(env), ...(input.restart && { 'shipli/restart': input.restart }) } },
          spec: {
            automountServiceAccountToken: false,
            // Railpack-Images laufen als root und Apps schreiben in /app (z. B. jass-app nach /app/data). Mit eigenem
            // User-Namespace ist root im Container auf dem Host eine unprivilegierte UID, das lässt PSA restricted zu
            hostUsers: false,
            // fsGroup: Kubelet gibt den Ordner dieser Gruppe, sonst schreibt ein Image mit USER (z. B. node) nicht hinein
            securityContext: { seccompProfile: { type: 'RuntimeDefault' }, fsGroup: 1000 },
            // fällt ein Node aus, nach 30 s statt 5 min auf einem anderen starten (Longhorn hängt den Ordner dann um)
            tolerations: ['not-ready', 'unreachable'].map((t) => ({ key: `node.kubernetes.io/${t}`, operator: 'Exists', effect: 'NoExecute', tolerationSeconds: 30 })),
            // ScheduleAnyway: mit DoNotSchedule fände der Ersatz-Pod keinen Platz, solange ein Node ausgefallen ist (oder es nur einen gibt)
            // auch bei einer Kopie: so ändert setReplicas nur die Anzahl, und laufende Pods bleiben
            topologySpreadConstraints: [{ maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: selector } }],
            ...(volume && { volumes: [{ name: 'data', persistentVolumeClaim: { claimName: volumeOf(project) } }] }),
            containers: [{
              name: 'app',
              image: imageOf(config.registryPull, user, project, sha) + (digest ? `@${digest}` : ''),
              envFrom: [{ secretRef: { name: envSecretOf(project, env) } }],
              env: appEnv(project, input.database?.env),
              ports: [{ containerPort: PORT }],
              // läuft auch nach dem Deploy weiter: eine kranke Kopie bekommt nach 30 s keine Anfragen mehr. Host wie von aussen,
              // mit der Pod-IP lehnen viele Frameworks ab
              readinessProbe: input.health
                ? { httpGet: { path: input.health, port: PORT, httpHeaders: [{ name: 'Host', value: hostOf(user, project) }] }, periodSeconds: 5, timeoutSeconds: 5, failureThreshold: 6 }
                : { tcpSocket: { port: PORT }, periodSeconds: 2 },
              // Traefik schickt dem alten Pod noch 1 bis 2 s Anfragen; ist er schon weg, hängen sie (gemessen 31.12.2026).
              // Nur wenn der neue zuerst startet: sonst wäre die App bloss so viel länger offline
              ...(!volume && surge && { lifecycle: { preStop: { sleep: { seconds: 5 } } } }),
              securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
              ...(volume && { volumeMounts: [{ name: 'data', mountPath: volume.path }] }),
            }],
          },
        },
      },
    },
    { apiVersion: 'v1', kind: 'Service', metadata: meta, spec: { selector, ports: [{ port: 80, targetPort: PORT }] } },
    {
      apiVersion: 'traefik.io/v1alpha1',
      kind: 'IngressRoute',
      metadata: meta,
      spec: {
        entryPoints: ['web'],
        routes: [{ match: `Host(\`${hostOf(user, project)}\`)`, kind: 'Rule', services: [{ name: project, port: 80 }] }],
      },
    },
  ] as KubernetesObject[];
}

function fetchRepo(repo: string, path: string, accept: string, token?: string): Promise<Response> {
  const [, owner, name] = repo.match(REPO)!;
  return fetch(`https://api.github.com/repos/${owner}/${name}${path}`, {
    headers: { Accept: accept, 'User-Agent': 'shipli', ...(token && { Authorization: `Bearer ${token}` }) },
    signal: AbortSignal.timeout(15_000),
  });
}

/** Wie der Standard-Branch jetzt heisst, nur zum Anzeigen; undefined, wenn GitHub ihn nicht nennt. */
export async function defaultBranch(repo: string, token?: string): Promise<string | undefined> {
  try {
    const res = await fetchRepo(repo, '', 'application/vnd.github+json', token);
    return res.ok ? (await res.json() as { default_branch?: string }).default_branch : undefined;
  } catch {
    return undefined;
  }
}

/** Neuester Commit des Branches, ohne branch der des Standard-Branches. */
export async function headSha(repo: string, branch?: string, token?: string): Promise<string> {
  // heads/ davor: sonst gewänne ein gleichnamiger Tag. Ganz kodiert: bei release/status wäre /status sonst eine andere Adresse
  const res = await fetchRepo(repo, `/commits/${branch === undefined ? 'HEAD' : encodeURIComponent(`heads/${branch}`)}`, 'application/vnd.github.sha', token);
  const sha = (await res.text()).trim();
  // 404 heisst: das Repo fehlt oder ist privat
  if (branch !== undefined && res.status === 422) throw new Error(`Branch "${branch}" gibt es in ${repo.replace('https://github.com/', '')} nicht. Unter „Build“ einen anderen wählen.`);
  if (!res.ok || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Repo ${repo} nicht gefunden (privat? dann GitHub verbinden)`);
  return sha;
}

/** Macht aus "exceeded quota: shipli-default, requested: limits.memory=512Mi, used: …" einen Satz für den User. */
export function quotaMessage(message: string): string {
  if (!message.includes('exceeded quota')) return `App startet nicht: ${message}`;
  const what = message.match(/requested: (.*?), used:/)?.[1] ?? message;
  return `Deine Grenze ist erreicht, die App bekommt keinen Platz (verlangt: ${what}). Unter „Nutzung“ siehst du, was belegt ist; der Admin kann die Grenze erhöhen.`;
}

/** Satz für eine App, die beim Start abstürzt; bei OOMKilled reicht der RAM der Grenze nicht. */
export function crashMessage(t: { reason?: string; exitCode?: number } | undefined, limits: Limits): string {
  if (t?.reason === 'OOMKilled') return `Die App braucht mehr RAM als erlaubt und wurde beendet (höchstens ${Math.min(512, limits.memory_limit)} MiB pro App). Speicherbedarf senken oder den Admin um mehr RAM bitten.`;
  return `Die App stürzt beim Start ab${t?.exitCode !== undefined ? ` (Exit-Code ${t.exitCode})` : ''}. Im Log der App steht, warum.`;
}

/**
 * Belegter Platz eines Users in zot, von der volleren Instanz. Gemessen auf der Platte, zählt also auch alte Images,
 * Build-Cache und abgebrochene Uploads. undefined: keine Instanz liefert die Zahl (zot ohne Metriken, z. B. k3d).
 */
export async function registryBytes(user: string): Promise<number | undefined> {
  const auth = process.env.SHIPLI_REGISTRY_READ_AUTH;
  const hosts = (process.env.SHIPLI_REGISTRY_INSTANCES ?? '').split(/\s+/).filter(Boolean);
  const sizes = await Promise.all(hosts.map(async (host) => {
    const res = await fetch(`http://${host}/metrics`, { headers: auth ? { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {}, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return void console.warn(`Platz in zot: ${host} antwortet ${res.status}`);
    const lines = [...(await res.text()).matchAll(/^zot_repo_storage_bytes\{repo="([^"/]+)\/[^"]*"\} (\S+)$/gm)];
    return lines.length ? lines.reduce((n, [, owner, bytes]) => n + (owner === user ? Number(bytes) : 0), 0) : undefined;
  }).map((p) => p.catch((err) => void console.warn(`Platz in zot: ${(err as Error).message}`))));
  const known = sizes.filter((n) => n !== undefined);
  return known.length ? Math.max(...known) : undefined;
}

function fetchManifest(user: string, project: string, ref: string, method = 'GET'): Promise<Response> {
  const base = process.env.SHIPLI_REGISTRY_API ?? `http://${config.registryPush}`;
  const auth = process.env.SHIPLI_REGISTRY_READ_AUTH; // "user:passwort", nur Leserecht
  return fetch(`${base}/v2/${user}/${project}/manifests/${ref}`, {
    method,
    headers: {
      Accept: 'application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json',
      ...(auth && { Authorization: `Basic ${Buffer.from(auth).toString('base64')}` }),
    },
    signal: AbortSignal.timeout(10_000),
  });
}

/**
 * Liegt dieses Image noch in zot, und zwar unter dem Tag seines Commits? Wurde derselbe Commit später neu gebaut, zeigt
 * der Tag auf das neue Image, und das alte räumt zot irgendwann weg, auch unter einer laufenden App.
 */
export async function hasImage(user: string, project: string, sha: string, digest: string): Promise<boolean> {
  const res = await fetchManifest(user, project, sha, 'HEAD');
  if (!res.ok && res.status !== 404) throw new Error(`zot antwortet ${res.status} für ${user}/${project}:${sha}`);
  return res.ok && res.headers.get('docker-content-digest') === digest;
}

/** Grösse eines Images in zot (komprimiert): Layer plus Config, bei einem Index die Summe aller Manifeste. Gemeinsame Basis-Layer zählen pro Projekt. */
export async function imageBytes(user: string, project: string, sha: string): Promise<number> {
  const get = async (ref: string) => {
    const res = await fetchManifest(user, project, ref);
    if (!res.ok) throw new Error(`zot antwortet ${res.status} für ${user}/${project}:${ref}`);
    return res.json() as Promise<{ manifests?: { digest: string }[]; layers?: { size: number }[]; config?: { size: number } }>;
  };
  const sizeOf = (m: { layers?: { size: number }[]; config?: { size: number } }) =>
    [...(m.layers ?? []), ...(m.config ? [m.config] : [])].reduce((n, { size }) => {
      // das Manifest schreibt der Build des Users, zot nimmt auch negative Grössen an
      if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Ungültige Grösse im Manifest von ${user}/${project}:${sha}`);
      return n + size;
    }, 0);
  const top = await get(sha);
  if (!top.manifests) return sizeOf(top);
  let total = 0;
  if (top.manifests.length > 50) throw new Error(`Zu viele Einträge im Index von ${user}/${project}:${sha}`);
  // den Index schiebt der Build des Users, ein präparierter Digest wiche sonst im Pfad auf fremde Repos aus
  for (const m of top.manifests) {
    if (!DIGEST.test(m.digest)) throw new Error(`Ungültiger Digest im Index von ${user}/${project}:${sha}`);
    total += sizeOf(await get(m.digest));
  }
  return total;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Kubernetes-API kurz weg oder überlastet? Bricht die Verbindung ab, wirft client-node einen TypeError mit cause, ohne code. */
function isOutage(err: unknown): boolean {
  const { code, cause } = err as { code?: number; cause?: unknown };
  return code === 429 || code! >= 500 || (err instanceof TypeError && !!cause);
}

/** Meldung für den User; was die API sagte, samt HTTP-Headern, nur ins Log des Servers. */
function outageError(what: string, err: unknown): Error {
  console.warn(`${what}: ${(err as Error).message}`);
  return new Error(`Die Kubernetes-API war zu lange nicht erreichbar (${what}). Versuch es in ein paar Minuten nochmals.`);
}

/**
 * Fragt, bis check etwas liefert. Setzt die Kubernetes-API aus, fragt es bis zur Frist weiter, jeder andere Fehler bricht
 * sofort ab. check läuft also mehrmals und darf nur lesen oder etwas tun, was wiederholt nichts ändert.
 */
export async function waitFor<T>(what: string, timeoutMs: number, check: () => Promise<T | undefined>, answerMs = 30_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let outage: unknown;
  while (Date.now() < end) {
    try {
      // eine stumme Verbindung gibt client-node erst nach 5 min auf, länger als die meisten Fristen
      const v = await deadline(check(), answerMs);
      if (v !== undefined) return v;
      outage = undefined;
    } catch (err) {
      if (!isOutage(err)) throw err;
      outage = err;
    }
    await sleep(outage ? 2000 : 500); // eine API, die gerade strauchelt, nicht noch mehr belasten
  }
  throw outage ? outageError(what, outage) : new Error(`Zeitüberschreitung: ${what}`);
}

export const containerState = (pod: V1Pod, name: string) =>
  [...(pod.status?.initContainerStatuses ?? []), ...(pod.status?.containerStatuses ?? [])].find((c) => c.name === name)?.state;

export const apply = (objects: KubernetesObjectApi, obj: KubernetesObject) =>
  objects.patch(obj, undefined, undefined, 'shipli', true, PatchStrategy.ServerSideApply);

const LOG_HEAD = 2 ** 20;
const LOG_TAIL = 2 ** 18;

/**
 * Log eines Build-Containers: der Anfang (1 MiB) sofort, vom Rest nur das Ende (256 KiB), dort steht die Ursache eines
 * Fehlers. Das Log schreibt der Code im Repo, ohne Grenze füllte er den Speicher und die Datenbank von Shipli.
 */
function clipLog(): Transform {
  let room = LOG_HEAD;
  let dropped = 0;
  let tail: Buffer[] = [];
  let size = 0; // von tail
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      const head = chunk.subarray(0, room);
      room -= head.length;
      if (head.length < chunk.length) tail.push(chunk.subarray(head.length));
      size += chunk.length - head.length;
      // erst ab dem Doppelten zusammenfügen und kürzen, sonst kopiert jedes Stück das ganze Ende
      if (size > 2 * LOG_TAIL) {
        dropped += size - LOG_TAIL;
        tail = [Buffer.concat(tail).subarray(-LOG_TAIL)];
        size = LOG_TAIL;
      }
      cb(null, head);
    },
    flush(cb) {
      if (dropped) this.push(`\n${STEP}Log gekürzt, ${Math.ceil(dropped / 2 ** 20)} MB ausgelassen\n`);
      cb(null, Buffer.concat(tail));
    },
  });
}

/** Meldet Longhorn das Volume als ausgefallen (alle Kopien weg)? Ohne Longhorn (k3d) oder ohne Leserecht: nein. */
async function volumeFaulted(objects: KubernetesObjectApi, name?: string): Promise<boolean> {
  if (!name) return false;
  const v = await objects.read({ apiVersion: 'longhorn.io/v1beta2', kind: 'Volume', metadata: { name, namespace: 'longhorn-system' } }).catch(() => undefined);
  return (v as { status?: { robustness?: string } } | undefined)?.status?.robustness === 'faulted';
}

/**
 * Liest das Log eines Containers mit, bis er fertig ist. Reisst die Verbindung ab (API-Server neu gestartet, Node
 * ausgefallen) oder kommt lange nichts, öffnet es das Log neu und überspringt, was schon in out steht. client-node
 * meldet einen Abbruch nicht: bis 31.12.2026 blieb der Deploy dann für immer auf „building“ und hielt die Warteschlange auf.
 */
export async function followLog(open: (to: Writable) => Promise<AbortController>, ended: () => Promise<boolean>, out: Writable, quietMs = 60_000, pauseMs = 1000): Promise<void> {
  let seen = 0; // Bytes in out
  const read = () => new Promise<boolean>((resolve) => {
    let skip = seen;
    let request: AbortController | undefined;
    let reading = true;
    const close = (whole: boolean) => {
      reading = false;
      clearTimeout(quiet);
      request?.abort();
      resolve(whole);
    };
    const quiet = setTimeout(() => close(false), quietMs);
    const to = new Writable({
      write(chunk: Buffer, _enc, cb) {
        if (!reading) return cb();
        quiet.refresh();
        const fresh = chunk.subarray(skip);
        skip -= chunk.length - fresh.length;
        seen += fresh.length;
        if (fresh.length) out.write(fresh, cb);
        else cb();
      },
      final(cb) { close(true); cb(); },
    });
    // pipe() gibt einen Abbruch nicht weiter, darum an der Quelle horchen
    to.on('pipe', (source) => source.on('error', () => close(false)));
    open(to).then((r) => { request = r; if (!reading) r.abort(); }, () => close(false));
  });
  for (let lost = 0, answered = Date.now(); ;) {
    const whole = await read();
    const over = await ended().then((x) => { answered = Date.now(); return x; }, (err) => {
      // aufgeben statt ewig warten, aber nicht schon, weil ein API-Server gerade neu startet
      if (Date.now() - answered > quietMs * 10) throw isOutage(err) ? outageError('Build-Log', err) : err;
      return false;
    });
    // Container fertig, sein Log aber nicht mehr zu bekommen (Node weg): ob der Build geglückt ist, sagt der Job
    if (over && (whole || ++lost === 3)) return;
    await sleep(pauseMs);
  }
}

/** Log eines Containers nach out, bis er fertig ist, gekürzt wie in clipLog. */
export async function copyLog(kc: KubeConfig, ns: string, pod: string, container: string, ended: () => Promise<boolean>, out: NodeJS.WritableStream): Promise<void> {
  const stream = clipLog();
  stream.pipe(out, { end: false });
  const done = new Promise((r) => stream.on('end', r));
  await followLog((to) => new Log(kc).log(ns, pod, container, to, { follow: true }), ended, stream);
  stream.end();
  await done;
}

/** Baut das Image und gibt seinen Digest zurück. Den Namespace shipli-builds legt deploy/shipli.yaml an. */
async function build(kc: KubeConfig, input: DeployInput, sha: string, out: NodeJS.WritableStream): Promise<string> {
  const core = kc.makeApiClient(CoreV1Api);
  const batch = kc.makeApiClient(BatchV1Api);
  const ns = config.buildNamespace;

  // vor den Secrets: ohne Registry gibt es nichts aufzuräumen
  const targets = await pushTargets();
  if (targets.down.length) out.write(`${STEP}Registry-Instanz ${targets.down.join(', ')} nicht erreichbar, sie holt das Image später nach\n`);
  // der Name steht vor dem ersten Versuch fest, darum heisst 409: ein früherer kam an, nur seine Antwort nicht
  const name = `build-${input.project}--${input.user}-${randomBytes(4).toString('hex')}`;
  const secrets = Object.entries({ [name]: input.env ?? {}, ...(input.gitToken && { [`${name}-git`]: { token: input.gitToken } }) });
  const made = (err: unknown) => { if ((err as { code?: number }).code !== 409) throw err; };
  let job: V1Job;
  try {
    for (const [s, stringData] of secrets) {
      await waitFor('Build-Secret', 60_000, async () => {
        await core.createNamespacedSecret({ namespace: ns, body: { metadata: { name: s, namespace: ns, labels: labels(input.user, input.project) }, stringData } }).catch(made);
        return true;
      });
    }
    const body = buildJob(input, sha, { env: name, git: input.gitToken && `${name}-git` }, targets.up);
    job = await waitFor('Build-Job', 60_000, async () =>
      (await batch.createNamespacedJob({ namespace: ns, body }).catch(made)) ?? batch.readNamespacedJob({ name, namespace: ns }));
  } catch (err) {
    // ohne Job räumt sie niemand weg
    for (const [s] of secrets) await core.deleteNamespacedSecret({ name: s, namespace: ns }).catch(() => {});
    throw err;
  }
  const jobName = job.metadata!.name!;
  // Secrets hängen am Job und verschwinden mit ihm (ttlSecondsAfterFinished)
  const owner = [{ apiVersion: 'batch/v1', kind: 'Job', name: jobName, uid: job.metadata!.uid! }];
  for (const [s] of secrets) {
    // client-node schickt hier einen JSON-Patch (Liste von Operationen), kein Merge-Objekt
    await waitFor('Build-Secret', 60_000, () => core.patchNamespacedSecret({ name: s, namespace: ns, body: [{ op: 'add', path: '/metadata/ownerReferences', value: owner }] }));
  }
  out.write(`Build-Job ${ns}/${jobName}\n`);

  const podName = await waitFor('Build-Pod', 60_000, async () =>
    (await core.listNamespacedPod({ namespace: ns, labelSelector: `job-name=${jobName}` })).items[0]?.metadata?.name);

  const stateOf = async (container: string) => containerState(await core.readNamespacedPod({ name: podName, namespace: ns }), container);
  const steps: Record<string, string> = { clone: `${STEP}Code holen\n`, prepare: `${STEP}Build planen\n`, build: `\n${STEP}Image bauen\n` };
  for (const container of ['clone', ...(input.build?.type === 'dockerfile' ? [] : ['prepare']), 'build']) {
    out.write(steps[container]);
    await waitFor(`Container ${container}`, 300_000, async () => {
      const s = await stateOf(container);
      return s?.running || s?.terminated;
    });
    // zuerst der Job: ist der Node des Builds ausgefallen, gilt sein Pod noch lange als laufend oder ist schon gelöscht
    const ended = async () => !!(await batch.readNamespacedJob({ name: jobName, namespace: ns })).status?.failed || !!(await stateOf(container))?.terminated;
    await copyLog(kc, ns, podName, container, ended, out);
    if (container === 'build') break;
    // erst nach dem Log fragen, vorher lief der Schritt noch. Scheitert er, startet auch der Wächter nie: ohne dessen Log
    // zählte unten der ganze freie Platz als hochgeladen
    const { exitCode } = await waitFor(`Container ${container}`, 300_000, async () => (await stateOf(container))?.terminated);
    if (exitCode !== 0) throw new Error('Build fehlgeschlagen, Details im Log oben');
  }

  const status = await waitFor('Build-Ende', 900_000, async () => {
    const s = (await batch.readNamespacedJob({ name: jobName, namespace: ns })).status;
    return s?.succeeded ? 'ok' : s?.failed ? 'failed' : undefined;
  });
  const gateLog = await waitFor('Log des Wächters', 60_000, () => core.readNamespacedPodLog({ name: podName, namespace: ns, container: 'push', tailLines: 200 }))
    .catch((err) => void console.warn(`Wächter von ${podName}: ${(err as Error).message}`));
  const gate = readGateLog(gateLog ?? '');
  // Log weg (Pod gelöscht, Node ausgefallen): das Schlimmste annehmen, sonst füllte jemand zot mit abgebrochenen Builds
  input.onUpload?.(gateLog === undefined ? input.uploadLimit ?? 0 : gate.bytes);
  if (status !== 'ok') {
    if (gate.full) throw new Error(`Das Image braucht mehr Platz, als du noch frei hast (${((input.uploadLimit ?? 0) / 2 ** 30).toFixed(1)} GiB). Mach es kleiner, lösche ein Projekt oder frag den Admin nach mehr.`);
    throw new Error('Build fehlgeschlagen, Details im Log oben');
  }
  const digest = await waitFor('Digest', 60_000, async () => digestOf((await stateOf('build'))?.terminated?.message) ?? '');
  if (!digest) throw new Error('Build ohne Digest');
  return digest;
}

/**
 * zot läuft doppelt (infra/manifests/zot.yaml): der Build schiebt an jede Instanz, die gerade antwortet. Eine
 * ausgefallene holt das Image später beim Abgleich nach (src/zot-sync.ts). Ohne SHIPLI_REGISTRY_INSTANCES (k3d) der
 * eine Push-Registry.
 */
export async function pushTargets(): Promise<{ up: string[]; down: string[] }> {
  const all = (process.env.SHIPLI_REGISTRY_INSTANCES ?? '').split(/\s+/).filter(Boolean);
  if (!all.length) return { up: [config.registryPush], down: [] };
  // /v2/ ohne Login antwortet 401: dann lebt die Instanz
  const alive = await Promise.all(all.map((h) => fetch(`http://${h}/v2/`, { signal: AbortSignal.timeout(3000) }).then((r) => r.status === 401, () => false)));
  const up = all.filter((_, i) => alive[i]);
  if (!up.length) throw new Error('Keine Registry-Instanz erreichbar, Build abgebrochen. In ein paar Minuten nochmals versuchen.');
  return { up, down: all.filter((_, i) => !alive[i]) };
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

export function digestOf(metadata: string | undefined): string | undefined {
  try {
    const d = JSON.parse(metadata ?? '')['containerimage.digest'];
    return DIGEST.test(d) ? d : undefined;
  } catch {
    return undefined;
  }
}

export async function deploy(input: DeployInput, out: NodeJS.WritableStream = process.stdout): Promise<{ url: string; sha: string; digest: string }> {
  validate(input);
  const kc = new KubeConfig();
  kc.loadFromDefault();
  const sha = input.sha ?? (await headSha(input.repo, input.branch, input.gitToken));
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Ungültiger Commit ${sha}`);
  const started = Date.now();
  const from = input.repo.replace('https://github.com/', '');
  out.write(input.branch === undefined ? `${STEP}Commit ${sha.slice(0, 7)} von ${from}\n` : `${STEP}Commit ${sha.slice(0, 7)} von ${from}, Branch ${input.branch}\n`);

  const digest = input.digest ?? (await build(kc, input, sha, out));
  const objects = KubernetesObjectApi.makeApiClient(kc);
  const core = kc.makeApiClient(CoreV1Api);
  const namespace = namespaceOf(input.user);
  const room = async () => surgeFits(input.user, input.limits, (await waitFor('Grenze', 60_000, () => core.readNamespacedResourceQuota({ name: 'shipli-default', namespace })).catch(() => undefined))?.status);
  // nur nach einem Build: die Version, auf die es zurückgeht, lief schon einmal
  if (input.command && !input.digest) {
    const fresh = { ...input, ...(await input.beforeRollout?.()) };
    await input.beforeCommand?.(digest);
    for (const obj of namespaceManifests(input.user, input.limits)) await waitFor('App ausrollen', 60_000, () => apply(objects, obj));
    await runCommand(kc, input, deploymentOf(appManifests(fresh, sha, digest)).spec!.template, out);
    // die Quota zählt den fertigen Pod noch einen Moment mit, und die App stoppte sonst grundlos zuerst
    await waitFor('', 30_000, async () => (await room()) || undefined).catch(() => {});
  }
  if (input.restart) out.write(`${STEP}Neustart ohne Build, App starten\n`);
  else out.write(input.digest ? `${STEP}Zurück auf das frühere Image, App starten\n` : `\n${STEP}Image gebaut, App starten\n`);

  const surge = !!input.volume || (await room());
  if (input.volume) out.write(`${STEP}Mit dauerhaftem Ordner ${input.volume.path}: die alte Version stoppt zuerst\n`);
  else if (!surge) out.write(`${STEP}Kein Platz für einen zweiten Pod, die alte Version stoppt zuerst\n`);
  const manifests = appManifests({ ...input, ...(await input.beforeRollout?.()) }, sha, digest, surge);
  const apps = kc.makeApiClient(AppsV1Api);
  const at = { name: input.project, namespace };
  const missing = (err: unknown) => { if ((err as { code?: number }).code !== 404) throw err; return undefined; };
  const deployment = deploymentOf(manifests);
  const { image } = deployment.spec!.template.spec!.containers[0];
  const before = await waitFor('App ausrollen', 60_000, () => apps.readNamespacedDeployment(at)).catch(missing);
  const { previous } = input;
  const old = before && previous && previousSpec(before, imageOf(config.registryPull, input.user, input.project, previous.sha) + (previous.digest ? `@${previous.digest}` : ''));
  if (old) {
    const open = openRollout(previous.deploy, old);
    deployment.metadata = { ...deployment.metadata, annotations: open.annotations, labels: { ...deployment.metadata!.labels, ...open.labels } };
  }
  let sick: string | undefined; // Pod der neuen Version, der nicht bereit wird: sein Log sagt, warum
  let running: boolean;
  try {
    if (input.volume) await waitFor('App ausrollen', 60_000, () => recreate(apps, at)).catch(missing);
    let uid: string | undefined;
    const applyAll = async (replicas = deployment.spec!.replicas) => {
      deployment.spec!.replicas = replicas;
      for (const obj of manifests) {
        const made = await waitFor('App ausrollen', 60_000, () => apply(objects, obj));
        if (obj.kind === 'Deployment') uid = made.metadata?.uid;
      }
    };
    await (input.rollout ? input.rollout(applyAll) : applyAll());
    // das Secret hängt am Deployment und verschwindet mit ihm
    await waitFor('App ausrollen', 60_000, () => core.patchNamespacedSecret({ name: envSecretIn(deployment.spec)!, namespace, body: [{ op: 'add', path: '/metadata/ownerReferences', value: [{ apiVersion: 'apps/v1', kind: 'Deployment', name: input.project, uid }] }] }));
    // immer: Server-Side Apply lässt eine Variable stehen, die patchAppEnv gesetzt hat
    await syncDatabase(input);
    const hash = envHash(input.env ?? {});
    const applied = Date.now();
    // die Kopien starten nacheinander
    const limit = Math.max(180_000, 90_000 * (input.replicas ?? 1));
    let alone: number | undefined; // seit wann kein Pod der alten Version mehr da ist
    running = await waitFor('Rollout', limit, async () => {
      const d = await apps.readNamespacedDeployment(at);
      if (old && !isOpen(d, previous.deploy)) throw new Error('Der Deploy wurde inzwischen abgebrochen');
      // gestoppt, vor oder während des Rollouts: auf Pods zu warten, hiesse bis zur Zeitüberschreitung
      if (d.spec?.replicas === 0) return false;
      const s = d.status;
      const ready = s?.observedGeneration === d.metadata?.generation && s?.updatedReplicas === (input.replicas ?? 1) && s?.availableReplicas === (input.replicas ?? 1) && !s?.unavailableReplicas;
      if (ready) return true;
      const pods = (await core.listNamespacedPod({ namespace, labelSelector: `shipli/project=${input.project}` })).items;
      // ein Pod, der gerade gestoppt wird (gleicher Commit nochmals deployt), ist nicht neu
      const isNew = (p: V1Pod) => !p.metadata?.deletionTimestamp && p.spec?.containers[0]?.image === image && p.metadata?.annotations?.['shipli/env-hash'] === hash
        && p.metadata.annotations['shipli/restart'] === input.restart;
      const waiting = pods.filter(isNew).find((p) => p.status?.containerStatuses?.some((c) => !c.ready));
      sick = waiting?.metadata?.name;
      // bereit heisst: der Absturz ist vorbei. Beim Zurückrollen kann der Pod der alten Version noch laufen, und der darf früher einmal neu gestartet sein
      const crash = pods.filter(isNew).flatMap((p) => p.status?.containerStatuses ?? []).find((c) => !c.ready && (c.state?.terminated || c.lastState?.terminated));
      if (crash) throw new Error(crashMessage(crash.state?.terminated ?? crash.lastState?.terminated, input.limits));
      if (input.volume && Date.now() - applied > 60_000) {
        const pvc = await core.readNamespacedPersistentVolumeClaim({ name: volumeOf(input.project), namespace });
        if (pvc.status?.phase !== 'Bound') throw new Error('Im Cluster ist gerade kein Platz für deinen Ordner. Frag den Admin.');
        if (await volumeFaulted(objects, pvc.spec?.volumeName)) throw new Error('Dein Ordner ist ausgefallen, keine seiner Kopien ist lesbar. Gibt es unter „Speicher“ ein Backup, hol es dort zurück, sonst frag den Admin.');
      }
      // z. B. Quota voll oder Pod verstösst gegen PSA: sonst nur eine stumme Zeitüberschreitung. Stoppt die alte
      // Version zuerst, belegt ihr Pod die Quota noch, bis er weg ist; so lange ist ReplicaFailure kein Fehler. Auch danach
      // nicht gleich: Kubernetes versucht es mit wachsenden Pausen neu, und sonst ginge eine gute Version zurück
      const failure = s?.conditions?.find((c) => c.type === 'ReplicaFailure' && c.status === 'True');
      alone = pods.some((p) => !isNew(p)) ? undefined : alone ?? Date.now();
      if (failure && (surge || (alone && Date.now() - alone > 45_000))) throw new Error(quotaMessage(failure.message ?? ''));
      // kurz vor Schluss: sonst stünde nur „Zeitüberschreitung“ da
      if (input.health && Date.now() - applied > limit - 5000 && waiting?.status?.containerStatuses?.some((c) => c.state?.running)) {
        throw new Error(`Die neue Version antwortet auf ${input.health} nicht mit 2xx oder 3xx`);
      }
      return undefined;
    });
    if (old) await closeRollout(apps, input.user, input.project, previous.deploy);
  } catch (err) {
    // gleich ist der Pod weg, und mit ihm sein Log
    const log = sick && await runtimeLog(input.user, input.project, sick, 50).catch(() => undefined);
    const text = log && log.pod === sick && (log.before?.log || log.log);
    if (text) {
      out.write(`${STEP}Log der neuen Version\n`);
      out.write(`${text.slice(-20_000)}\n`);
    }
    if (old) await goBack(kc, input, previous.deploy, out);
    throw err;
  }
  // die Variablen der abgelösten Version; was sonst liegen bleibt (Replika gestorben), geht mit dem Deployment
  const now = envSecretIn(deployment.spec);
  for (const name of new Set([envSecretIn(before?.spec), envSecretIn(old)])) {
    if (name && name !== now) await deleteIfExists(objects, 'v1', 'Secret', name, namespace).catch((err) => console.warn(`Secret ${namespace}/${name}: ${(err as Error).message}`));
  }
  // Ordner entfernt: erst jetzt löschen, vorher hing er noch an der alten Version
  if (!input.volume) {
    const name = volumeOf(input.project);
    const gone = (err: unknown) => { if (![404, 409].includes((err as { code?: number }).code!)) throw err; };
    const old = await waitFor('Ordner löschen', 60_000, () => core.readNamespacedPersistentVolumeClaim({ name, namespace })).catch(gone);
    // uid: ein zweiter Versuch trifft nie einen Ordner, der erst danach entstand (dann 409)
    if (old) await waitFor('Ordner löschen', 60_000, () => core.deleteNamespacedPersistentVolumeClaim({ name, namespace, body: { preconditions: { uid: old.metadata!.uid } } })).catch(gone);
  }

  const port = process.env.SHIPLI_HTTP_PORT ? `:${process.env.SHIPLI_HTTP_PORT}` : '';
  const url = `${input.https || process.env.SHIPLI_DOMAIN_SCHEME === 'https' ? 'https' : 'http'}://${hostOf(input.user, input.project)}${port}`;
  const secs = Math.round((Date.now() - started) / 1000);
  if (!running) out.write(`${STEP}Fertig, die App ist gestoppt. „Starten“ startet diese Version\n`);
  else out.write(`${STEP}Läuft nach ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} min${hideAppUrl() ? '' : `: ${url}`}\n`);
  return { url, sha, digest };
}

/** Bei einem Fehler nochmals: die App ist schon ausgerollt, ein Umschalten der Datenbank von Shipli soll den Deploy nicht scheitern lassen. */
export const syncDatabase = (input: DeployInput) =>
  waitFor('Variable der Datenbank', 180_000, async () => input.afterApply?.().then(() => true, () => undefined) ?? true);

const deploymentOf = (manifests: KubernetesObject[]) => manifests.find((o) => o.kind === 'Deployment') as V1Deployment;

/** Stoppen (0), wieder starten oder Anzahl Pods ändern (1 bis 3); Service, Route, Ordner und Image bleiben. false: noch nie deployt. */
export async function scaleApp(user: string, project: string, replicas: number): Promise<boolean> {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  return kc.makeApiClient(AppsV1Api).patchNamespacedDeployment({
    name: project, namespace: namespaceOf(user), body: [{ op: 'replace', path: '/spec/replicas', value: replicas }],
  }).then(() => true, (err) => {
    if ((err as { code?: number }).code === 404) return false;
    throw err;
  });
}

/** Löscht, was appManifests angelegt hat (ausser Namespace und NetworkPolicy, die gehören dem User). */
export async function removeApp(user: string, project: string): Promise<void> {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  const objects = KubernetesObjectApi.makeApiClient(kc);
  const namespace = namespaceOf(user);
  for (const [apiVersion, kind, name] of [
    ['apps/v1', 'Deployment', project],
    ['v1', 'Service', project],
    ['traefik.io/v1alpha1', 'IngressRoute', project],
    ['v1', 'Secret', `${project}-env`], // von vor v0.5.0, heutige gehen mit dem Deployment
    ['v1', 'PersistentVolumeClaim', volumeOf(project)],
    // Volumes und Secrets der Datenbank hängen per ownerReference am Cluster und gehen mit
    ['postgresql.cnpg.io/v1', 'Cluster', dbOf(project)],
  ]) await deleteIfExists(objects, apiVersion, kind, name, namespace);
}

export const deleteIfExists = (objects: KubernetesObjectApi, apiVersion: string, kind: string, name: string, namespace: string) =>
  objects.delete({ apiVersion, kind, metadata: { name, namespace } }).then(() => undefined, (err) => {
    if ((err as { code?: number }).code !== 404) throw err;
  });

/** Löscht den ganzen Namespace des Users, Kubernetes räumt alles darin mit ab. */
export async function removeNamespace(user: string): Promise<void> {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  await kc.makeApiClient(CoreV1Api).deleteNamespace({ name: namespaceOf(user) }).catch((err) => {
    if ((err as { code?: number }).code !== 404) throw err;
  });
}

export type AppPod = { name: string; state: 'läuft' | 'startet' | 'beendet'; restarts: number };
/** log: der laufende Container, before: der letzte beendete Lauf im selben Pod (nach einem Absturz steht nur dort, warum). */
export type RuntimeLog = { pods: AppPod[]; pod: string; log: string; before?: { log: string; exitCode: number; oom: boolean; at?: Date } };

/** Ohne wanted der neuste Pod; undefined, wenn keiner da ist. */
export async function runtimeLog(user: string, project: string, wanted?: string, tailLines = 200): Promise<RuntimeLog | undefined> {
  const kc = new KubeConfig();
  kc.loadFromDefault();
  const core = kc.makeApiClient(CoreV1Api);
  const namespace = namespaceOf(user);
  const pods = (await core.listNamespacedPod({ namespace, labelSelector: `shipli/project=${project}` })).items
    .sort((a, b) => (b.metadata?.creationTimestamp?.getTime() ?? 0) - (a.metadata?.creationTimestamp?.getTime() ?? 0))
    .map((p) => ({ name: p.metadata!.name!, app: p.status?.containerStatuses?.find((c) => c.name === 'app') }));
  // wanted kommt aus der URL: nur Namen aus dieser Liste gehen weiter an die API
  const pod = pods.find((p) => p.name === wanted) ?? pods[0];
  if (!pod) return undefined;
  // ein schon weggeräumtes Log meldet Kubernetes mit 200 und diesem Satz statt eines Fehlers
  const read = async (previous: boolean) => (await core.readNamespacedPodLog({ name: pod.name, namespace, container: 'app', tailLines, previous }))
    .replace(/^unable to retrieve container logs for \S+$/, '');
  const { state, lastState } = pod.app ?? {};
  const last = state?.terminated ?? lastState?.terminated;
  return {
    pods: pods.map(({ name, app }) => ({
      name,
      state: app?.state?.running ? 'läuft' : app?.state?.terminated || app?.lastState?.terminated ? 'beendet' : 'startet',
      restarts: app?.restartCount ?? 0,
    })),
    pod: pod.name,
    // wartet der Container auf den nächsten Start, gäbe die API hier nochmals das Log von before
    log: state?.running ? await read(false) : '',
    before: last && { log: await read(!state?.terminated).catch(() => ''), exitCode: last.exitCode, oom: last.reason === 'OOMKilled', at: last.finishedAt },
  };
}
