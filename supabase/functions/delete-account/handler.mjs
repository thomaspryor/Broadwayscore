/**
 * delete-account handler — permanently deletes the calling user's account and all
 * associated rows (App Store Guideline 5.1.1(v): apps offering account
 * creation must offer in-app account deletion).
 *
 * Security model:
 * - verify_jwt ON (platform-enforced): signed-in users only.
 * - The target user is ALWAYS the caller's own id (from the verified JWT) —
 *   no userId is ever accepted from the request body, so there's no path to
 *   delete another account.
 * - Row deletes use the service-role key (RLS-bypassing) so a single call
 *   cleans up every table the client itself writes to, then the auth user
 *   is removed via the Admin API. Deletes run in dependent-first order;
 *   deleting rows for a user with no data at a given table is a no-op, so
 *   this doesn't assume any specific starting state.
 *
 * Error contract (single channel — the client checks body.ok, never status):
 * HTTP 200 with {ok:false, error: 'unauthorized'|'internal'} for handled
 * failures; non-200 only for bugs. A successful call that carried an Apple
 * authorization code also returns revoked: true|false, plus revokeReason when
 * false (BRO-6290).
 *
 * Plain ESM so tests/unit/apple-revoke.test.mjs can run the real handler under
 * Node with a mocked fetch; index.ts is the Deno entry point.
 */

import { revokeAppleAuthorization } from './apple-revoke.mjs';

const ALLOWED_ORIGINS = [
  'https://broadwayscorecard.com',
  'https://www.broadwayscorecard.com',
  'https://demo.broadwayscorecard.com',
];
const VERCEL_PREVIEW_RE = /^https:\/\/[a-z0-9-]+\.vercel\.app$/;
const LOCALHOST_RE = /^http:\/\/localhost:\d+$/;

function corsHeaders(req) {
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

function json(req, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), 'Content-Type': 'application/json' },
  });
}

/** The platform already verified the JWT signature (verify_jwt on); we only
 *  need the subject claim to scope every delete to the caller's own rows. */
