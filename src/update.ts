// Shipli aus der Oberfläche aktualisieren. Shipli selbst kann das nicht und soll es nicht können: wer deploy/shipli.yaml
// anwenden darf, hat den ganzen Cluster. Hier entsteht nur ein Auftrag ohne Version, Image oder Befehl. Ausführen tut ihn
// der Rechner mit dem Installer (install/check-update.sh), der dafür jede Minute nachfragt.
import { checkPassword, type User } from './auth.ts';
import { sql } from './db.ts';
import { update } from './version.ts';

export type UpdateRun = { id: number; status: 'waiting' | 'running' | 'done' | 'failed'; version: string | null; automatic: boolean; log: string; created_at: Date; finished_at: Date | null; stalled: boolean };

/** ready: der Rechner mit dem Installer hat sich in den letzten fünf Minuten gemeldet; während eines Updates tut er es dort. */
export async function updateState(): Promise<{ ready: boolean; auto: boolean; run?: UpdateRun }> {
  const [[s], [run]] = await Promise.all([
    sql<{ ready: boolean; auto: boolean }[]>`SELECT
      coalesce((SELECT (value #>> '{}')::timestamptz > now() - interval '5 minutes' FROM settings WHERE key = 'updater'), false) AS ready,
      coalesce((SELECT value = 'true' FROM settings WHERE key = 'auto-update'), false) AS auto`,
    sql<UpdateRun[]>`SELECT id, status, version, automatic, log, created_at, finished_at, alive_at < now() - interval '5 minutes' AS stalled FROM updates ORDER BY id DESC LIMIT 1`,
  ]);
  return { ...s, run };
}

export async function startUpdate(admin: User, password: string, code: string, newest = update): Promise<void> {
  if (!admin.is_admin) throw new Error('Nur Admins dürfen das');
  await checkPassword(admin, password, code);
  if (!(await newest())) throw new Error('Es gibt keine neuere Version');
  if (!(await updateState()).ready) throw new Error('Der Rechner, auf dem du Shipli installiert hast, meldet sich nicht');
  const [row] = await sql`INSERT INTO updates DEFAULT VALUES ON CONFLICT DO NOTHING RETURNING id`;
  if (!row) throw new Error('Es läuft schon ein Update');
}

export async function setAutoUpdate(admin: User, on: boolean): Promise<void> {
  if (!admin.is_admin) throw new Error('Nur Admins dürfen das');
  await sql`INSERT INTO settings (key, value) VALUES ('auto-update', ${sql.json(on)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}
