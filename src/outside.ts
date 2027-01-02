import type { T } from './i18n.ts';

// Test von aussen: Rechner irgendwo im Internet rufen die Adresse auf (Globalping von jsDelivr, frei und ohne Konto).
// Shipli selbst kann das nicht: kube-proxy fängt die öffentliche IP im Cluster ab. Auch der Browser zählt nicht, er
// sitzt oft im selben Netz. Der Dienst erfährt nur den Hostnamen. Ohne Konto ist nur der Pfad / erlaubt.
const API = 'https://api.globalping.io/v1/measurements';
const DOWN = 'Der Test von aussen ging gerade nicht (Globalping antwortet nicht). Versuch es später nochmals.';

/** Antwort eines Rechners; status fehlt, wenn er keine Verbindung bekam. */
export type Probe = { from: string; status?: number; trusted?: boolean; location?: string; body?: string };
export type Measure = (host: string, protocol: 'HTTPS' | 'HTTP', count: number) => Promise<Probe[]>;

type Raw = {
  probe: { country: string };
  result: { status: string; failureSource?: string; statusCode?: number | null; headers?: Record<string, string | string[]>; rawBody?: string | null; tls?: { authorized: boolean } | null };
};

/** Nur was etwas über das Ziel sagt: fällt der messende Rechner selbst aus, zählt er nicht. */
export function readProbes(results: Raw[]): Probe[] {
  return results
    .filter(({ result: r }) => r.status === 'finished' || (r.status === 'failed' && r.failureSource === 'target'))
    .map(({ probe, result: r }) => ({
      from: probe.country, status: r.statusCode ?? undefined, trusted: r.tls?.authorized,
      location: [r.headers?.location].flat()[0], body: r.rawBody ?? undefined,
    }));
}

export const measure: Measure = async (host, protocol, count) => {
  const call = async (url: string, init?: RequestInit) => {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(8000) }).catch(() => { throw new Error(DOWN); });
    if (res.status === 429) throw new Error('Zu viele Tests von aussen in der letzten Stunde. Versuch es später nochmals.');
    if (!res.ok) throw new Error(DOWN);
    return res.json();
  };
  const { id } = await call(API, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'http', target: host, limit: count, measurementOptions: { protocol, request: { method: 'GET' } } }),
  }) as { id: string };
  // ein geschlossener Port braucht 15 s bis zur Antwort
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const { status, results } = await call(`${API}/${id}`) as { status: string; results: Raw[] };
    if (status === 'in-progress') continue;
    const probes = readProbes(results);
    if (probes.length) return probes;
    break;
  }
  throw new Error(DOWN);
};

/** Ruft https:// und http:// von aussen auf. shipli: dort muss die Login-Seite antworten, sonst irgendeine App. */
export async function testOutside(host: string, shipli: boolean, t: T, run: Measure = measure): Promise<{ ok: boolean; text: string }> {
  const [https, http] = await Promise.all([run(host, 'HTTPS', 2), run(host, 'HTTP', 1)]);
  const no = (text: string) => ({ ok: false, text });
  const hit = https.find((p) => p.trusted) ?? https.find((p) => p.status);
  const open80 = http.some((p) => p.status);
  if (!hit?.status) {
    return no(open80
      ? t('Von aussen ist Port 443 zu, Port 80 ist offen. Leite im Router auch 443 auf Shipli weiter.')
      : t('Von aussen kommt niemand durch: Port 80 und 443 sind zu. Leite beide im Router auf Shipli weiter.'));
  }
  if (!open80) {
    return no(hit.trusted
      ? t('HTTPS geht von aussen, aber Port 80 ist zu. Ohne ihn lässt sich das Zertifikat nicht erneuern.')
      : t('Von aussen ist Port 80 zu, Port 443 ist offen. Ohne Port 80 gibt es kein Zertifikat.'));
  }
  if (!hit.trusted) return no(t('Port 80 und 443 sind offen, aber das Zertifikat gilt noch nicht. Nach einer Änderung dauert das ein paar Minuten.'));
  if (shipli && !(hit.status >= 300 && hit.status < 400 && /\/login$/.test(hit.location ?? ''))) {
    return no(t('Unter {0} antwortet von aussen nicht Shipli (HTTP {1})', host, hit.status));
  }
  // so antwortet Traefik, wenn hinter der Domain nichts läuft
  if (hit.status === 404 && hit.body?.startsWith('404 page not found')) return no(t('{0} kommt bei Shipli an, aber dort läuft noch keine App (404)', host));
  if (hit.status >= 500) return no(t('{0} ist von aussen erreichbar, aber die App antwortet mit Fehler {1}', host, hit.status));
  return { ok: true, text: t('{0} ist von aussen erreichbar (getestet aus {1})', host, [...new Set(https.filter((p) => p.trusted).map((p) => p.from))].join(', ')) };
}
