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
