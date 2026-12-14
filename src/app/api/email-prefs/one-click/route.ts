import { NextRequest, NextResponse } from 'next/server';
import { change, client, resolveEmail } from '@/lib/email-prefs-server';

// BRO-9315: RFC 8058 one-click unsubscribe for our own (transactional) emails.
// Mail apps POST "List-Unsubscribe=One-Click" here; the reader is opted out of
// that ONE email type, never everything. GET never changes anything (link
// scanners prefetch): it opens the settings page instead.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const TOPIC_RE = /^[a-z_]{3,20}$/;

export async function POST(req: NextRequest) {
  const q = new URL(req.url).searchParams;
  const topic = q.get('topic') || '';
  const who = await resolveEmail(q.get('e'), q.get('t'), null);
  if ('error' in who || !TOPIC_RE.test(topic)) return new NextResponse('Invalid link', { status: 400 });
  const c = client();
  if (!c) return new NextResponse('Unavailable', { status: 503 });
  try {
    const out = await change(c, who.email, { type: 'set_topic', topic, on: false });
    // Not a contact, not on that list, or already off: nothing to stop, and a 5xx would make
    // mail apps retry forever. Only a failed write is a 502.
    if ('error' in out && !['bad-topic', 'not-found', 'unsubscribed'].includes(String(out.error))) {
      return new NextResponse('Unavailable', { status: 502 });
    }
    console.log(`[email-prefs] one-click ${topic}`);
    return new NextResponse(null, { status: 200 });
  } catch (err) {
    console.error('[email-prefs] one-click failed:', (err as Error).message);
    return new NextResponse('Unavailable', { status: 502 });
  }
}

export async function GET(req: NextRequest) {
  const q = new URL(req.url).searchParams;
  const to = new URL('/email-settings', req.url);
  for (const k of ['e', 't']) { const v = q.get(k); if (v) to.searchParams.set(k, v); }
  return NextResponse.redirect(to);
}
