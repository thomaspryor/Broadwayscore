// BRO-9229: the watchlist user_id foreign-key error is covered by the shared
// missing-profile recovery suite, including the real watchlist insert path.
// Keep this acceptance entry point wired to that suite so it cannot drift.
import './sentry-7835186822.test.mjs';
