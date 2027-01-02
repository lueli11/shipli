import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

// Variablen der Projekte, Schlüssel der GitHub Apps und Geheimnisse des zweiten Faktors liegen verschlüsselt in der
// Datenbank, damit ein Dump oder eine Sicherung allein nichts verrät. Der Schlüssel SHIPLI_DATA_KEY kommt aus dem Secret
// shipli-daten (infra/secrets.sh); ohne ihn (lokal) bleibt alles im Klartext. Bestehende Werte verschlüsselt scripts/seal.ts.
const PREFIX = 'shipli-enc-v1:';

const dataKey = () => {
  const key = process.env.SHIPLI_DATA_KEY;
  return key ? createHash('sha256').update(key).digest() : undefined;
};

export const isSealed = (value: string): boolean => value.startsWith(PREFIX);

/** where: wo der Wert steht (Tabelle, Zeile, Feld). Er lässt sich nur dort wieder öffnen, also nicht in eine fremde Zeile kopieren. */
export function seal(value: string, where: string): string {
  const key = dataKey();
  if (!key) return value;
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(where));
  return PREFIX + Buffer.concat([iv, c.update(value, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}

export function unseal(value: string, where: string): string {
  if (!isSealed(value)) return value;
  try {
    const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
    const d = createDecipheriv('aes-256-gcm', dataKey()!, raw.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(where)).setAuthTag(raw.subarray(-16));
    return Buffer.concat([d.update(raw.subarray(12, -16)), d.final()]).toString('utf8');
  } catch {
    throw new Error('Gespeicherter Wert lässt sich nicht entschlüsseln. Der Admin muss SHIPLI_DATA_KEY prüfen.');
  }
}

export const envAt = (projectId: number, key: string): string => `project_env/${projectId}/${key}`;
export const githubAt = (userId: number, field: 'pem' | 'webhook_secret'): string => `github_apps/${userId}/${field}`;
export const totpAt = (userId: number): string => `second_factors/${userId}/secret`;
