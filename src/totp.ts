import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Codes aus der Authenticator-App: TOTP nach RFC 6238 mit dem, was alle Apps können (SHA-1, 30 Sekunden, 6 Ziffern).

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30_000;

/** Base32 (RFC 4648) ohne Auffüllen; nur für Längen, die ohne Rest aufgehen (5, 10, 20 Byte). */
export function base32(bytes: Buffer): string {
  const bits = [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  return bits.match(/.{5}/g)!.map((b) => ALPHABET[parseInt(b, 2)]).join('');
}

function fromBase32(text: string): Buffer {
  const bits = [...text].map((c) => ALPHABET.indexOf(c).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
}

/** 160 Bit, so lang wie der Hash (RFC 4226, 4). */
export const newTotpSecret = (): string => base32(randomBytes(20));
export const isTotpSecret = (secret: string): boolean => /^[A-Z2-7]{32}$/.test(secret);

export function totp(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** Zeitschritt, zu dem der Code gehört; einer davor und danach gilt auch, weil Uhren abweichen. */
export function totpStep(secret: string, code: string, now: number): number | undefined {
  if (!/^\d{6}$/.test(code)) return undefined;
  const step = Math.floor(now / STEP_MS);
  return [step, step - 1, step + 1].find((s) => timingSafeEqual(Buffer.from(totp(secret, s)), Buffer.from(code)));
}
