import postgres from 'postgres';

// verbindet erst bei der ersten Abfrage; global, damit next dev beim Neuladen keine Verbindungen stapelt
const g = globalThis as { shipliSql?: postgres.Sql };
export const sql = (g.shipliSql ??= postgres(process.env.DATABASE_URL as string, {
  onnotice: () => {},
  // nach einem Failover zeigt shipli-db-rw erst nach einigen Sekunden auf den neuen Primary; mit dem Standard (30 s)
  // hing jeder Versuch dazwischen eine halbe Minute (gemessen 01.12.2026: 18 s Ausfall nach der Umschaltung)
  connect_timeout: 5,
}));
