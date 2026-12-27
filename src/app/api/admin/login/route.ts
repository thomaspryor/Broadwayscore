import { NextRequest, NextResponse } from 'next/server';
import { ADMIN_COOKIE_NAME, ADMIN_COOKIE_PATHS, adminCookieValue } from '@/lib/admin-auth';

/**
 * Admin login: sets the admin_token cookie and redirects.
 *
 * GET /api/admin/login?token=XXX&redirect=/admin/affiliate
 *
 * - If token matches ADMIN_TOKEN env var: sets cookie, 302s to redirect path
 * - Otherwise: returns 404 (no feedback — don't advertise the surface)
 *
 * Redirect path is sanitized: must start with /admin/ to prevent open-redirect.
 */

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const token = searchParams.get('token');
  const expected = process.env.ADMIN_TOKEN;

  if (!token || !expected || token !== expected) {
    return new NextResponse(null, { status: 404 });
  }

  const requestedRedirect = searchParams.get('redirect') || '/admin/affiliate';
  const safeRedirect = requestedRedirect.startsWith('/admin/') ? requestedRedirect : '/admin/affiliate';

  const response = NextResponse.redirect(new URL(safeRedirect, request.url), 302);
  // Appended by hand: cookies.set() keeps one cookie per name, and this needs one per path.
  const attrs = 'HttpOnly; Secure; SameSite=Lax';
  const maxAge = 60 * 60 * 24 * 30; // 30 days
  for (const path of ADMIN_COOKIE_PATHS) {
    response.headers.append('Set-Cookie', `${ADMIN_COOKIE_NAME}=${adminCookieValue(expected)}; Path=${path}; Max-Age=${maxAge}; ${attrs}`);
  }
  // Remove the site-wide cookie older logins set.
  response.headers.append('Set-Cookie', `${ADMIN_COOKIE_NAME}=; Path=/; Max-Age=0; ${attrs}`);
  return response;
}
