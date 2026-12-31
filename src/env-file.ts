// Inhalt einer .env-Datei lesen. Läuft im Browser (Vorschau) und auf dem Server, darum ohne Importe aus Node.

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
// diese Namen setzt Shipli selbst im Build- oder App-Container
const RESERVED_ENV = new Set(['PORT', 'REPO', 'SHA', 'RAILPACK_VERSION', 'SHIPLI_ENV_KEYS', 'SHIPLI_GIT_TOKEN', 'BUILDKITD_FLAGS', 'SHIPLI_DOCKERFILE', 'SHIPLI_BUILD_ARGS', 'SHIPLI_BUILD_END']);

export function validateEnvKey(key: string): void {
  if (!ENV_KEY.test(key) || key.length > 100) throw new Error(`Variable "${key}": nur Buchstaben, Ziffern und _, nicht mit einer Ziffer am Anfang`);
  if (RESERVED_ENV.has(key)) throw new Error(`Variable "${key}" setzt Shipli selbst`);
}

// Railpack selbst und die Präfixe, deren Werte die Frameworks beim Build fest in den Code schreiben
const BUILD_ENV = /^(RAILPACK|NEXT_PUBLIC|VITE|PUBLIC|REACT_APP|VUE_APP|GATSBY|EXPO_PUBLIC)_/;

/** Variablen, die sicher schon der Build liest: ein Neustart ohne Build ändert an ihnen nichts. Ein Dockerfile bekommt alle als ARG. */
export const buildTimeKeys = (keys: string[], dockerfile: boolean): string[] => (dockerfile ? keys : keys.filter((k) => BUILD_ENV.test(k)));

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', '"': '"', '\\': '\\' };

/**
 * env: was gespeichert wird, bei doppelten Namen gilt der letzte Wert. skipped: Namen wie PORT, die Shipli selbst setzt;
 * sie stehen in vielen .env-Dateien und sollen den Rest nicht aufhalten. Fehler nennen nur die Zeile, nie ihren Inhalt.
 */
export function parseEnvFile(text: string): { env: Record<string, string>; skipped: string[] } {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const env = new Map<string, string>();
  const skipped = new Set<string>();
  for (let i = 0; i < lines.length; i++) {
    const at = i + 1;
    if (/^\s*(#|$)/.test(lines[i])) continue;
    const m = /^\s*(?:export\s+)?([^\s=#]+)\s*=(.*)$/.exec(lines[i]);
    if (!m) throw new Error(`Zeile ${at}: erwartet wird NAME=Wert`);
    const [, key] = m;
    if (!ENV_KEY.test(key) || key.length > 100) throw new Error(`Zeile ${at}: Namen bestehen aus Buchstaben, Ziffern und _, nicht mit einer Ziffer am Anfang`);
    let value = m[2].trim();
    const quote = value[0];
    if (quote === '"' || quote === "'" || quote === '`') {
      // Schluss ist erst ein Anführungszeichen am Zeilenende (oder vor einem Kommentar): Vercel schreibt JSON ungeschützt
      // in Anführungszeichen, KEY="{"a":1}"
      const close = new RegExp(quote === '"' ? '^((?:[^"\\\\]|\\\\.|"(?!\\s*(?:#.*)?$))*)"\\s*(?:#.*)?$' : `^(.*?)${quote}\\s*(?:#.*)?$`);
      const parts: string[] = [];
      let rest = m[2].trimStart().slice(1);
      for (;;) {
        const end = close.exec(rest);
        parts.push(end ? end[1] : rest);
        if (end) break;
        if (++i >= lines.length) throw new Error(`Zeile ${at}: das Anführungszeichen am Schluss fehlt`);
        rest = lines[i];
      }
      value = parts.join('\n');
      if (quote === '"') value = value.replace(/\\([nr"\\])/g, (_, c: string) => ESCAPES[c]);
    } else {
      value = value.replace(/(^|\s)#.*$/, '').trimEnd();
    }
    if (RESERVED_ENV.has(key)) skipped.add(key);
    else env.set(key, value);
  }
  return { env: Object.fromEntries(env), skipped: [...skipped] };
}
