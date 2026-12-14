import { NextRequest } from 'next/server';
import { client, json, token, topics } from '@/lib/email-prefs-server';

// BRO-9315: "Email me a link to my settings". The answer is the same whether
// or not the address is on a list (no way to probe who subscribes), and a link
// goes only to an existing Resend contact, at most once per 10 minutes, so the
// form cannot be used to mail strangers.
export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const COOLDOWN_MS = 10 * 60 * 1000;
// Every answer takes at least this long, so response time does not tell a
// stranger whether an address is on a list (a lookup alone is ~0.3s, a send ~1s).
const MIN_ANSWER_MS = 2500;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FROM = 'Broadway Scorecard <updates@broadwayscorecard.com>';

export async function POST(req: NextRequest) {
  const started = Date.now();
  const res = await handle(req);
  const wait = MIN_ANSWER_MS - (Date.now() - started);
  if (wait > 0) await sleep(wait);
  return res;
}

async function handle(req: NextRequest) {
  let body: { email?: string };
  try { body = await req.json(); } catch { return json({ ok: false, reason: 'bad-request' }, 400); }
  const email = token.normalizeEmail(body.email || '');
  const done = json({ ok: true });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return done;
  const c = client();
  const key = token.signingKey();
  if (!c || !key) return json({ ok: false, reason: 'not-configured' }, 503);
  try {
    const contact = (await c.req('GET', `/contacts/${encodeURIComponent(email)}`)) as { id: string; properties?: Record<string, unknown> } | null;
    if (!contact) return done;
    const last = Date.parse(topics.contactProp(contact, 'prefs_link_sent_at') || '');
    if (Number.isFinite(last) && Date.now() - last < COOLDOWN_MS) return done;
    await c.req('PATCH', `/contacts/${contact.id}`, { properties: { prefs_link_sent_at: new Date().toISOString() } });
    const url = token.settingsUrl(email, key);
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222;max-width:480px">
<p>Hi,</p><p>Someone (hopefully you) asked for a link to your Broadway Scorecard email settings.</p>
<p><a href="${url}" style="display:inline-block;background:#c99a6b;color:#fff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:8px">Open my email settings</a></p>
<p style="color:#666;font-size:13px">If you didn't ask for this, you can ignore it. Nothing changes unless you open the link.</p></div>`;
    await c.req('POST', '/emails', {
      from: FROM, to: [email], subject: 'Your email settings link',
      html, text: `Open your Broadway Scorecard email settings: ${url}\n\nIf you didn't ask for this, ignore it.`,
    });
    console.log('[email-prefs] settings link sent');
  } catch (err) {
    console.error('[email-prefs] link send failed:', (err as Error).message);
  }
  return done;
}
