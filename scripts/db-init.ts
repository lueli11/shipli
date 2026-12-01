import { sql } from '../src/db.ts';

// zwei Replikas starten gleichzeitig: CREATE … IF NOT EXISTS ist nicht sicher gegen parallele Läufe
await sql.begin(async (tx) => {
  await tx`SELECT pg_advisory_xact_lock(7461)`;
  await tx.file(new URL('../db/schema.sql', import.meta.url).pathname);
});
console.log('Schema angelegt');
await sql.end();
