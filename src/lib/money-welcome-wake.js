'use strict';
/**
 * money-welcome-wake.js (BRO-7704): helpers for src/app/api/money-welcome-kick/route.ts, which a
 * database trigger calls with a secret when a sign-up is stored. There was also a public
 * /api/money-welcome-wake route that the page called; the trigger made it redundant and it is gone.
 */

/**
 * GitHub said no because the token's allowance is spent (403) or we are too fast (429). The caller keeps
 * its cooldown, so it does not ask again at once; the hourly cron still sends whatever is waiting.
 */
function isQuotaRefusal(status) {
  return status === 403 || status === 429;
}

/**
 * GitHub list-runs responses for ?status=queued and ?status=pending (a run held by the concurrency group
 * shows as pending). A run in either state has not started reading the table yet, so it will pick the new
 * row up; dispatching another would only be evicted by the concurrency group. An in-progress run may
 * already have read the table, so it does not count.
 */
function hasQueuedRun(...listRunsJsons) {
  return listRunsJsons.some((j) => !!(j && Number(j.total_count) > 0));
}

// BRO-9481: the owner's sign-up notice. Its own 15-minute cron really fired about twice a day, so the
// notices for a day's sign-ups arrived in one clump. The kick route now starts it alongside the welcome.
const OWNER_NOTIFY_WORKFLOW = 'money-signup-notify.yml';

// Per-instance debounce for the owner notice, kept short on purpose: a run cannot start within 2s of the
// dispatch before it, so a sign-up inside the window is always read by that run. It is a cost brake only.
const OWNER_NOTIFY_COOLDOWN_MS = 2000;
let lastNotifyAt = 0;

/**
 * Start money-signup-notify.yml now unless a run of it is already queued or pending (that run will read
 * the new row). Best-effort: never throws, and the caller's own answer never depends on it, because the
 * notifier dedupes per row and its cron (plus cron-redispatch) is the backstop. Returns a short reason.
 * Independent of the welcome's cooldown and queued checks (BRO-9481 review: those would skip a notice).
 * No inputs on purpose: a dispatch without inputs is a real pass, never the test email.
 */
async function kickOwnerNotify({ repo, headers, fetchImpl = fetch, now = Date.now() }) {
  const envCd = typeof process !== 'undefined' ? process.env.MONEY_OWNER_NOTIFY_COOLDOWN_MS : undefined;
  const cooldown = envCd === undefined ? OWNER_NOTIFY_COOLDOWN_MS : Number(envCd) || 0;
  if (now - lastNotifyAt < cooldown) return 'notify-cooldown';
  const prev = lastNotifyAt;
  if (cooldown > 0) lastNotifyAt = now;
  try {
    const base = `https://api.github.com/repos/${repo}/actions/workflows/${OWNER_NOTIFY_WORKFLOW}`;
    const list = (status) => fetchImpl(`${base}/runs?status=${status}&per_page=1`, { headers, cache: 'no-store', signal: AbortSignal.timeout(8000) })
      .then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const [queued, pending] = await Promise.all([list('queued'), list('pending')]);
    if (hasQueuedRun(queued, pending)) return 'notify-already-queued';
    const res = await fetchImpl(`${base}/dispatches`, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ ref: 'main' }),
      cache: 'no-store', signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) { if (!isQuotaRefusal(res.status)) lastNotifyAt = prev; console.error('[owner-notify-kick] dispatch failed', res.status); return `notify-github-${res.status}`; }
    return 'notify-dispatched';
  } catch (e) {
    lastNotifyAt = prev;
    console.error('[owner-notify-kick]', e instanceof Error ? e.message : e);
    return 'notify-error';
  }
}

module.exports = { OWNER_NOTIFY_WORKFLOW, isQuotaRefusal, hasQueuedRun, kickOwnerNotify };
