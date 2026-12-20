import { test } from 'node:test';
import assert from 'node:assert/strict';
import config from '../next.config.ts';

// SameSite=Lax hält nur fremde Hauptdomains ab: eine App unter derselben Hauptdomain könnte Shipli unsichtbar über ihre
// eigenen Knöpfe legen, und der Klick landete eingeloggt in Shipli
test('Shipli lässt sich auf keiner Seite in einen Rahmen einbetten', async () => {
  const rules = (await config.headers?.()) ?? [];
  const all = rules.find((r) => r.source === '/:path*');
  assert.deepEqual(all?.headers, [{ key: 'Content-Security-Policy', value: "frame-ancestors 'none'" }]);
});

test('HSTS für Shipli selbst, nicht für die Domains der User', async () => {
  const rule = ((await config.headers?.()) ?? []).find((r) => r.headers.some((h) => h.key === 'Strict-Transport-Security'))!;
  assert.deepEqual(rule.headers, [{ key: 'Strict-Transport-Security', value: 'max-age=31536000' }]);
  const source = new RegExp(`^${rule.source}$`);
  for (const path of ['/', '/login', '/api/mcp']) assert.match(path, source);
  assert.doesNotMatch('/api/google/google1a2b3c4d5e6f7a8b.html', source);
});
