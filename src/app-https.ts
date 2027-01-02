import { CustomObjectsApi, KubernetesObjectApi, type KubeConfig, type KubernetesObject } from '@kubernetes/client-node';
import type { Sql } from 'postgres';
import { enabled } from './cluster-alarm.ts';
import { isAppCert, type Certificate } from './cluster-health.ts';
import { apply, deleteIfExists, hideAppUrl, httpsOf, labels, namespaceOf } from './deploy.ts';
import { deleteTls, tlsManifests } from './domains.ts';
import { measure } from './outside.ts';
import { DAY, HOUR, MIN, deadline, loadState, saveState } from './watch.ts';

// HTTPS für die Shipli-Adressen (<projekt>--<user>.<SHIPLI_DOMAIN>): ein Zertifikat pro App per HTTP-01, wie bei eigenen
// Domains. Nicht Teil des Deploys: so bekommen es auch bestehende Apps, nach und nach, und ein Fehler hält keinen Deploy auf.
// Die App antwortet immer über HTTP. Weitergeleitet und https:// angezeigt wird erst, wenn das Zertifikat da ist und
// Port 443 von aussen antwortet; läuft es ab, geht es zurück auf HTTP. Ob HTTPS gilt, steht in deployments.url.

const KEY = 'app_https';
// so viele Adressen sind höchstens unterwegs; klappt es bei keiner (Port 80 oder 443 zu), warten alle anderen
const AT_ONCE = 3;
// Let's Encrypt gibt 50 neue Zertifikate in 7 Tagen pro registrierter Domain. Bei einer eigenen SHIPLI_DOMAIN braucht der
// Betreiber den Rest für anderes, und ein einzelner User soll nicht allen das Limit wegnehmen
const PER_WEEK = 30;
const PER_USER = 20;

/** quiet: gestoppt oder gesperrt. url: vom letzten geglückten Deploy. */
export type App = { id: number; name: string; user: string; quiet: boolean; url: string | null };
/** Nach Projekt-ID. started: neue Zertifikate der letzten 7 Tage, auch von gelöschten Projekten; again: vorher nicht nochmals versuchen. */
export type State = { started: Record<string, { at: string; user: string }>; again: Record<string, string> };

// "http" schreibt der Installer selbst in die Konfiguration, es heisst also nicht, dass jemand kein HTTPS will
const proxied = () => process.env.SHIPLI_DOMAIN_SCHEME === 'https';
const wanted = () => !hideAppUrl() && !process.env.SHIPLI_HTTP_PORT && !['https', 'http-only'].includes(process.env.SHIPLI_DOMAIN_SCHEME ?? '');

export const listApps = (db: Sql): Promise<App[]> => db<App[]>`
  SELECT p.id, p.name, u.name AS user, p.stopped OR u.suspended_at IS NOT NULL AS quiet, ok.url FROM projects p JOIN users u ON u.id = p.user_id
  LEFT JOIN LATERAL (SELECT url FROM deployments WHERE project_id = p.id AND status = 'done' ORDER BY -id LIMIT 1) ok ON true
  -- neue zuerst: die alten laufen schon lange ohne
  ORDER BY -p.id`;

const metaOf = (a: App) => ({ namespace: namespaceOf(a.user), labels: labels(a.user, a.name) });
const ruleOf = (host: string) => ({ match: `Host(\`${host}\`)`, kind: 'Rule' });

export function redirectManifests(a: App, host: string): KubernetesObject[] {
  const name = httpsOf(a.name);
  const rule = ruleOf(host);
  return [
    // nicht permanent: Browser merken sich 301, und nach einem Ablauf käme niemand mehr über HTTP zur App
    { apiVersion: 'traefik.io/v1alpha1', kind: 'Middleware', metadata: { ...metaOf(a), name: `${name}-weiter` }, spec: { redirectScheme: { scheme: 'https', permanent: false } } },
    {
      apiVersion: 'traefik.io/v1alpha1',
      kind: 'IngressRoute',
      metadata: { ...metaOf(a), name: `${name}-http` },
      spec: {
        entryPoints: ['web'],
        // ohne Angabe gilt die Länge der Regel: eins über der Route der App, aber unter dem Solver von cert-manager (mit Pfad).
        // Nicht für Besucher, die schon per HTTPS bei einem Proxy davor sind (SHIPLI_TRUSTED_IPS, nur ihm glaubt Traefik den
        // Header): er kann eine eigene Domain auf diese Adresse umschreiben, und die Weiterleitung führte davon weg
        routes: [{ ...rule, match: `${rule.match} && !Header(\`X-Forwarded-Proto\`, \`https\`)`, priority: rule.match.length + 1, services: [{ name: a.name, port: 80 }], middlewares: [{ name: `${name}-weiter` }] }],
      },
    },
  ] as unknown as KubernetesObject[];
}

