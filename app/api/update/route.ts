import { currentUser } from '../../session.ts';
import { updateState } from '../../../src/update.ts';

export async function GET() {
  const user = await currentUser();
  // 404 wie die Seite: Nicht-Admins sollen nicht erfahren, dass es das gibt
  if (!user?.is_admin) return Response.json({ error: 'Nicht gefunden' }, { status: 404 });
  return Response.json((await updateState()).run ?? null);
}
