// Prüft, ob die stündlichen Backups wirklich ankommen (infra/backup.yaml). Gemessen wird das Ergebnis, nicht der Job:
// Longhorn trägt bei jedem Volume den Zeitpunkt des letzten fertigen Backups ein, der CronJob den letzten guten Dump.

export type Source = { name: string; created: Date; last?: Date };
export type Problem = { name: string; hours: number; never: boolean };

const MAX_HOURS = 2;

/** Alles, dessen letztes Backup älter als 2 h ist; ein neues Volume hat so lange Zeit für sein erstes. */
export function overdue(sources: Source[], now: Date): Problem[] {
  return sources
    .map((s) => ({ name: s.name, never: !s.last, hours: Math.floor((now.getTime() - (s.last ?? s.created).getTime()) / 3600_000) }))
    .filter((p) => p.hours >= MAX_HOURS);
}

/** Der Wächter läuft stündlich und merkt sich nichts: melden beim ersten Mal, danach einmal am Tag um 07 Uhr UTC. */
export const announce = (problems: Problem[], now: Date) =>
  problems.some((p) => p.hours === MAX_HOURS) || (problems.length > 0 && now.getUTCHours() === 7);

export const message = (problems: Problem[]) =>
  problems.map((p) => `${p.name}: ${p.never ? 'no backup yet' : `last backup ${p.hours} h ago`}`).join('\n');
