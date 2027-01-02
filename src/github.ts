import { createHmac, createSign, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from './db.ts';
import { githubAt, seal, unseal } from './crypt.ts';

// Wie bei Dokploy: Jeder User legt per Manifest seine eigene private App an und installiert sie gleich danach.
// Privat heisst: nur sein eigenes GitHub-Konto kann sie installieren.

export type GithubApp = {
  user_id: number;
  app_id: number;
  slug: string;
  html_url: string;
  pem: string;
  webhook_secret: string;
  installation_id: number | null;
  /** hat die Installation das Recht statuses: write? */
  statuses: boolean;
};

const API = 'https://api.github.com';
const headers = (auth?: string) => ({
  Accept: 'application/vnd.github+json',
  'User-Agent': 'shipli',
  'X-GitHub-Api-Version': '2022-11-28',
  ...(auth && { Authorization: auth }),
});

async function gh<T>(path: string, init: RequestInit & { auth?: string } = {}): Promise<T> {
  const res = await fetch(path.startsWith('http') ? path : API + path, {
    ...init,
    headers: { ...headers(init.auth), ...(init.body && { 'Content-Type': 'application/json' }) },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw Object.assign(new Error(`GitHub ${res.status} bei ${path.replace(/\?.*/, '')}`), { status: res.status });
  return res.json() as Promise<T>;
}

// bigint kommt aus Postgres als String
const row = (r: GithubApp | undefined) => r && {
  ...r, app_id: Number(r.app_id), installation_id: r.installation_id && Number(r.installation_id),
  pem: unseal(r.pem, githubAt(r.user_id, 'pem')), webhook_secret: unseal(r.webhook_secret, githubAt(r.user_id, 'webhook_secret')),
};

export async function githubApp(userId: number): Promise<GithubApp | undefined> {
  const [r] = await sql<GithubApp[]>`SELECT * FROM github_apps WHERE user_id = ${userId}`;
  return row(r);
}

export async function githubAppById(appId: number): Promise<GithubApp | undefined> {
  if (!Number.isSafeInteger(appId)) return undefined;
  const [r] = await sql<GithubApp[]>`SELECT * FROM github_apps WHERE app_id = ${appId}`;
  return row(r);
}

export function manifest(baseUrl: string, userName: string) {
  return {
    // App-Namen sind auf GitHub weltweit eindeutig und höchstens 34 Zeichen lang
    name: `Shipli-${userName}-${randomBytes(3).toString('hex')}`.slice(0, 34),
    url: baseUrl,
    hook_attributes: { url: `${baseUrl}/api/github/webhook`, active: true },
    redirect_url: `${baseUrl}/api/github/setup`,
    // mit request_oauth_on_install geht es nach der Installation auf die erste callback_url (eine setup_url ist dann verboten)
    callback_urls: [`${baseUrl}/api/github/setup`],
    request_oauth_on_install: true,
    public: false,
    // statuses: der Haken am Commit (src/commit-status.ts)
    default_permissions: { contents: 'read', metadata: 'read', statuses: 'write' },
    default_events: ['push'],
  };
}

export async function convertManifest(userId: number, code: string): Promise<GithubApp> {
  const r = await gh<{ id: number; slug: string; pem: string; webhook_secret: string; html_url: string }>(
    `/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST' });
  // legt der User eine neue App an, ersetzt sie die alte (die alte bleibt bei GitHub, bis er sie dort löscht)
  const [app] = await sql<GithubApp[]>`
    INSERT INTO github_apps (user_id, app_id, slug, html_url, pem, webhook_secret)
    VALUES (${userId}, ${r.id}, ${r.slug}, ${r.html_url}, ${seal(r.pem, githubAt(userId, 'pem'))}, ${seal(r.webhook_secret, githubAt(userId, 'webhook_secret'))})
    ON CONFLICT (user_id) DO UPDATE SET app_id = EXCLUDED.app_id, slug = EXCLUDED.slug, html_url = EXCLUDED.html_url,
      pem = EXCLUDED.pem, webhook_secret = EXCLUDED.webhook_secret, installation_id = NULL, statuses = false, created_at = now()
    RETURNING *`;
  return row(app)!;
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64url');

export function appJwt(cfg: Pick<GithubApp, 'app_id' | 'pem'>, now = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: cfg.app_id }));
  const sig = createSign('RSA-SHA256').update(`${head}.${body}`).sign(cfg.pem);
  return `${head}.${body}.${b64url(sig)}`;
}

type Permissions = { permissions?: { statuses?: string } };
export const maySetStatuses = (installation?: Permissions): boolean => installation?.permissions?.statuses === 'write';

/** only: ein Token mit höchstens diesen Rechten, sonst hat er alle der Installation. */
async function access(app: GithubApp, only?: Record<string, string>): Promise<{ token: string; statuses: boolean }> {
  if (!app.installation_id) throw new Error('GitHub App ist noch nicht installiert');
  const r = await gh<{ token: string } & Permissions>(`/app/installations/${app.installation_id}/access_tokens`,
    { method: 'POST', auth: `Bearer ${appJwt(app)}`, ...(only && { body: JSON.stringify({ permissions: only }) }) });
  const statuses = maySetStatuses(r);
  // das Recht kommt und geht auf GitHub, die Antwort auf einen Token mit allen Rechten nennt den Stand von jetzt
  if (!only && statuses !== app.statuses) await sql`UPDATE github_apps SET statuses = ${statuses} WHERE app_id = ${app.app_id}`;
  return { token: r.token, statuses };
}

export const installationToken = async (app: GithubApp): Promise<string> => (await access(app)).token;

/** Für den Build, in dem fremder Code läuft: liest nur, auch wenn die App mehr darf. */
export const cloneToken = async (app: GithubApp): Promise<string> => (await access(app, { contents: 'read' })).token;

export type CommitStatus = { state: 'pending' | 'success' | 'failure'; context: string; description: string; target_url: string };

/** repo: "owner/name". Ohne das Recht dazu geschieht nichts. */
export async function setCommitStatus(app: GithubApp, repo: string, sha: string, status: CommitStatus): Promise<void> {
  // jedes Mal ein neuer Token: er gilt eine Stunde, und ein Deploy kann länger warten
  const { token, statuses } = await access(app);
  if (statuses) await gh(`/repos/${repo}/statuses/${sha}`, { method: 'POST', auth: `Bearer ${token}`, body: JSON.stringify(status) });
}

export type Repo = { fullName: string; url: string; private: boolean; defaultBranch: string };

export async function listRepos(app: GithubApp): Promise<Repo[]> {
  const token = await installationToken(app);
  const repos: Repo[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await gh<{ repositories: { full_name: string; html_url: string; private: boolean; default_branch: string }[] }>(
      `/installation/repositories?per_page=100&page=${page}`, { auth: `Bearer ${token}` });
    repos.push(...r.repositories.map((x) => ({ fullName: x.full_name, url: x.html_url, private: x.private, defaultBranch: x.default_branch })));
    if (r.repositories.length < 100) break;
  }
  return repos.sort((a, b) => a.fullName.localeCompare(b.fullName));
}

/** Nummer und heutiger Name eines Repos; unter seinem alten Namen findet GitHub es, bis ein neues Repo so heisst. repo: "owner/name". */
export const findRepo = (repo: string, token: string): Promise<{ id: number; full_name: string }> =>
  gh(`/repos/${repo}`, { auth: `Bearer ${token}` });

/** Namen aller Branches; repo: "owner/name". Mehr als 1000 liefert es nicht, dann tippt der User den Namen ein. */
export async function listBranches(app: GithubApp, repo: string): Promise<string[]> {
  const token = await installationToken(app);
  const names: string[] = [];
  for (let page = 1; page <= 10; page++) {
    const r = await gh<{ name: string }[]>(`/repos/${repo}/branches?per_page=100&page=${page}`, { auth: `Bearer ${token}` });
    names.push(...r.map((b) => b.name));
    if (r.length < 100) return names;
  }
  throw new Error('Das Repo hat zu viele Branches für eine Liste');
}

/** Speichert die Installation, nachdem GitHub bestätigt hat, dass sie zur App dieses Users gehört. */
export async function linkInstallation(userId: number, installationId: number): Promise<void> {
  const app = await githubApp(userId);
  if (!app) throw new Error('Zuerst die GitHub App erstellen');
  // installation_id kommt aus der URL und lässt sich fälschen; GitHub antwortet nur für Installationen dieser App
  const installation = await gh<Permissions>(`/app/installations/${installationId}`, { auth: `Bearer ${appJwt(app)}` }).catch(() => {
    throw new Error('Diese Installation gehört nicht zu deiner GitHub App');
  });
  await sql`UPDATE github_apps SET installation_id = ${installationId}, statuses = ${maySetStatuses(installation)} WHERE user_id = ${userId}`;
}

export function verifySignature(secret: string, body: string, signature: string | null): boolean {
  if (!signature?.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(body).digest('hex')}`);
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

// GitHub schickt höchstens 25 MB, ein normaler Push hat wenige KB. Ein grösserer startet keinen Deploy (von Hand deployen):
// so viel hielte sonst jede gleichzeitige Anfrage im Speicher, bevor die Signatur geprüft ist
const MAX_WEBHOOK = 2 * 1024 * 1024;
const WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Inhalt eines Webhooks, wenn die Signatur stimmt; secret: undefined, wenn es die App nicht gibt. Gelesen wird als
 * Strom und nur bis zur Grenze: Die Route ist ohne Konto erreichbar, und ein beliebig grosser Inhalt füllte den Speicher.
 */
export async function signedBody(req: Request, secret: string | undefined, max = MAX_WEBHOOK, timeoutMs = WEBHOOK_TIMEOUT_MS): Promise<string | undefined> {
  if (!secret || !req.body || Number(req.headers.get('content-length')) > max) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body.getReader();
  // wer trödelt, dem wird das Lesen abgebrochen; der Rest fehlt dann, und die Signatur stimmt nicht
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), timeoutMs);
  try {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += r.value.length;
      if (size > max) return void reader.cancel().catch(() => {});
      chunks.push(r.value);
    }
  } finally {
    clearTimeout(timer);
  }
  const body = Buffer.concat(chunks).toString();
  return verifySignature(secret, body, req.headers.get('x-hub-signature-256')) ? body : undefined;
}
