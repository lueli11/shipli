import { currentUser } from '../../../session.ts';
import { getDeployment, getLogSince } from '../../../../src/projects.ts';

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await currentUser();
  if (!user) return Response.json({ error: 'Nicht angemeldet' }, { status: 401 });
  const id = Number((await ctx.params).id);
  const q = new URL(req.url).searchParams;
  const after = q.get('after');
  // ohne after fragt eine Seite, die noch vom alten Stand offen ist
  const deployment = after === null ? await getDeployment(user.id, id) : await getLogSince(user.id, id, Number(after), q.get('mark') ?? '');
  if (!deployment) return Response.json({ error: 'Nicht gefunden' }, { status: 404 });
  return Response.json(deployment);
}