/** Ein Durchgang über alle Apps; ändert state. reach: antwortet diese Adresse von aussen mit gültigem Zertifikat? */
export async function syncAppHttps(kc: KubeConfig, db: Sql, apps: App[], state: State, reach: (host: string) => Promise<boolean>, now = Date.now()): Promise<void> {
  const objects = KubernetesObjectApi.makeApiClient(kc);
  const { items } = await deadline(kc.makeApiClient(CustomObjectsApi).listClusterCustomObject({ group: 'cert-manager.io', version: 'v1', plural: 'certificates' })) as { items: Certificate[] };
  const certs = new Map(items.filter(isAppCert).map((c) => [`${c.metadata.namespace}/${c.metadata.name}`, c]));
  const later = (ms: number) => new Date(now + ms).toISOString();
  const remove = (user: string, name: string) => deadline(deleteTls(user, name));
  const show = (a: App, host: string, https: boolean) => {
    const [from, to] = https ? ['http', 'https'] : ['https', 'http'];
    return db`UPDATE deployments SET url = ${`${to}://${host}`} WHERE project_id = ${a.id} AND url = ${`${from}://${host}`}`;
  };
  for (const [id, s] of Object.entries(state.started)) if (now - Date.parse(s.at) > 7 * DAY) delete state.started[id];
  for (const [id, at] of Object.entries(state.again)) if (Date.parse(at) <= now) delete state.again[id];

  const queue: { app: App; host: string }[] = [];
  let open = 0;
  for (const app of apps) {
    const name = httpsOf(app.name);
    const key = `${namespaceOf(app.user)}/${name}`;
    const cert = certs.get(key);
    certs.delete(key);
    const host = app.url ? new URL(app.url).hostname : '';
    const https = !!app.url?.startsWith('https://') && !proxied();
    try {
      // ausgeschaltet, nie deployt, gelöscht oder nach einem Wechsel von SHIPLI_DOMAIN für die alte Adresse
      if (!wanted() || !cert || cert.spec.dnsNames?.[0] !== host) {
        if (cert || https) {
          await remove(app.user, name);
          if (https) await show(app, host, false);
          // zwei Zeichen vor dem "--" sind für IDN reserviert, Let's Encrypt lehnt solche Namen ab (Projekt "ab")
        } else if (wanted() && host && !app.quiet && !/^..--/.test(host) && !state.again[app.id]) queue.push({ app, host });
        continue;
      }
      const ready = cert.status?.conditions?.find((c) => c.type === 'Ready');
      if (ready?.status === 'True') {
        if (https) continue;
        open++;
        if (state.again[app.id]) continue;
        // sonst führte die Weiterleitung ins Leere, wo nur Port 80 offen ist. Zuerst die Frist: antwortet der Dienst nicht, zählt das auch
        state.again[app.id] = later(HOUR);
        if (!(await reach(host))) {
          console.warn(`HTTPS für ${host}: Zertifikat ist da, aber von aussen antwortet Port 443 nicht damit. Die App bleibt auf HTTP`);
          continue;
        }
        for (const obj of redirectManifests(app, host)) await deadline(apply(objects, obj));
        await show(app, host, true);
        delete state.again[app.id];
        open--;
      } else if (cert.status?.notAfter) {
        // abgelaufen; cert-manager versucht es weiter, und der Alarm läuft schon (src/cluster-health.ts)
        open++;
        if (!https) continue;
        await deadline(deleteIfExists(objects, 'traefik.io/v1alpha1', 'IngressRoute', `${name}-http`, namespaceOf(app.user)));
        await show(app, host, false);
      } else if (now - Date.parse(cert.metadata.creationTimestamp ?? '') < HOUR) {
        open++;
      } else {
        // nicht weiter warten: der Solver-Pod belegt Platz in der Quota des Users
        console.warn(`HTTPS für ${host}: kein Zertifikat nach einer Stunde, nächster Versuch in einem Tag: ${ready?.message ?? 'cert-manager antwortet nicht'}`);
        await remove(app.user, name);
        state.again[app.id] = later(DAY);
        delete state.started[app.id];
      }
    } catch (err) {
      console.warn(`HTTPS für ${host || key}: ${(err as Error).message}`);
    }
  }
  // Projekt gelöscht, während hier noch ein Durchgang lief
  for (const c of certs.values()) {
    await remove(c.metadata.namespace.replace('shipli-u-', ''), c.metadata.name).catch((err) => console.warn(`HTTPS, Rest von ${c.metadata.name}: ${(err as Error).message}`));
  }

  for (const { app, host } of queue) {
    const week = Object.values(state.started);
    if (open >= AT_ONCE || week.length >= PER_WEEK) break;
    if (week.filter((s) => s.user === app.user).length >= PER_USER) continue;
    open++;
    state.started[app.id] = { at: new Date(now).toISOString(), user: app.user };
    try {
      for (const obj of tlsManifests(metaOf(app), httpsOf(app.name), host, [{ ...ruleOf(host), services: [{ name: app.name, port: 80 }] }])) await deadline(apply(objects, obj));
    } catch (err) {
      console.warn(`HTTPS für ${host}: ${(err as Error).message}`);
    }
  }
}

const reachable = async (host: string) => (await measure(host, 'HTTPS', 2)).some((p) => p.trusted);

let next = 0;

/** Ruft die Messung (src/metrics.ts) jede Runde auf der führenden Replika auf, mit deren eigener Verbindung. */
export async function watchAppHttps(kc: KubeConfig, db: Sql): Promise<void> {
  if (!enabled() || Date.now() < next) return;
  next = Infinity;
  try {
    const state = (await loadState<State>(KEY, db)) ?? { started: {}, again: {} };
    await syncAppHttps(kc, db, await listApps(db), state, reachable);
    await saveState(KEY, state, db);
  } catch (err) {
    // ohne cert-manager (k3d) gibt es nichts zu tun
    if ((err as { code?: number }).code !== 404) console.warn(`HTTPS der Shipli-Adressen: ${(err as Error).message}`);
  } finally {
    next = Date.now() + MIN;
  }
}
