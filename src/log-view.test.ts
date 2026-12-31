import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendLog, finalView, showLog, summarizeLog, viewOf } from './log-view.ts';
import { FAIL, STEP } from './deploy.ts';

test('Normale Log-Ansicht: Schritte und Fehler, Rauschen weg', () => {
  const log = [`${STEP}Commit abc`, 'fetch 1', '#5 writing layer sha256:1', '', `${STEP}Läuft`].join('\n');
  assert.deepEqual(summarizeLog(log), { text: `${STEP}Commit abc\n${STEP}Läuft`, hidden: 2 });
});

test('Bei einem Fehlschlag kommen die Zeilen davor mit', () => {
  const raw = Array.from({ length: 50 }, (_, i) => `zeile ${i}`);
  const log = [`${STEP}Image bauen`, ...raw, 'ERROR: failed to solve', `${FAIL}Build fehlgeschlagen`].join('\n');
  const { text } = summarizeLog(log);
  assert.ok(text.includes('ERROR: failed to solve'));
  assert.ok(text.includes('zeile 49') && text.includes('zeile 21') && !text.includes('zeile 19'));
  assert.ok(text.startsWith(`${STEP}Image bauen`));
});

test('Abgebrochener Deploy: der Grund steht in der normalen Ansicht', () => {
  const reason = 'Abgebrochen: die Shipli-Replika, die den Deploy ausführte, antwortet nicht mehr. Einfach neu deployen.';
  assert.deepEqual(summarizeLog(`${STEP}Image bauen\n#5 läuft\n${reason}\n`), { text: `${STEP}Image bauen\n${reason}`, hidden: 1 });
});

/** Die Ansicht in einem Durchgang über das ganze Log, wie sie vor dem Nachladen in Stücken war. */
function wholeSummary(log: string) {
  const lines = log.split('\n');
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (l.startsWith(STEP) || l.startsWith(FAIL) || /\berror\b|failed to|did not complete successfully/i.test(l)) keep.add(i);
    if (l.startsWith(FAIL)) for (let j = Math.max(0, i - 30); j < i; j++) keep.add(j);
  });
  const shown = lines.filter((l, i) => keep.has(i) && l.trim());
  return { text: shown.join('\n'), hidden: lines.filter((l) => l.trim()).length - shown.length };
}

test('Stück für Stück ergibt dieselbe Ansicht wie das ganze Log, wo auch immer die Schnitte liegen', () => {
  let seed = 1;
  const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const kinds = ['rauschen', 'zeile', 'mehr ✖ davon', '', '  ', 'Zürich 🚀', `${STEP}Schritt`, `${FAIL}Fehlschlag`, 'ERROR: x', 'failed to y'];
  for (let k = 0; k < 300; k++) {
    const log = Array.from({ length: random(150) }, () => kinds[random(10) ? random(6) : random(kinds.length)]).join('\n') + (random(2) ? '\n' : '');
    let view = viewOf('');
    for (let at = 0; at < log.length;) {
      const to = Math.min(log.length, at + 1 + random(200));
      // der erste Stand kommt als JSON vom Server
      view = JSON.parse(JSON.stringify(appendLog(view, log.slice(at, to))));
      at = to;
      assert.deepEqual(showLog(view), wholeSummary(log.slice(0, at)));
    }
    assert.deepEqual(showLog(finalView(log)), wholeSummary(log));
  }
});

test('Ein Log voller Schritte oder mit einer riesigen Zeile bleibt begrenzt, gezeigt wird das Ende', () => {
  for (const line of [`${STEP}x`, `${FAIL}a`, `${STEP}${'lang '.repeat(100)}`, `${FAIL}${'a, '.repeat(20_000)}`]) {
    const count = Math.ceil(1_000_000 / line.length);
    const log = `${`${line}\n`.repeat(count)}${STEP}Ende`;
    const { text, hidden } = summarizeLog(log);
    assert.ok(text.length <= 100_000 && text.endsWith(`\n${STEP}Ende`));
    assert.equal(hidden, count + 1 - text.split('\n').length);
    assert.ok(JSON.stringify(viewOf(log)).length < 500_000);
    let view = viewOf('');
    for (let at = 0; at < log.length; at += 77_777) view = appendLog(view, log.slice(at, at + 77_777));
    assert.deepEqual(showLog(view), { text, hidden });
  }
});
