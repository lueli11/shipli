import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { qrCode } from './qr.ts';
import { base32, isTotpSecret, newTotpSecret, totp, totpStep } from './totp.ts';

// RFC 6238, Anhang B (SHA-1). Dort mit 8 Ziffern, die letzten 6 sind derselbe Code
const SECRET = base32(Buffer.from('12345678901234567890'));
const RFC: [seconds: number, code: string][] = [[59, '94287082'], [1111111109, '07081804'], [1111111111, '14050471'], [1234567890, '89005924'], [2000000000, '69279037'], [20000000000, '65353130']];

test('TOTP: Testwerte aus RFC 6238', () => {
  assert.equal(SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  for (const [seconds, code] of RFC) assert.equal(totp(SECRET, Math.floor(seconds / 30)), code.slice(2), String(seconds));
});

test('TOTP: gilt einen Schritt davor und danach, sonst nicht', () => {
  const now = 1234567890_000;
  const step = Math.floor(now / 30_000);
  for (const d of [-1, 0, 1]) assert.equal(totpStep(SECRET, totp(SECRET, step + d), now), step + d);
  for (const d of [-2, 2]) assert.equal(totpStep(SECRET, totp(SECRET, step + d), now), undefined);
  for (const code of ['', '12345', '1234567', 'abcdef', '１２３４５６']) assert.equal(totpStep(SECRET, code, now), undefined);
});

test('TOTP: jedes Geheimnis ist neu, und nur die eigene Form geht', () => {
  assert.ok(isTotpSecret(newTotpSecret()) && newTotpSecret() !== newTotpSecret());
  for (const secret of ['', 'A', `${SECRET}A`, SECRET.toLowerCase(), SECRET.replace('G', '1')]) assert.equal(isTotpSecret(secret), false);
});

// Der Hash gehört zu einem Bild, das jsQR und Chrome lesen konnten (Januar 2027). Ändert er sich, prüf das wieder
test('QR-Code: dasselbe Bild wie beim Test mit einem fremden Leser', () => {
  const code = qrCode(`otpauth://totp/Shipli:anna?secret=${SECRET}&issuer=Shipli`);
  assert.ok(code.length === 37 && code.every((row) => row.length === 37 && row.every((on) => typeof on === 'boolean')));
  assert.equal(createHash('sha256').update(code.map((row) => row.map(Number).join('')).join('\n')).digest('hex'), '5e7db5b17c1dfe4a743d8905c2ff154d86b67135f9ce331f87ac370db2c75829');
});

test('QR-Code: der längste Name passt, mehr ist ein Fehler statt ein kaputtes Bild', () => {
  qrCode(`otpauth://totp/Shipli:${'x'.repeat(20)}?secret=${SECRET}&issuer=Shipli`);
  assert.throws(() => qrCode('x'.repeat(107)), /zu viel/);
});
