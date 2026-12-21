/**
 * Server-side glue for the email settings routes (BRO-9315): who is asking
 * (signed link or signed-in account), the Resend client, and the
 * Profitability sign-up stamp in Supabase. Decisions live in email-prefs.js.
 */
import * as prefsMod from '@/lib/email-prefs';
import * as tokenMod from '@/lib/email-prefs-token';
import * as topicsMod from '@/lib/email-topics';

export const topics = topicsMod as unknown as { contactProp: (c: unknown, key: string) => string | null };

type Plan = {
  topics?: Record<string, boolean>;
  unsubscribed?: boolean;
  properties?: Record<string, string | null>;
  pausedSegment?: 'add' | 'remove';
  joinSegment?: string;
  money?: 'stamp' | 'clear';
  error?: string;
};
export type PrefsState = {
  exists: boolean;
  unsubscribed: boolean;
  pausedUntil: string | null;
  pausedTopics?: string | null;
  lists: { key: string; member: boolean; joinable: boolean; topics: { key: string; on: boolean }[] }[];
};
type RawContact = { id: string; email: string; unsubscribed: boolean; properties?: Record<string, unknown> };
type Client = {
  readState: (email: string) => Promise<{ raw: { contact: RawContact } | null; state: PrefsState }>;
  apply: (contactId: string, plan: Plan) => Promise<void>;
  createContact: (email: string) => Promise<unknown>;
  req: (method: string, path: string, body?: unknown) => Promise<unknown>;
};

export const prefs = prefsMod as unknown as {
  planChange: (state: PrefsState, action: Record<string, unknown>, now?: number) => Plan;
  stateAfter: (state: PrefsState, plan: Plan, now?: number) => PrefsState;
  createPrefsClient: (o: { apiKey: string }) => Client;
  maskEmail: (e: string) => string;
};
export const token = tokenMod as unknown as {
  normalizeEmail: (e: string) => string;
  signingKey: (env?: NodeJS.ProcessEnv) => string | null;
  verifyToken: (email: string, t: string, key: string | null) => { ok: boolean; email?: string; reason?: string };
  settingsUrl: (email: string, key: string) => string;
  tokenFor: (email: string, key: string) => string;
};

export function json(body: Record<string, unknown>, status = 200) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

export function client(): Client | null {
  const apiKey = process.env.RESEND_API_KEY;
  return apiKey ? prefs.createPrefsClient({ apiKey }) : null;
}

/**
 * The email this request may act on: a valid signed link (e + t), or a
 * signed-in account (Authorization: Bearer <Supabase access token>).
 */
export async function resolveEmail(
  e: string | null | undefined,
  t: string | null | undefined,
  authHeader: string | null,
): Promise<{ email: string; via: 'link' | 'account' } | { error: string }> {
  if (e && t) {
    const v = token.verifyToken(e, t, token.signingKey());
    if (v.ok && v.email) return { email: v.email, via: 'link' };
    console.warn(`[email-prefs] link rejected: ${v.reason}`);
    return { error: v.reason === 'no-key' ? 'not-configured' : 'bad-link' };
  }
  const bearer = authHeader && /^Bearer\s+(.+)$/i.exec(authHeader)?.[1];
  if (bearer) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anon = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !anon) return { error: 'not-configured' };
    try {
      const res = await fetch(`${url}/auth/v1/user`, { headers: { apikey: anon, Authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const u = (await res.json()) as { email?: string; email_confirmed_at?: string | null };
        // Only a proven address: an unconfirmed sign-up with someone else's email gets nothing.
        if (u.email && u.email_confirmed_at) return { email: token.normalizeEmail(u.email), via: 'account' };
      }
    } catch (err) {
      console.error('[email-prefs] account check failed:', (err as Error).message);
    }
    return { error: 'signed-out' };
  }
  return { error: 'bad-link' };
}

/**
 * Keep the Profitability sign-up row in step: its welcome email and the
 * monthly audience sync read unsubscribed_at.
 */
/**
 * Keep the Profitability sign-up row in step. Throws on failure: it runs BEFORE
 * the Resend write, so a failure leaves both sides as they were and the reader
 * sees "try again", instead of a saved switch the next money sync would undo.
 */
export async function syncMoneyStamp(email: string, mode: 'stamp' | 'clear'): Promise<void> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const service = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !service) throw new Error('money stamp: Supabase env missing');
  const headers = { apikey: service, Authorization: `Bearer ${service}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' };
  const res = mode === 'stamp'
    ? await fetch(`${url}/rest/v1/rpc/money_scorecard_unsubscribe`, { method: 'POST', headers, body: JSON.stringify({ p_email: email }), signal: AbortSignal.timeout(8000) })
    : await fetch(`${url}/rest/v1/money_scorecard_signups?email=eq.${encodeURIComponent(email)}`, {
      method: 'PATCH', headers, body: JSON.stringify({ unsubscribed_at: null }), signal: AbortSignal.timeout(8000),
    });
  if (!res.ok) throw new Error(`money ${mode} failed: ${res.status}`);
}

/** Read, plan, write. Returns the state just written (see stateAfter) or an error code. */
export async function change(c: Client, email: string, action: Record<string, unknown>) {
  const { raw, state } = await c.readState(email);
  if (!raw) {
    // A reader who is not a contact (an account that only gets show updates) can
    // still opt out (BRO-9347). Plan first, so a rejected action creates nothing;
    // then create the contact and write the plan to the id the create returned
    // (a read straight after the create can still 404 while Resend catches up).
    const fresh = { ...state, exists: true };
    const plan = prefs.planChange(fresh, action);
    if (plan.error) return { error: plan.error };
    const created = (await c.createContact(email)) as { id?: string } | null;
    if (!created?.id) throw new Error('Resend create contact returned no id');
    if (plan.money) await syncMoneyStamp(email, plan.money);
    await c.apply(created.id, plan);
    return { state: prefs.stateAfter(fresh, plan) };
  }
  const plan = prefs.planChange(state, action);
  if (plan.error) return { error: plan.error };
  if (plan.money) await syncMoneyStamp(email, plan.money);
  await c.apply(raw.contact.id, plan);
  return { state: prefs.stateAfter(state, plan) };
}
