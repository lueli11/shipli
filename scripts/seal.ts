// Verschlüsselt, was noch im Klartext in der Datenbank steht (src/crypt.ts). Wiederholbar, infra/rollout.sh ruft es nach
// jedem Ausrollen auf. Mit „open“ zurück in Klartext: nötig vor dem Wechsel auf ein Image von vor Dezember 2026.
//   kubectl -n shipli-system exec deploy/shipli -- node scripts/seal.ts [open]
import { sql } from '../src/db.ts';
import { envAt, githubAt, isSealed, seal, totpAt, unseal } from '../src/crypt.ts';

const open = process.argv[2] === 'open';
let changed = 0;
const convert = (value: string, where: string) => {
  // auch was schon stimmt, einmal lesen: ein falscher Schlüssel soll hier auffallen und nicht beim nächsten Deploy
  const plain = unseal(value, where);
  if (isSealed(value) !== open) return value;
  const next = open ? plain : seal(plain, where);
  if (next !== value) changed++;
  return next;
};
await sql.begin(async (tx) => {
  for (const r of await tx<{ project_id: number; key: string; value: string }[]>`SELECT project_id, key, value FROM project_env ORDER BY project_id, key FOR UPDATE`) {
    const value = convert(r.value, envAt(r.project_id, r.key));
    if (value !== r.value) await tx`UPDATE project_env SET value = ${value} WHERE project_id = ${r.project_id} AND key = ${r.key}`;
  }
  for (const r of await tx<{ user_id: number; pem: string; webhook_secret: string }[]>`SELECT user_id, pem, webhook_secret FROM github_apps ORDER BY user_id FOR UPDATE`) {
    const pem = convert(r.pem, githubAt(r.user_id, 'pem'));
    const secret = convert(r.webhook_secret, githubAt(r.user_id, 'webhook_secret'));
    if (pem !== r.pem || secret !== r.webhook_secret) await tx`UPDATE github_apps SET pem = ${pem}, webhook_secret = ${secret} WHERE user_id = ${r.user_id}`;
  }
  for (const r of await tx<{ user_id: number; secret: string }[]>`SELECT user_id, secret FROM second_factors ORDER BY user_id FOR UPDATE`) {
    const secret = convert(r.secret, totpAt(r.user_id));
    if (secret !== r.secret) await tx`UPDATE second_factors SET secret = ${secret} WHERE user_id = ${r.user_id}`;
  }
});
console.log(open ? `${changed} values decrypted` : process.env.SHIPLI_DATA_KEY ? `${changed} values encrypted` : 'SHIPLI_DATA_KEY is missing, values stay in plain text');
await sql.end();
