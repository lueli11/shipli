// Entfernt den zweiten Faktor eines Kontos, wenn das Gerät und die Wiederherstellungscodes weg sind. Für andere User geht
// es auch in der Oberfläche unter „User“; das hier ist für den einzigen Admin. Danach reicht das Passwort, und alle
// Geräte sind abgemeldet. Gilt die Pflicht für Admins, richtet er beim nächsten Login einen neuen ein.
//   kubectl -n shipli-system exec deploy/shipli -- node scripts/remove-second-factor.ts <email>
import { removeSecondFactor } from '../src/auth.ts';
import { sql } from '../src/db.ts';

const email = process.argv[2]?.trim().toLowerCase();
if (!email) {
  console.error('Usage: node scripts/remove-second-factor.ts <email>');
  process.exit(2);
}
const [user] = await sql<{ id: number; name: string }[]>`SELECT id, name FROM users WHERE email = ${email}`;
if (!user) {
  console.error(`No account with the email ${email}`);
  process.exitCode = 1;
} else if (await removeSecondFactor(user.id)) console.log(`Second factor of ${user.name} removed, all devices are logged out. The password is enough for the next login.`);
else console.log(`${user.name} has no second factor. All devices are logged out.`);
await sql.end();
