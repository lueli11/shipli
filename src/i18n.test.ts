import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { EN } from './en.ts';
import { LANGUAGES, isLang, pickLang, translateLog, translator } from './i18n.ts';

const en = translator('en');

test('Sprache: Cookie vor Browser, sonst Englisch', () => {
  assert.equal(pickLang(undefined, 'de-CH,de;q=0.9,en;q=0.8'), 'de');
  assert.equal(pickLang(undefined, 'en-US,en;q=0.9,de;q=0.8'), 'en');
  assert.equal(pickLang(undefined, 'fr-CH,fr;q=0.9,de;q=0.3,en;q=0.5'), 'en');
  assert.equal(pickLang(undefined, null), 'en');
  assert.equal(pickLang('de', 'en-US'), 'de');
  assert.equal(pickLang('xx', 'de'), 'de');
  assert.equal(pickLang('xx', 'fr-FR,fr;q=0.9'), 'en');
});

test('Sprachenliste: jede Sprache einmal, mit Name und Locale', () => {
  assert.deepEqual(LANGUAGES.map((l) => l.code), ['de', 'en']);
  assert.equal(new Set(LANGUAGES.map((l) => l.code)).size, LANGUAGES.length);
  for (const language of LANGUAGES) {
    assert.ok(language.name && language.locale, language.code);
    assert.equal(translator(language.code).lang, language.code);
    assert.equal(translator(language.code).locale, language.locale);
    assert.equal(isLang(language.code), true);
  }
  assert.equal(isLang('xx'), false);
  assert.equal(isLang(undefined), false);
});

test('fertige Meldungen mit Werten', () => {
  assert.equal(en('Passwort braucht mindestens 10 Zeichen'), 'The password needs at least 10 characters');
  assert.equal(en('Ordner und Datenbanken dürfen zusammen 2 GB haben, frei sind noch 1 GB; im Cluster-Modus zählt die Datenbank doppelt (4 GB). Frag den Admin nach mehr.'),
    'Folders and databases may have 2 GB together, 1 GB is still free; in cluster mode the database counts twice (4 GB). Ask the admin for more.');
  // auch die Werte werden übersetzt, User-Eingaben bleiben
  assert.equal(en('RAM, Speicher schon jetzt über der neuen Grenze. Laufende Apps bleiben, der nächste Deploy scheitert.'),
    'RAM, Storage already above the new limit. Running apps stay up, the next deploy will fail.');
  assert.equal(en('Projekt "shop (1)" gibt es schon'), 'Project "shop (1)" already exists');
  assert.equal(en('Pfad "/usr" geht nicht, /usr braucht der Container selbst'), 'Path "/usr" is not allowed, the container itself needs /usr');
  assert.equal(en('etwas Unbekanntes'), 'etwas Unbekanntes');
  assert.equal(translator('de')('{0} von {1} Nodes bereit', 1, 3), '1 von 3 Nodes bereit');
});

// t() läuft ohne Login über fremden Text (/login?error=…). Als Regex mit mehreren Platzhaltern wuchs die Zeit kubisch:
// 14 000 Zeichen hielten den ganzen Server 12 s an
test('präparierter Text hält den Server nicht an', () => {
  const start = performance.now();
  for (const text of [' ·  von '.repeat(1750), ' muss zwischen  und '.repeat(700), 'App startet nicht: '.repeat(50_000), `▸ ${' ·  von '.repeat(50_000)}`]) {
    en(text);
    translateLog(text, en);
  }
  assert.ok(performance.now() - start < 1000, `${Math.round(performance.now() - start)} ms`);
});

test('Build-Log: nur Zeilen von Shipli', () => {
  assert.equal(translateLog('▸ Image bauen\nImage bauen\n✖ Build ohne Digest\n▸ Läuft nach 1:05 min: http://a.b\n', en),
    '▸ Building the image\nImage bauen\n✖ Build without digest\n▸ Running after 1:05 min: http://a.b\n');
});

test('gleiche Platzhalter in beiden Sprachen', () => {
  const slots = (s: string) => [...s.matchAll(/\{\d\}/g)].map((m) => m[0]).sort().join();
  for (const [de, text] of Object.entries(EN)) assert.equal(slots(text), slots(de), de);
});

// Alles, was mit t('…') gezeigt oder in src/ als Fehler geworfen wird, braucht einen Eintrag
test('jeder Text hat eine Übersetzung', () => {
  const missing: string[] = [];
  const same = /^DoH /; // heisst in beiden Sprachen gleich
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [`${dir}/${e.name}`] : []);
  // ${…} wird zu einem Wert, den der Platzhalter annimmt
  const sample = (n: ts.Node) => (ts.isStringLiteralLike(n) ? n.text
    : ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map((s) => `7${s.literal.text}`).join('') : undefined);
  for (const file of [...walk('app'), ...walk('src')]) {
    // mcp spricht nur Englisch, metrics und zot-sync schreiben nur ins Log des Servers
    if (['src/mcp.ts', 'src/metrics.ts', 'src/zot-sync.ts'].includes(file)) continue;
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const check = (arg?: ts.Node) => {
      if (arg && ts.isConditionalExpression(arg)) { check(arg.whenTrue); check(arg.whenFalse); return; }
      const text = arg && sample(arg)?.trim();
      if (text && !same.test(text) && !Object.hasOwn(EN, text) && en(text) === text) missing.push(`${file}: ${text}`);
    };
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && n.expression.getText() === 't') check(n.arguments[0]);
      if (ts.isNewExpression(n) && n.expression.getText() === 'Error') check(n.arguments?.[0]);
      // Schritte im Build-Log: `${STEP}Image bauen`; der Schluss von „Läuft nach“ ist zusammengesetzt
      if (ts.isTemplateExpression(n) && n.templateSpans[0].expression.getText() === 'STEP') {
        const text = sample(n)!.trim().slice(1);
        if (!text.startsWith('Läuft nach') && en(text) === text) missing.push(`${file}: ${text}`);
      }
      ts.forEachChild(n, visit);
    };
    visit(source);
  }
  assert.deepEqual(missing, []);
});
