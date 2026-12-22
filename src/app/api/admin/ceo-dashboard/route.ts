import { NextRequest, NextResponse } from 'next/server';
import { isAdmin } from '@/lib/admin-auth';
import { fetchPrivateJson } from '@/lib/private-data-repo';

/**
 * The owner's dashboard (BRO-9749): GET /api/admin/ceo-dashboard[?refresh=1]
 *
 * Admin cookie or a plain 404. ceo-dashboard.yml builds the page once a day and saves it in the
 * PRIVATE repo; none of these numbers enter this repo or the static build. Only the drawn page
 * (`view`) is returned, not the copies of source data kept beside it.
 */
export const dynamic = 'force-dynamic';

const PATH = 'analytics/ceo-dashboard.json';
const CACHE_TTL_MS = 5 * 60 * 1000;
let cache: { view: unknown; expiresAt: number } | null = null;
const headers = { 'Cache-Control': 'private, no-store' };

export async function GET(request: NextRequest) {
  if (!(await isAdmin())) return new NextResponse(null, { status: 404 });
  const token = process.env.REVIEW_TEXTS_TOKEN;
  if (!token) return NextResponse.json({ error: 'The server has no key for the private data.' }, { status: 500, headers });
  const refresh = new URL(request.url).searchParams.get('refresh') === '1';
  if (!refresh && cache && cache.expiresAt > Date.now()) return NextResponse.json(cache.view, { headers });
  try {
    const data = await fetchPrivateJson<{ view?: unknown } | null>(PATH, token, null);
    if (!data?.view) return NextResponse.json({ error: 'The dashboard has not been built yet.' }, { status: 404, headers });
    cache = { view: data.view, expiresAt: Date.now() + CACHE_TTL_MS };
    return NextResponse.json(data.view, { headers });
  } catch {
    return NextResponse.json({ error: 'The private data did not answer.' }, { status: 502, headers });
  }
}