function userIdFromJwt(req) {
  try {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

/** Delete every row in `table` matching `column = userId`. Missing rows are
 *  a no-op; only a real request failure throws. */
async function deleteRows(fetch, base, auth, table, column, userId) {
  const res = await fetch(`${base}/rest/v1/${table}?${column}=eq.${userId}`, {
    method: 'DELETE',
    headers: auth,
  });
  if (!res.ok) throw new Error(`delete ${table} failed: ${res.status}`);
}

/** Read every row a PostgREST query matches. A response holds at most the
 *  project's max-rows (1000 by default), so page until an empty page instead
 *  of trusting that number. `order` must be stable; no matching row may be
 *  deleted while paging. Returns null when the table doesn't exist (404). */
export async function selectAll(fetch, base, auth, table, query, order) {
  const rows = [];
  for (let offset = 0; ; ) {
    const res = await fetch(`${base}/rest/v1/${table}?${query}&order=${order}&limit=1000&offset=${offset}`, { headers: auth });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`fetch ${table} failed: ${res.status}`);
    const page = await res.json();
    if (page.length === 0) return rows;
    rows.push(...page);
    offset += page.length;
  }
}

/** The optional appleAuthorizationCode the iOS app sends when the account
 *  has an Apple identity. Older app builds send no body at all. */
async function readAppleCode(req) {
  try {
    const body = JSON.parse((await req.text()) || '{}');
    const code = body && body.appleAuthorizationCode;
    return typeof code === 'string' && code.length > 0 && code.length < 2048 ? code : null;
  } catch {
    return null;
  }
}

/** The account's Apple subject ids, read before the auth user is deleted;
 *  null when the lookup failed. Either way the deletion still runs; the
 *  revoke is skipped and the app tells the user how to disconnect Apple by
 *  hand. A retry after a lost response finds the auth user gone (404), so it
 *  cannot revoke either. */
async function appleUserIds(fetch, base, auth, userId) {
  try {
    const res = await fetch(`${base}/auth/v1/admin/users/${userId}`, { headers: auth });
    if (!res.ok) return null;
    const user = await res.json();
    return (user.identities || [])
      .filter((i) => i && i.provider === 'apple')
      .map((i) => (i.identity_data && i.identity_data.sub) || i.provider_id || i.id)
      .filter((id) => typeof id === 'string' && id.length > 0);
  } catch {
    return null;
  }
}

/** Best effort: Apple's answer never decides whether the deletion succeeded.
 *  Logged so the function logs show revoked: true|false and why. */
async function revokeApple(revoke, args) {
  let result;
  if (args.appleUserIds === null) {
    result = { revoked: false, reason: 'identity_lookup_failed' };
  } else {
    try {
      result = await revoke(args);
    } catch {
      result = { revoked: false, reason: 'error' };
    }
  }
  console.log('[delete-account] apple revoke:', JSON.stringify(result));
  return result;
}

/**
 * @param {Request} req
 * @param {{ env: (name: string) => string | undefined, fetch?: typeof fetch, revoke?: typeof revokeAppleAuthorization }} deps
 * @returns {Promise<Response>}
 */
export async function handleDeleteAccount(req, { env, fetch = globalThis.fetch, revoke = revokeAppleAuthorization }) {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) });
  if (req.method !== 'POST') return json(req, { ok: false, error: 'internal' }, 405);

  const userId = userIdFromJwt(req);
  if (!userId) return json(req, { ok: false, error: 'unauthorized' });

  const base = env('SUPABASE_URL');
  const serviceKey = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!base || !serviceKey) return json(req, { ok: false, error: 'internal' });
  const auth = { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' };

  const appleCode = await readAppleCode(req);

  try {
    const appleIds = appleCode ? await appleUserIds(fetch, base, auth, userId) : null;

    // list_items references lists.id, not the user directly — resolve the
    // caller's list ids first so their items are cleaned up before the lists.
    const lists = await selectAll(fetch, base, auth, 'lists', `user_id=eq.${userId}&select=id`, 'id');
    if (lists === null) throw new Error('fetch lists failed: 404');
    for (const { id } of lists) {
      await deleteRows(fetch, base, auth, 'list_items', 'list_id', id);
    }

    await deleteRows(fetch, base, auth, 'lists', 'user_id', userId);
    await deleteRows(fetch, base, auth, 'watchlist', 'user_id', userId);

    // Review photos (iOS app) are files in the private diary-photos bucket at
    // {userId}/{reviewId}/{photoId}.jpg. Their user_review_photos rows cascade
    // from reviews, but the files don't, so remove them while the rows still
    // say where they are. A 404 means the photos table isn't in this project.
    // No photo row is removed until the reviews delete below, so paging is
    // stable.
    const photos = await selectAll(fetch, base, auth, 'user_review_photos', `user_id=eq.${userId}&select=storage_path`, 'storage_path');
    if (photos !== null) {
      // Only paths under the caller's own folder, so a bad row can never
      // remove someone else's file.
      const paths = photos.map((p) => p.storage_path).filter((p) => p.startsWith(`${userId}/`));
      for (let i = 0; i < paths.length; i += 1000) {
        const res = await fetch(`${base}/storage/v1/object/diary-photos`, {
          method: 'DELETE',
          headers: auth,
          body: JSON.stringify({ prefixes: paths.slice(i, i + 1000) }),
        });
        if (!res.ok) throw new Error(`delete photos failed: ${res.status}`);
      }
    }

    await deleteRows(fetch, base, auth, 'reviews', 'user_id', userId);
    await deleteRows(fetch, base, auth, 'push_tokens', 'user_id', userId);
    // Import and search logs hold the caller's pasted titles and queries.
    // user_show_stubs stays: those rows are shared catalog entries other
    // users' lists can point at, and they carry no personal content.
    await deleteRows(fetch, base, auth, 'unmatched_imports', 'user_id', userId);
    await deleteRows(fetch, base, auth, 'import_fetch_log', 'user_id', userId);
    await deleteRows(fetch, base, auth, 'mezzanine_search_log', 'user_id', userId);
    // This one is also the site-wide daily counter for paid calls, so rows from
    // the last day keep counting with the person taken off them. They hold only
    // an image count and a time.
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const anonRes = await fetch(`${base}/rest/v1/theatr_screenshot_log?user_id=eq.${userId}&created_at=gte.${cutoff}`, {
      method: 'PATCH',
      headers: { ...auth, Prefer: 'return=minimal' },
      body: JSON.stringify({ user_id: '00000000-0000-0000-0000-000000000000' }),
    });
    if (!anonRes.ok && anonRes.status !== 404) throw new Error(`anonymize theatr_screenshot_log failed: ${anonRes.status}`);
    await deleteRows(fetch, base, auth, 'theatr_screenshot_log', 'user_id', userId);
    // Critic page claims: profile photos live in the critic-photos bucket under <slug>/, so
    // remove the files while the profile rows still say where they are.
    const critPhotos = await selectAll(fetch, base, auth, 'critic_profiles', `user_id=eq.${userId}&select=photo_path`, 'photo_path');
    if (critPhotos !== null) {
      const critPaths = critPhotos.map((p) => p.photo_path).filter(Boolean);
      for (let i = 0; i < critPaths.length; i += 1000) {
        const res = await fetch(`${base}/storage/v1/object/critic-photos`, {
          method: 'DELETE',
          headers: auth,
          body: JSON.stringify({ prefixes: critPaths.slice(i, i + 1000) }),
        });
        if (!res.ok) throw new Error(`delete critic photos failed: ${res.status}`);
      }
    }
    await deleteRows(fetch, base, auth, 'critic_profiles', 'user_id', userId);
    await deleteRows(fetch, base, auth, 'critic_claims', 'user_id', userId);
    await deleteRows(fetch, base, auth, 'critic_requests', 'user_id', userId);
    // The auth user goes BEFORE the profile (BRO-8383). profiles.id
    // references auth.users ON DELETE CASCADE, so this one call removes the
    // profile (and plan_shares, diary_shares, seen_unrated, which cascade from
    // it) in the same transaction. Deleting the profile first meant a failed
    // auth delete left a signed-in user with no profiles row, and every later
    // save failed with 23503 (Sentry "UGC insert reviews failed", BRO-7726,
    // BRO-7727, BRO-8031). scripts/verify-supabase-schema.js fails the
    // function deploy if that cascade is ever missing in prod.
    const deleteUserRes = await fetch(`${base}/auth/v1/admin/users/${userId}`, {
      method: 'DELETE',
      headers: auth,
    });
    // 404 means an earlier attempt already removed the auth user (its
    // response was lost); everything above is idempotent, so a retry
    // finishes the job instead of failing forever.
    if (!deleteUserRes.ok && deleteUserRes.status !== 404) {
      throw new Error(`delete auth user failed: ${deleteUserRes.status}`);
    }
    // Normally a no-op (the cascade already removed it). Kept so a profile
    // the cascade missed never outlives its account. Best effort: the account
    // is already gone, so a failure here must not turn into {ok:false} (the
    // client would keep the signed-in state) or skip the Apple revoke.
    try {
      await deleteRows(fetch, base, auth, 'profiles', 'id', userId);
    } catch (e) {
      console.error('[delete-account] leftover profile delete failed:', e instanceof Error ? e.message : e);
    }

    // Only after the account is gone, so a failed deletion never leaves a
    // live account with its Apple grant revoked.
    if (!appleCode) return json(req, { ok: true });
    // Only the iOS app sends a code (Apple's rule covers App Store apps; the
    // web client is a different services id), so web deletions never revoke.
    const result = await revokeApple(revoke, {
      authorizationCode: appleCode,
      appleUserIds: appleIds,
      privateKeyPem: env('APPLE_PRIVATE_KEY'),
      fetchImpl: fetch,
    });
    return json(req, result.revoked ? { ok: true, revoked: true } : { ok: true, revoked: false, revokeReason: result.reason });
  } catch (e) {
    console.error('[delete-account] failed:', e instanceof Error ? e.message : e);
    return json(req, { ok: false, error: 'internal' });
  }
}
