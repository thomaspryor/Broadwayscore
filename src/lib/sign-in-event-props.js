// BRO-7696: sign_in_prompt_shown carried the opener in `source`, while sign_in_started and
// sign_in_completed carried it in `context`, so every funnel query had to know which. All three
// now carry both names. CommonJS on purpose, like bookmark-date-label.js: tsconfig allowJs lets
// ugc-analytics.ts import it and tests/unit/*.test.mjs require() the real functions.

/** Props for sign_in_started: the opener under both `context` and `source`. */
function signInStartedProps(provider, opener) {
  return { provider, context: opener, source: opener };
}

/** Props for sign_in_completed, from the pending marker markSignInStarted left behind. */
function signInCompletedProps(pending, user, now) {
  const created = user.created_at ? Date.parse(user.created_at) : NaN;
  const opener = pending.context || pending.source || null;
  return {
    provider: (user.app_metadata && user.app_metadata.provider) || pending.provider || null,
    context: opener,
    source: opener,
    is_new_user: Number.isFinite(created) ? now - created < 10 * 60 * 1000 : null,
    seconds_to_complete: Math.round((now - pending.ts) / 1000),
  };
}

module.exports = { signInStartedProps, signInCompletedProps };
