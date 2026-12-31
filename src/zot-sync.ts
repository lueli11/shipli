// zot-Konten im Cluster: release (nur shipli/**), puller (containerd auf den Nodes, Shipli) und pro User u-<name>,
// das nur <name>/** schreiben darf. Läuft als eigener Pod mit eigenem Service-Account (deploy/shipli.yaml), nicht in
// Shipli: wer zot-zugang schreiben darf, vergibt Rechte in zot, und das soll ein kompromittiertes Shipli nicht können.
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import base from './zot-config.json' with { type: 'json' };

export const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const pushSecret = (user: string) => `zot-push-${user}`;

export type Accounts = { htpasswd: string; config: string; passwords: Map<string, string> };

// bcrypt mit 2^4 statt 2^10 Runden, nur für Passwörter in genau der Form, die randomBytes(24) hier und openssl rand -hex 24
// in infra/env.sh erzeugen. zot rechnet den Hash bei jeder einzelnen Anfrage nach (kein Cache), mit 2^10 sind das etwa
// 50 ms CPU. Langsam muss ein Hash sein, wenn sich das Passwort erraten lässt; 192 zufällige Bits lassen sich auch mit
// 2^4 Runden nicht durchprobieren. Alles andere hat jemand von Hand gesetzt (zot-release, zot-puller im Konfig-Ordner)
// und behält 2^10. Die Passwörter der User sind nicht hier, sondern mit scrypt in src/auth.ts.
const rounds = (pw: string) => (/^[0-9a-f]{48}$/.test(pw) ? 4 : 10);

/**
 * Baut htpasswd und config.json. Bestehende Passwörter (aus den Push-Secrets) bleiben, und eine Zeile aus dem alten
 * htpasswd wird übernommen, solange sie zum Passwort und zu rounds() passt: bcrypt salzt jedes Mal neu, sonst änderte sich
 * das Secret bei jedem Durchlauf und zot lüde jedes Mal neu. purge: gelöschte User, deren Images weg sollen; nur dort darf release löschen.
 */
export async function buildAccounts(users: string[], known: Map<string, string>, system: { release: string; puller: string }, oldHtpasswd = '', purge: string[] = []): Promise<Accounts> {
  for (const u of users) {
    // Namen landen in Secret-Namen und Policies; die DB prüft das Format nicht selbst
    if (!NAME.test(u) || u === 'shipli') throw new Error(`Ungültiger Username in der DB: '${u}'`);
  }
  const old = new Map(oldHtpasswd.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf(':')), l] as const));
  const passwords = new Map(users.map((u) => [u, known.get(u) ?? randomBytes(24).toString('hex')]));
  const all: [string, string][] = [['release', system.release], ['puller', system.puller], ...[...passwords].map(([u, pw]) => [`u-${u}`, pw] as [string, string])];
  const lines: string[] = [];
  for (const [account, pw] of all) {
    const hash = old.get(account)?.slice(account.length + 1) ?? '';
    const keep = bcrypt.getRounds(hash) === rounds(pw) && (await bcrypt.compare(pw, hash));
    lines.push(`${account}:${keep ? hash : await bcrypt.hash(pw, rounds(pw))}`);
  }
  const config = structuredClone(base);
  const repos = config.http.accessControl.repositories as Record<string, { policies: { users: string[]; actions: string[] }[] }>;
  for (const u of users) {
    repos[`${u}/**`] = { policies: [{ users: [`u-${u}`], actions: ['read', 'create', 'update'] }, { users: ['puller'], actions: ['read'] }] };
  }
  for (const u of purge) {
    if (!NAME.test(u) || u === 'shipli' || users.includes(u)) throw new Error(`Images von '${u}' werden nicht gelöscht`);
    repos[`${u}/**`] = { policies: [{ users: ['release'], actions: ['read', 'delete'] }, { users: ['puller'], actions: ['read'] }] };
  }
  return { htpasswd: lines.join('\n') + '\n', config: JSON.stringify(config, null, 2), passwords };
}

