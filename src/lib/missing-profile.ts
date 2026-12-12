/**
 * Postgres foreign-key failures that mean "this signed-in user has no
 * profiles row" (BRO-8031, Sentry "UGC insert reviews failed (23503)").
 *
 * Most UGC tables' user_id references public.profiles(id), not auth.users
 * (a few newer tables reference auth.users; for those a heal fails on
 * profiles_id_fkey and the user is signed out, as before).
 * A user whose auth account is valid (getUser() succeeded) but whose profile
 * row is missing gets 23503 on every save. BRO-7727 treated that as a deleted
 * account and signed the user out, and the raw 23503 still went to Sentry, so
 * the save never worked and the issue regressed. supabase-rest.ts now
 * recreates the profile (RLS allows inserting your own row) and retries once.
 *
 * Pure and dependency-free so both ugc-analytics.ts (Sentry routing) and
 * supabase-rest.ts (recovery) share one definition.
 */

interface PgError { code?: unknown; message?: unknown; details?: unknown }

/**
 * The table a foreign-key failure says the key is missing from, parsed from
 * Postgres's detail line ('Key (user_id)=(..) is not present in table
 * "profiles".', or 'Key is not present in table "profiles".' when the row is
 * RLS-protected). Table name only, never the key value, so it is safe to log.
 * null when there is no detail line or it names no table.
 */
export function fkReferencedTable(details: unknown): string | null {
  const m = /not present in table "([^"\n]+)"/.exec(String(details ?? ''));
  return m ? m[1] : null;
}

/**
 * 23503 on <table>_user_id_fkey: the signed-in user's profiles row is missing.
 *
 * Every <table>_user_id_fkey in this schema that a UGC write can hit
 * references profiles(id), except the newer auth.users ones; those name
 * "users" in the detail line and stay excluded (review, BRO-8031).
 *
 * BRO-9247: this used to REQUIRE the detail line to name "profiles". A
 * watchlist 23503 whose response carried no matching detail line skipped the
 * repair, so one user's every "add to To See" failed and went to Sentry
 * (17 events; three cards closed against it). Now only a detail line that
 * names a DIFFERENT table rules the repair out; a missing or unparseable one
 * gets the repair, which is safe: it upserts the token user's own profile
 * (ignore-duplicates) and retries once.
 */
export function isMissingProfileFk(body: PgError | null | undefined): boolean {
  if (body?.code !== '23503') return false;
  if (!/foreign key constraint "[^"\n]+_user_id_fkey"/.test(String(body.message ?? ''))) return false;
  const table = fkReferencedTable(body.details);
  return table === null || table === 'profiles';
}

/** 23503 on profiles_id_fkey: inserting the profile failed because the auth user is gone. */
export function isMissingAuthUserFk(body: PgError | null | undefined): boolean {
  return body?.code === '23503'
    && /foreign key constraint "profiles_id_fkey"/.test(String(body.message ?? ''));
}
