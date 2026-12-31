import postgres from 'postgres';

/**
 * Fällt der Server mit der Primary hart aus, schliesst niemand die Verbindungen zu ihr, und Linux gibt sie erst nach rund
 * 16 min auf. So lange hingen alle Abfragen, und mit ihnen die Oberfläche (Test mit drei Servern, 31.12.2026). Darum gibt
 * eine Abfrage nach 30 s auf; antwortet die Datenbank danach auch auf den Abbruch nicht (5 s), schliesst postgres.js die
 * Verbindung und öffnet eine neue. Unbenutzte Verbindungen prüft keep_alive, eine tote ist nach etwa 20 s weg.
 * queryTimeout 0: ohne Grenze, für Arbeiten am Schema.
 */
export const openDb = (url: string, queryTimeout = 30): postgres.Sql => postgres(url, {
  onnotice: () => {},
  // nach einem Failover zeigt shipli-db-rw erst nach einigen Sekunden auf den neuen Primary; mit dem Standard (30 s)
  // hing jeder Versuch dazwischen eine halbe Minute (gemessen 01.12.2026: 18 s Ausfall nach der Umschaltung)
  connect_timeout: 5,
  query_timeout: queryTimeout,
  keep_alive: 10,
});

// verbindet erst bei der ersten Abfrage; global, damit next dev beim Neuladen keine Verbindungen stapelt
const g = globalThis as { shipliSql?: postgres.Sql };
export const sql = (g.shipliSql ??= openDb(process.env.DATABASE_URL as string));
