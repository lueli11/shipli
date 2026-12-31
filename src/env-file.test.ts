import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeKeys, parseEnvFile } from './env-file.ts';

const env = (text: string) => parseEnvFile(text).env;

test('.env: Kommentare, export, Anführungszeichen, mehrzeilige Werte', () => {
  assert.deepEqual(env([
    '\uFEFF# Kommentar', '', 'EINFACH=wert', '  export MIT_EXPORT = wert mit Leerzeichen  ', 'LEER=', 'LEER_KOMMENTAR= # nichts',
    'KOMMENTAR=wert # weg', 'RAUTE=ab#cd', 'URL=postgres://u:p@h/d?a=b&c=d',
    'DOPPELT="a # b" # weg', "EINZEL='a\\nb \"c\"'", 'ZEILEN="a\\nb\\\\n \\"c\\""', 'SCHLUESSEL="-----BEGIN KEY-----', 'abc=', '', '# kein Kommentar', '-----END KEY-----"',
    "JSON='{\"a\": \"b\"}'", 'VERCEL="{"a":"b","c":1}"', 'BACKTICK=`it\'s`', 'ZWEIMAL=alt', 'ZWEIMAL=neu',
  ].join('\r\n')), {
    EINFACH: 'wert', MIT_EXPORT: 'wert mit Leerzeichen', LEER: '', LEER_KOMMENTAR: '', KOMMENTAR: 'wert', RAUTE: 'ab#cd', URL: 'postgres://u:p@h/d?a=b&c=d',
    DOPPELT: 'a # b', EINZEL: 'a\\nb "c"', ZEILEN: 'a\nb\\n "c"', SCHLUESSEL: '-----BEGIN KEY-----\nabc=\n\n# kein Kommentar\n-----END KEY-----',
    JSON: '{"a": "b"}', VERCEL: '{"a":"b","c":1}', BACKTICK: "it's", ZWEIMAL: 'neu',
  });
  assert.deepEqual(env(''), {});
});

test('.env: was Shipli selbst setzt, bleibt weg; Fehler nennen die Zeile, nie den Inhalt', () => {
  assert.deepEqual(parseEnvFile('PORT=8080\nA=1\nPORT=1'), { env: { A: '1' }, skipped: ['PORT'] });
  for (const [text, message] of [
    ['A=1\nGEHEIM', 'Zeile 2: erwartet wird NAME=Wert'],
    ['A=1\nGEHEIM-X=1', 'Zeile 2: Namen bestehen aus Buchstaben, Ziffern und _, nicht mit einer Ziffer am Anfang'],
    ['A=1\n\nB="GEHEIM\nC=2', 'Zeile 3: das Anführungszeichen am Schluss fehlt'],
  ]) assert.throws(() => parseEnvFile(text), { message });
});

test('.env: präparierter Text hält den Server nicht an', () => {
  const start = performance.now();
  for (const text of [`A="${'" '.repeat(100_000)}`, `A="${'\\"'.repeat(100_000)}`, `A='${"' ".repeat(100_000)}`, `A=${' #'.repeat(100_000)}`, `A=${' '.repeat(100_000)}x`, `${' '.repeat(100_000)}x`]) {
    try { parseEnvFile(text); } catch { /* egal, nur schnell */ }
  }
  assert.ok(performance.now() - start < 1000, `${Math.round(performance.now() - start)} ms`);
});

test('Variablen für den Build: bekannte Präfixe, mit Dockerfile alle', () => {
  const keys = ['API_KEY', 'MY_VITE_X', 'NEXT_PUBLIC_API', 'NEXT_TELEMETRY', 'PUBLIC_URL', 'RAILPACK_NODE_VERSION', 'VITE_API'];
  assert.deepEqual(buildTimeKeys(keys, false), ['NEXT_PUBLIC_API', 'PUBLIC_URL', 'RAILPACK_NODE_VERSION', 'VITE_API']);
  assert.deepEqual(buildTimeKeys(keys, true), keys);
});
