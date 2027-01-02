// QR-Code für den zweiten Faktor, selbst gezeichnet: das Geheimnis darf an keinen fremden Dienst, und eine Abhängigkeit
// lohnt sich für einen einzigen kurzen Text nicht. Läuft auch im Browser, darum ohne Buffer.
// shortcut: nur Version 5 mit Stufe L und Maske 0, also höchstens 106 Byte; für längere Texte braucht es mehrere Blöcke

const SIZE = 37;
const DATA = 108; // Codewörter mit Inhalt
const EC = 26; // Codewörter zur Fehlerkorrektur
const FORMAT = '111011111000100'; // Stufe L, Maske 0 (ISO 18004, Anhang C)

/** Reed-Solomon über GF(256) mit dem Polynom 0x11d. */
function errorCorrection(data: number[]): number[] {
  const mul = (a: number, b: number) => {
    let r = 0;
    for (; b; b >>= 1, a = (a << 1) ^ (a & 128 ? 0x11d : 0)) if (b & 1) r ^= a;
    return r;
  };
  let generator = [1];
  for (let i = 0, root = 1; i < EC; i++, root = mul(root, 2)) {
    const shifted = [...generator, 0];
    generator.forEach((g, j) => { shifted[j + 1] ^= mul(g, root); });
    generator = shifted;
  }
  const rest = [...data, ...Array<number>(EC).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const factor = rest[i];
    generator.forEach((g, j) => { rest[i + j] ^= mul(g, factor); });
  }
  return rest.slice(data.length);
}

/** Zeilen von oben nach unten, true ist schwarz. */
export function qrCode(text: string): boolean[][] {
  const bytes = [...new TextEncoder().encode(text)];
  if (bytes.length > DATA - 2) throw new RangeError(`QR: ${bytes.length} Byte sind zu viel`);
  const bin = (n: number) => n.toString(2).padStart(8, '0');
  // 0100: Bytes, dann die Länge, der Inhalt und das Ende; der Rest wird mit EC und 11 aufgefüllt
  const head = `0100${[bytes.length, ...bytes].map(bin).join('')}0000`.match(/.{8}/g)!.map((b) => parseInt(b, 2));
  const data = Array.from({ length: DATA }, (_, i) => head[i] ?? ((i - head.length) % 2 ? 0x11 : 0xec));
  const bits = [...data, ...errorCorrection(data)].map(bin).join('');

  const grid: (boolean | undefined)[][] = Array.from({ length: SIZE }, () => Array<boolean | undefined>(SIZE).fill(undefined));
  // Quadrate im Quadrat um eine Mitte: die drei grossen Ecken (mit weissem Rand) und das kleine unten rechts
  const target = (row: number, col: number, radius: number, white: number[]) => {
    for (let r = -radius; r <= radius; r++) for (let c = -radius; c <= radius; c++) {
      if (grid[row + r]?.[col + c] !== undefined || !grid[row + r] || col + c < 0 || col + c >= SIZE) continue;
      grid[row + r][col + c] = !white.includes(Math.max(Math.abs(r), Math.abs(c)));
    }
  };
  for (const [r, c] of [[3, 3], [3, SIZE - 4], [SIZE - 4, 3]]) target(r, c, 4, [2, 4]);
  target(30, 30, 2, [1]);
  for (let i = 8; i < SIZE - 8; i++) grid[6][i] = grid[i][6] = i % 2 === 0;
  // die Angaben zu Stufe und Maske stehen zweimal da
  [...FORMAT].forEach((b, i) => {
    const [r1, c1] = i < 8 ? [8, i < 6 ? i : i + 1] : [i === 8 ? 7 : 14 - i, 8];
    const [r2, c2] = i < 7 ? [SIZE - 1 - i, 8] : [8, SIZE - 15 + i];
    grid[r1][c1] = grid[r2][c2] = b === '1';
  });
  grid[SIZE - 8][8] = true;

  // Inhalt in Spaltenpaaren von rechts, abwechselnd hinauf und hinunter; Spalte 6 ist belegt
  let n = 0;
  let up = true;
  for (let right = SIZE - 1; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let i = 0; i < SIZE; i++) for (const col of [right, right - 1]) {
      const row = up ? SIZE - 1 - i : i;
      if (grid[row][col] === undefined) grid[row][col] = (bits[n++] === '1') !== ((row + col) % 2 === 0);
    }
  }
  return grid as boolean[][];
}
