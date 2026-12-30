// Normale Ansicht des Build-Logs wie bei Coolify: Schritte und Fehler, den Rest nur im Debug-Modus.
// Eigene Datei ohne Server-Importe, weil die Seite sie im Browser braucht.
const STEP = '▸ ';
const FAIL = '✖ ';
// Abgebrochen: so endet das Log, wenn die Replika ausfiel (failStaleDeploys)
const ERROR = /^Abgebrochen: |\berror\b|failed to|did not complete successfully/i;
const CONTEXT = 30;
// Das Log schreibt der Build des Users. Ohne Grenze hielte eines voller „▸ “ den Server für alle an; es bleibt das Neueste
const MAX_LINES = 1000;
const MAX_CHARS = 100_000;
const MAX_LINE = 10_000;

/** Stand der Ansicht nach dem Anfang des Logs. Der Server gibt ihn der Seite mit, der Browser hängt nur an, was neu ist. */
export type LogView = {
  kept: string[]; // gezeigte Zeilen vor recent
  recent: { line: string; keep: boolean }[]; // die letzten Rohzeilen, ein Fehlschlag danach zeigt sie noch
  partial: string; // letzte Zeile, solange ihr Ende fehlt
  count: number; // alle Zeilen mit Inhalt
};

/** Hängt ein Stück Log an; es darf mitten in einer Zeile enden. */
export function appendLog(view: LogView, chunk: string): LogView {
  const lines = (view.partial + chunk).split('\n');
  const partial = lines.pop()!.slice(0, MAX_LINE + 1);
  const kept = [...view.kept];
  const recent = view.recent.map((r) => ({ ...r }));
  let count = view.count;
  for (const full of lines) {
    const line = full.length > MAX_LINE ? `${full.slice(0, MAX_LINE)}…` : full;
    const fail = line.startsWith(FAIL);
    // bei einem Fehlschlag die Rohzeilen davor zeigen, sonst sieht man die Ursache nicht
    if (fail) for (const r of recent) r.keep = true;
    const filled = line.trim() !== '';
    recent.push({ line, keep: fail || filled && (line.startsWith(STEP) || ERROR.test(line)) });
    if (filled) count++;
    if (recent.length > CONTEXT) {
      const old = recent.shift()!;
      if (old.keep && old.line.trim()) kept.push(old.line);
    }
  }
  return { kept: newest(kept), recent, partial, count };
}

/** Die neuesten Zeilen, so viele in die Grenzen passen. */
function newest(lines: string[]): string[] {
  let from = lines.length;
  for (let chars = 0; from > 0 && lines.length - from < MAX_LINES; from--) {
    chars += lines[from - 1].length + 1;
    if (chars > MAX_CHARS) break;
  }
  return lines.slice(from);
}

export const viewOf = (log: string): LogView => appendLog({ kept: [], recent: [], partial: '', count: 0 }, log);

/** Was die Seite zeigt; die letzte Zeile zählt mit, auch wenn ihr Ende noch fehlt. */
export function showLog(view: LogView): { text: string; hidden: number } {
  const { kept, recent, count } = appendLog(view, '\n');
  const shown = newest([...kept, ...recent.filter((r) => r.keep && r.line.trim()).map((r) => r.line)]);
  return { text: shown.join('\n'), hidden: count - shown.length };
}

export const summarizeLog = (log: string) => showLog(viewOf(log));

/** Stand eines fertigen Builds: es kommt nichts mehr dazu, also nur, was die Seite zeigt. */
export function finalView(log: string): LogView {
  const { text, hidden } = summarizeLog(log);
  const kept = text ? text.split('\n') : [];
  return { kept, recent: [], partial: '', count: kept.length + hidden };
}
