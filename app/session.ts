import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { userBySession, type User } from '../src/auth.ts';

// __Host-: eine App unter derselben Hauptdomain kann es nicht setzen (Cookie-Tossing); verlangt secure, Path=/, kein Domain
const secure = process.env.NODE_ENV === 'production';
const COOKIE = `${secure ? '__Host-' : ''}shipli_session`;
const OPTIONS = { httpOnly: true, sameSite: 'lax', secure, path: '/' } as const;

export const sessionToken = async () => (await cookies()).get(COOKIE)?.value;

export async function currentUser(): Promise<User | undefined> {
  const token = await sessionToken();
  return token ? userBySession(token) : undefined;
}

export async function requireUser(): Promise<User> {
  const user = await currentUser();
  if (!user) redirect('/login');
  return user;
}

export async function setSessionCookie(token: string) {
  (await cookies()).set(COOKIE, token, { ...OPTIONS, maxAge: 30 * 24 * 3600 });
}

export async function takeSessionCookie(): Promise<string | undefined> {
  const store = await cookies();
  const token = store.get(COOKIE)?.value;
  // mit den Optionen: ohne secure verwirft der Browser das Löschen eines __Host--Cookies
  store.delete({ name: COOKIE, ...OPTIONS });
  return token;
}
