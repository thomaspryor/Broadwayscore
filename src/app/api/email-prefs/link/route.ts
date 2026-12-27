import { NextRequest } from 'next/server';
import { client, json, token, topics } from '@/lib/email-prefs-server';
import { isEmailFormat } from '@/lib/email-format';
import { callerIp, createRequestLimit } from '@/lib/request-limit';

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
// Every request below costs at least one Resend call, and Resend's allowance is
// shared with unsubscribes and every other email we send.
const limit = createRequestLimit({ perCaller: 6, total: 30, windowMs: 60_000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const FROM = 'Broadway Scorecard <updates@broadwayscorecard.com>';

export async function POST(req: NextRequest) {
  if (!limit.allow(callerIp(req.headers))) return json({ ok: false, reason: 'slow-down' }, 429);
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
  if (!isEmailFormat(email)) return done;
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
    // Dark and branded like every other reader email (BRO-9344): it was the
    // last white, Arial, off-palette (#c99a6b, white button text) one.
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head><body style="margin:0;padding:0;background:#0f0f14"><div style="background-color:#0f0f14;background:#0f0f14;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#ffffff">
<div style="max-width:440px;margin:0 auto">
<p style="margin:0 0 20px;font-size:22px;font-weight:800;letter-spacing:-0.02em"><span style="color:#ffffff">Broadway</span><span style="color:#d4a574">Scorecard</span></p>
<div style="background-color:#1a1a24;background:#1a1a24;border:1px solid rgba(212,165,116,0.12);border-radius:12px;padding:28px 24px;text-align:center">
<p style="margin:0 0 20px;font-size:16px;line-height:24px;color:rgba(255,255,255,0.85)">Someone (hopefully you) asked for a link to your Broadway Scorecard email settings.</p>
<a href="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}" style="display:inline-block;padding:12px 24px;border-radius:8px;background:#d4a574;color:#0f0f14;border:1px solid #d4a574;font-size:15px;font-weight:700;line-height:1.2;text-decoration:none">Open my email settings</a>
</div>
<p style="margin:20px 0 0;font-size:13px;color:rgba(255,255,255,0.6);line-height:20px;text-align:center">If you didn't ask for this, you can ignore it. Nothing changes unless you open the link.</p>
</div></div></body></html>`;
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
