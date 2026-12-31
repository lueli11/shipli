import { sql } from '../src/db.ts';

// zwei Replikas starten gleichzeitig: CREATE … IF NOT EXISTS ist nicht sicher gegen parallele Läufe
await sql.begin(async (tx) => {
  await tx`SELECT pg_advisory_xact_lock(7461)`;
  await tx.file(new URL('../db/schema.sql', import.meta.url).pathname);
});
// eigene Transaktion: auf Millionen Messwerten dauert ein Index Sekunden, und oben sind users und deployments bis zum
// Commit gesperrt. Hier wartet nur, wer Messwerte schreibt
await sql.begin(async (tx) => {
  await tx`SELECT pg_advisory_xact_lock(7461)`;
  await tx`CREATE INDEX IF NOT EXISTS node_metrics_at ON node_metrics (at)`;
  await tx`CREATE INDEX IF NOT EXISTS pod_metrics_project ON pod_metrics (user_id, project, at)`;
});
console.log('Schema angelegt');
await sql.end();
