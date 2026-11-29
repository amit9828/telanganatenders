import { NextResponse } from 'next/server';
import { getToken } from 'next-auth/jwt';
import { IMPERSONATION_COOKIE, impersonationAllows, isMdSessionCookie, readImpersonation } from '@/lib/desk-cookie';
import { canEnterDesk, deskOf } from '@/lib/desk-of';

function lock(res) {
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('x-middleware-cache', 'no-cache');
  return res;
}

function home(req) {
  return lock(NextResponse.redirect(new URL('/', req.url)));
}

function deskForPath(pathname) {
  for (const kind of ['md', 'admin', 'gm', 'tl', 'bo', 'employee', 'client']) {
    if (pathname === `/${kind}` || pathname.startsWith(`/${kind}/`)) return kind === 'admin' ? 'md' : kind;
  }
  return '';
}

export async function middleware(req) {
  const { pathname } = req.nextUrl;
  const kind = deskForPath(pathname);
  if (!kind) return lock(NextResponse.next());

  const secret = process.env.NEXTAUTH_SECRET;
  let token = await getToken({ req, secret });
  if (!token) token = await getToken({ req, secret, secureCookie: false });
  const mdCookie = await isMdSessionCookie(req.cookies.get('tt_md_session')?.value);
  const tokenDesk = deskOf(token);
  const authed = Boolean(token?.email || token?.emp_id || mdCookie);

  let ok = canEnterDesk(kind, { tokenDesk, mdCookie, authed });
  if (!ok && (kind === 'tl' || kind === 'bo')) {
    const impersonation = await readImpersonation(req.cookies.get(IMPERSONATION_COOKIE)?.value);
    ok = impersonationAllows(token, impersonation, kind, tokenDesk);
  }
  if (!ok) return home(req);

  if (pathname === '/md' || pathname.startsWith('/md/')) {
    const url = req.nextUrl.clone();
    url.pathname = `/admin${pathname.slice(3)}` || '/admin';
    return lock(NextResponse.rewrite(url));
  }
  return lock(NextResponse.next());
}

export const config = {
  matcher: [
    '/client',
    '/client/:path*',
    '/gm',
    '/gm/:path*',
    '/admin',
    '/admin/:path*',
    '/md',
    '/md/:path*',
    '/tl',
    '/tl/:path*',
    '/bo',
    '/bo/:path*',
    '/employee',
    '/employee/:path*',
  ],
};
