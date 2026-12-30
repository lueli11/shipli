import { after } from 'next/server';
import { githubAppById, maySetStatuses, signedBody } from '../../../../src/github.ts';
import { startDeploysForPush, type Push } from '../../../../src/projects.ts';
import { sql } from '../../../../src/db.ts';

export async function POST(req: Request) {
  // jede App eines Users hat ihr eigenes Webhook-Secret; GitHub nennt die App im Header
  const app = await githubAppById(Number(req.headers.get('x-github-hook-installation-target-id')));
  const body = await signedBody(req, app?.webhook_secret);
  if (!app || body === undefined) {
    return new Response('Signatur ungültig', { status: 401 });
  }
  const event = req.headers.get('x-github-event');
  const payload = JSON.parse(body);

  if (event === 'installation' && payload.action === 'deleted') {
    await sql`UPDATE github_apps SET installation_id = NULL WHERE app_id = ${app.app_id}`;
  }
  if (event === 'installation' && payload.action === 'new_permissions_accepted') {
    await sql`UPDATE github_apps SET statuses = ${maySetStatuses(payload.installation)} WHERE app_id = ${app.app_id}`;
  }
  if (event === 'push') {
    // welcher Branch zählt, hängt am Projekt
    const started = await startDeploysForPush(app.user_id, payload as Push);
    after(() => Promise.all(started.map((d) => d.run())).then(() => {}));
    return Response.json({ deployments: started.map((d) => d.id) }, { status: 202 });
  }
  return new Response(null, { status: 204 });
}