// zot läuft als zwei Instanzen mit eigenem Speicher (infra/manifests/zot.yaml). Builds schieben an beide (src/deploy.ts);
// der Abgleich hier holt alle 2 min nach, was eine Instanz verpasst hat (Ausfall, Release-Images über den NodePort).
// Kein onDemand: damit fragt jede Instanz bei jedem Abruf die andere nach Neuerem, die fragt zurück, und beide warten
// bis zum Timeout (gemessen 01.12.2026; abschaltbar erst nach zot v2.1.23). buildcache nicht, sonst überschrieben sich
// die Instanzen gegenseitig mit ihrem älteren Cache; User-Images haben den Commit als Tag. Nur die neuesten Images
// jedes Projekts: ein Abgleich aller Tags holte von der anderen Instanz zurück, was das Aufräumen hier gerade gelöscht
// hat, und umgekehrt, so dass alte Images nie verschwanden (bis Dezember 2026).
export const zotInstance = (i: number) => `zot-${i}.zot.svc.cluster.local:5000`;

/** deployed: neueste erfolgreich gestartete Images pro Repo, die beide Instanzen behalten sollen; orphans: Repos ohne Projekt, deren Images weg sollen. */
export type Repos = { deployed: { repo: string; shas: string[] }[]; orphans: string[] };
const REPO = /^[a-z0-9]+(-[a-z0-9]+)*\/[a-z0-9]+([._-]+[a-z0-9]+)*$/;

/** Repos gelöschter Projekte. Nur von Usern, die es gibt: die Images gelöschter User räumt purgeImages() nach 7 Tagen weg, und eine leere DB löscht nichts. */
export const orphansOf = (catalog: string[], projects: string[], users: string[]): string[] =>
  [...new Set(catalog)].filter((r) => REPO.test(r) && users.includes(r.split('/')[0]) && !projects.includes(r)).sort();

/** Konfiguration einer Instanz (0 oder 1) samt Sync von der anderen; Datei für zot ist config-<i>.json. */
export function instanceConfig(config: string, i: number, { deployed, orphans }: Repos = { deployed: [], orphans: [] }): string {
  const c = JSON.parse(config);
  const images = deployed.map(({ repo, shas }) => ({ repo, shas: shas.filter((s) => /^[0-9a-f]{40}$/.test(s)) })).filter(({ repo, shas }) => REPO.test(repo) && shas.length);
  // was abgeglichen wird, darf das Aufräumen nie löschen: darunter ist das Image der laufenden App, auch wenn danach
  // fünf Deploys beim Start scheiterten
  const shas = [...new Set(images.flatMap((r) => r.shas))];
  if (shas.length) c.storage.retention.policies[0].keepTags.unshift({ patterns: [`^(${shas.join('|')})$`] });
  // die erste passende Regel gilt; kein Tag passt auf das Muster, und ohne keepUntagged bleibt auch sonst nichts
  if (orphans.length) c.storage.retention.policies.unshift({ repositories: orphans, deleteReferrers: true, deleteUntagged: true, keepTags: [{ patterns: ['^$'] }] });
  c.extensions = { ...c.extensions, sync: { enable: true, credentialsFile: '/etc/zot/sync-auth.json', registries: [{
    urls: [`http://${zotInstance(1 - i)}`], tlsVerify: false, onDemand: false, pollInterval: '2m', maxRetries: 3, retryDelay: '5s',
    content: [{ prefix: 'shipli/**' }, ...images.map(({ repo, shas }) => ({ prefix: repo, tags: { regex: `^(${shas.join('|')})$` } }))],
  }] } };
  return JSON.stringify(c, null, 2);
}

/** Zugang für den Sync: puller darf alles lesen. */
export const syncAuth = (pullerPassword: string) =>
  JSON.stringify(Object.fromEntries([0, 1].map((i) => [zotInstance(i), { username: 'puller', password: pullerPassword }])), null, 2);

/** Login für BuildKit: der Service (Cache) und jede zot-Instanz einzeln (Push an beide, src/deploy.ts). */
export function dockerConfig(registry: string, user: string, pw: string): string {
  const login = { username: `u-${user}`, password: pw, auth: Buffer.from(`u-${user}:${pw}`).toString('base64') };
  return JSON.stringify({ auths: Object.fromEntries([registry, zotInstance(0), zotInstance(1)].map((r) => [r, login])) });
}

export function passwordFromDockerConfig(json: string): string | undefined {
  const auths = (JSON.parse(json) as { auths?: Record<string, { password?: string }> }).auths ?? {};
  return Object.values(auths)[0]?.password;
}
