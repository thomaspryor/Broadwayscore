/**
 * theatr-screenshot-import — reads a user's Theatr app screenshots
 * (Profile → Collection → Attended / Interested) and returns the shows on
 * them as import entries for the My Shows importer, web and iOS: the
 * Activity feed (dates, reactions, the user's reviews and written scores) or
 * the Collection lists.
 *
 * Also reads photos of Playbills and programmes for the iOS app's "Scan a
 * Playbill" (BRO-10205): body { kind: 'playbill', images } answers
 * {ok:true, shows, unreadableImages, dropped} (playbill.mjs). It lives here so
 * both share one key, one image check and one spend log.
 *
 * Why screenshots: Theatr has no data export, and its profile pages and API
 * all require a Theatr login (probed 2026-10-04). Reading the user's own
 * screenshots needs nothing from Theatr and no credentials of theirs.
 *
 * Security model:
 * - verify_jwt ON (platform-enforced): signed-in users only.
 * - Per-user rate limit (MAX_CALLS_PER_HOUR) and a global daily ceiling
 *   (MAX_CALLS_PER_DAY) via theatr_screenshot_log (service role). Each call
 *   spends Anthropic API credit, so these caps are what keep a looping client,
 *   or many of them, from running up the bill. A sibling table, not
 *   import_fetch_log: show-score-proxy counts every row there per user.
 * - Images are size- and type-checked before any model call; the model's
 *   output is schema-constrained AND re-validated (normalize.mjs), since a
 *   screenshot can carry arbitrary text.
 * - Screenshots are never stored: they live only in this request.
 *
 * Error contract (single channel, same as show-score-proxy — the client
 * checks body.ok, never status): HTTP 200 with {ok:false, error:
 * 'invalid_images'|'too_many_images'|'unauthorized'|'rate_limited'|
 * 'busy'|'not_configured'|'internal'} for all handled failures. Mirrored by
 * TheatrScreenshotResponse in src/lib/show-import.ts (web) and
 * lib/show-import.ts (iOS app).
 */
// Pinned: the request uses beta fields (fallbacks), so an unreviewed SDK
// release must not ride in on the next deploy.
import Anthropic from 'npm:@anthropic-ai/sdk@0.131.0';
import { validateImages, normalizeExtraction } from './normalize.mjs';
import { MODEL, SYSTEM_PROMPT, OUTPUT_SCHEMA } from './prompt.mjs';
import { PLAYBILL_OUTPUT_SCHEMA, PLAYBILL_SYSTEM_PROMPT, normalizePlaybillShows, playbillAsk } from './playbill.mjs';

// Clients send at most 30 screenshots per import in batches of 6 (5 calls),
// so 15 leaves room for a retry or two.
const MAX_CALLS_PER_HOUR = 15;
// One account cannot use up the site-wide day on its own (60 calls = 360 screenshots).
const MAX_CALLS_PER_USER_PER_DAY = 60;
// Global spend ceiling: ~$0.05-0.10 per 6-image call, so 300/day caps a
// runaway at roughly $30/day while covering ~60 full imports.
const MAX_CALLS_PER_DAY = 300;

// Each kind counts on its own (20261229b_playbill_photo_limits.sql), so scanning
// a drawer of Playbills never blocks a Theatr import. Scans are mostly one photo
// per call (about $0.01-0.02), hence more calls for a smaller daily bill.
const LIMITS = {
  theatr: { hourly: MAX_CALLS_PER_HOUR, daily: MAX_CALLS_PER_USER_PER_DAY, all: MAX_CALLS_PER_DAY },
  playbill: { hourly: 40, daily: 120, all: 600 },
};
type Kind = keyof typeof LIMITS;

const ALLOWED_ORIGINS = [
  'https://broadwayscorecard.com',
  'https://www.broadwayscorecard.com',
  'https://demo.broadwayscorecard.com',
];
const VERCEL_PREVIEW_RE = /^https:\/\/[a-z0-9-]+\.vercel\.app$/;
const LOCALHOST_RE = /^http:\/\/localhost:\d+$/;

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') || '';
  const allowed =
    ALLOWED_ORIGINS.includes(origin) || VERCEL_PREVIEW_RE.test(origin) || LOCALHOST_RE.test(origin)
      ? origin
      : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}

function json(req: Request, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), 'Content-Type': 'application/json' },
  });
}

/** The platform already verified the JWT signature (verify_jwt on); we only
 *  need the subject claim for rate limiting. */
