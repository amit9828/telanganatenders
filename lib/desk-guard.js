import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { getToken } from 'next-auth/jwt';
import { IMPERSONATION_COOKIE, impersonationAllows, isMdSessionCookie, readImpersonation } from '@/lib/desk-cookie';
import { canEnterDesk, deskOf } from '@/lib/desk-of';

export async function readDeskSession() {
  const jar = cookies();
  const secret = process.env.NEXTAUTH_SECRET;
  const req = { cookies: jar, headers: {} };
  let token = await getToken({ req, secret });
  if (!token) token = await getToken({ req, secret, secureCookie: false });
  const mdCookie = await isMdSessionCookie(jar.get('tt_md_session')?.value);
  const tokenDesk = deskOf(token);
  const desk = mdCookie ? 'md' : tokenDesk;
  const authed = Boolean(token?.email || token?.emp_id || mdCookie);
  return { token, desk, tokenDesk, mdCookie, authed, jar };
}

export async function assertDesk(kind) {
  const { token, tokenDesk, mdCookie, authed, jar } = await readDeskSession();
  let ok = canEnterDesk(kind, { tokenDesk, mdCookie, authed });
  if (!ok && (kind === 'tl' || kind === 'bo')) {
    ok = impersonationAllows(token, await readImpersonation(jar.get(IMPERSONATION_COOKIE)?.value), kind, tokenDesk);
  }
  if (!ok) redirect('/');
}
