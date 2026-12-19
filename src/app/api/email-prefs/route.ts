import { NextRequest } from 'next/server';
import { change, client, json, prefs, resolveEmail } from '@/lib/email-prefs-server';

// BRO-9315: read and change one reader's email settings (Resend topics).
// Auth is a signed link (e + t from the email footer) or a signed-in account.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const ACTIONS = new Set(['set_topic', 'sunday_only', 'pause', 'resume', 'unsubscribe_all', 'keep_roundup', 'join']);

export async function GET(req: NextRequest) {
  const q = new URL(req.url).searchParams;
  const who = await resolveEmail(q.get('e'), q.get('t'), req.headers.get('authorization'));
  if ('error' in who) return json({ ok: false, reason: who.error }, who.error === 'not-configured' ? 503 : 401);
  // ?check=1: the link verified and nothing else happens. The daily job uses it to prove
  // links it signs in GitHub Actions verify here (same key on both sides).
  if (q.get('check') === '1') return json({ ok: true, via: who.via });
  const c = client();
  if (!c) return json({ ok: false, reason: 'not-configured' }, 503);
  try {
    const { state } = await c.readState(who.email);
    return json({ ok: true, email: prefs.maskEmail(who.email), via: who.via, state });
  } catch (err) {
    console.error('[email-prefs] read failed:', (err as Error).message);
    return json({ ok: false, reason: 'unavailable' }, 502);
  }
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ ok: false, reason: 'bad-request' }, 400); }
  const action = (body.action || {}) as Record<string, unknown>;
  if (!ACTIONS.has(String(action.type))) return json({ ok: false, reason: 'bad-action' }, 400);
  const who = await resolveEmail(body.e as string, body.t as string, req.headers.get('authorization'));
  if ('error' in who) return json({ ok: false, reason: who.error }, who.error === 'not-configured' ? 503 : 401);
  const c = client();
  if (!c) return json({ ok: false, reason: 'not-configured' }, 503);
  try {
    const out = await change(c, who.email, action);
    if ('error' in out) return json({ ok: false, reason: out.error }, 409);
    console.log(`[email-prefs] ${String(action.type)}${action.topic ? `:${String(action.topic)}` : ''} via ${who.via}`);
    return json({ ok: true, email: prefs.maskEmail(who.email), via: who.via, state: out.state });
  } catch (err) {
    console.error('[email-prefs] change failed:', (err as Error).message);
    return json({ ok: false, reason: 'unavailable' }, 502);
  }
}