function userIdFromJwt(req: Request): string | null {
  try {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Check and log in one database step (reserve_photo_read_call), so
 *  calls sent at the same moment see each other. Refused calls leave no row:
 *  the global daily count would otherwise let one user's refused retries lock
 *  everyone out. Any failure fails CLOSED (throw → 500). */
async function checkAndLogRateLimit(userId: string, imageCount: number, kind: Kind): Promise<'ok' | 'rate_limited' | 'busy' | 'unauthorized'> {
  const base = Deno.env.get('SUPABASE_URL');
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!base || !key) throw new Error('missing service credentials');
  const res = await fetch(`${base}/rest/v1/rpc/reserve_photo_read_call`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_user_id: userId,
      p_image_count: imageCount,
      p_user_hourly: LIMITS[kind].hourly,
      p_user_daily: LIMITS[kind].daily,
      p_all_daily: LIMITS[kind].all,
      p_kind: kind,
    }),
  });
  if (!res.ok) throw new Error(`rate-limit reserve failed: ${res.status}`);
  const answer = await res.json();
  if (answer === 'ok' || answer === 'rate_limited' || answer === 'busy' || answer === 'unauthorized') return answer;
  throw new Error('rate-limit reserve gave an unknown answer');
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return json(req, { ok: false, error: 'invalid_images' }, 405);

  try {
    const body = await req.json().catch(() => null);
    const validated = validateImages(body);
    if (!validated.ok) return json(req, { ok: false, error: validated.error });

    // Theatr callers send no kind; a kind this version doesn't know is refused, not guessed.
    const kind: Kind | null = body?.kind === undefined ? 'theatr' : body.kind === 'playbill' ? 'playbill' : null;
    if (!kind) return json(req, { ok: false, error: 'invalid_images' });
    const isPlaybill = kind === 'playbill';

    const userId = userIdFromJwt(req);
    if (!userId) return json(req, { ok: false, error: 'unauthorized' });

    const apiKey = Deno.env.get('ANTHROPIC_API_KEY');
    if (!apiKey) {
      console.error('theatr-screenshot-import: ANTHROPIC_API_KEY is not set');
      return json(req, { ok: false, error: 'not_configured' });
    }
    const limit = await checkAndLogRateLimit(userId, validated.images.length, kind);
    if (limit !== 'ok') {
      if (limit === 'busy') console.error('theatr-screenshot-import: ' + kind + ' global daily cap reached');
      return json(req, { ok: false, error: limit });
    }

    const client = new Anthropic({ apiKey });
    const content: Anthropic.Beta.BetaContentBlockParam[] = validated.images.map((img) => ({
      type: 'image' as const,
      source: {
        type: 'base64' as const,
        media_type: img.mediaType as 'image/jpeg' | 'image/png' | 'image/webp',
        data: img.data,
      },
    }));
    content.push({
      type: 'text',
      text: isPlaybill
        ? playbillAsk(validated.images.length)
        : `List every show on ${validated.images.length === 1 ? 'this screenshot' : `these ${validated.images.length} screenshots`}.`,
    });

    // fallbacks: 'default' re-runs a safety-classifier decline on a fallback
    // model inside the same call instead of failing the user's import.
    const response = await client.beta.messages.create({
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      model: MODEL,
      max_tokens: 16000,
      system: isPlaybill ? PLAYBILL_SYSTEM_PROMPT : SYSTEM_PROMPT,
      // Transcription, not reasoning: low effort keeps a 6-image batch fast.
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: isPlaybill ? PLAYBILL_OUTPUT_SCHEMA : OUTPUT_SCHEMA },
      },
      messages: [{ role: 'user', content }],
    });

    if (response.stop_reason === 'refusal' || response.stop_reason === 'max_tokens') {
      console.error(`theatr-screenshot-import: stop_reason=${response.stop_reason}`);
      return json(req, { ok: false, error: 'internal' });
    }
    const text = response.content.find((b) => b.type === 'text');
    let extraction: unknown = null;
    try {
      extraction = text && text.type === 'text' ? JSON.parse(text.text) : null;
    } catch {
      extraction = null;
    }
    if (!extraction) return json(req, { ok: false, error: 'internal' });

    const today = new Date().toISOString().slice(0, 10);
    const rawUnreadable = (extraction as { unreadable_images?: unknown }).unreadable_images;
    const unreadable = typeof rawUnreadable === 'number' && Number.isFinite(rawUnreadable)
      ? Math.max(0, Math.min(validated.images.length, Math.trunc(rawUnreadable)))
      : 0;

    if (isPlaybill) {
      const { shows, dropped } = normalizePlaybillShows(extraction, today);
      return json(req, { ok: true, shows, unreadableImages: unreadable, dropped });
    }
    const { entries, dropped } = normalizeExtraction(extraction, today);
    return json(req, { ok: true, entries, unreadableImages: unreadable, dropped });
  } catch (e) {
    console.error('theatr-screenshot-import error:', e);
    // `details` rides to Sentry via the client's instrumentedFetch, so a 500 names its cause (BRO-8972).
    const details = e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 200) : String(e).slice(0, 200);
    return json(req, { ok: false, error: 'internal', details }, 500);
  }
});
