/**
 * Who belongs to which arm of the AdSense test (flag `ads`, BRO-5893), and the
 * per-arm totals the readout compares. Pure: scripts/analyze-ads-test.js
 * fetches one row per person from PostHog and passes them here.
 *
 * Why not just count `$feature_flag_called` exposures after launch (BRO-9485)?
 * posthog-js reports an exposure once per flag value and remembers it across
 * page loads, and on a visitor's first page load it answers from flags cached
 * on their last visit. Before 2026-12-14 13:11 UTC the flag sat at 100%
 * `no-ads`, so ~24k earlier visitors had cached and reported `no-ads`. After
 * the move to 50/50, returning visitors who stayed `no-ads` never reported
 * again, and returning visitors rehashed into `ads` got `no-ads` (and no ad)
 * on their first page back. In the first 2.5 days an exposure-only roster
 * held 124 returning readers in `ads` and 1 in `no-ads`; the `$feature/ads`
 * event property is stale on that first page too.
 *
 * So the arm comes from the flag's own assignment: PostHog hashes
 * sha1("ads.<distinct_id>variant") into [0,1) and the first 50% is `ads`
 * (variant order in the flag). Checked against 1,538 real post-launch
 * exposures: 1,533 match, the 5 others are stale-cache reports.
 *
 * Eligibility: an `ads` exposure at any time (pre- or post-launch), AND at
 * least one show pageview since launch while signed out and outside UK/EEA/CH.
 * AdSlot only reads the flag for visitors who pass every non-flag gate, so an
 * exposure proves the browser could see ads; the post-launch eligible pageview
 * keeps out readers exposed in November who are members now. `$feature/ads`
 * alone proves nothing: posthog-js stamps it on every event for everyone.
 * Once in, a person's later outcomes all count (intent to treat).
 *
 * Identity: the arm is hashed from each distinct_id seen on an eligible
 * post-launch show pageview (the id the browser sends to /flags while signed
 * out). A person whose ids hash to different arms is excluded and counted.
 */

const crypto = require('crypto');

const ARMS = ['ads', 'no-ads'];

/**
 * Same list as NO_AD_COUNTRIES in src/lib/ads.ts (that file is TS, so it is
 * repeated here; tests/unit/ads-test-roster.test.mjs fails if they drift).
 */
const NO_AD_COUNTRIES = ['AT', 'BE', 'BG', 'HR', 'CY', 'CZ', 'DK', 'EE', 'FI', 'FR', 'DE', 'GR', 'HU', 'IE',
  'IT', 'LV', 'LT', 'LU', 'MT', 'NL', 'PL', 'PT', 'RO', 'SK', 'SI', 'ES', 'SE', 'IS', 'LI', 'NO', 'GB', 'CH'];

const FLAG_KEY = 'ads';
/** Variant order and split as configured on the PostHog flag. */
const VARIANTS = [{ key: 'ads', pct: 50 }, { key: 'no-ads', pct: 50 }];
const LONG_SCALE = 0xfffffffffffffff;

/** PostHog's flag hash: first 15 hex digits of sha1 → [0, 1). */
function flagHash(key, distinctId, salt = '') {
  const hex = crypto.createHash('sha1').update(`${key}.${distinctId}${salt}`).digest('hex');
  return parseInt(hex.slice(0, 15), 16) / LONG_SCALE;
}

/** The variant PostHog assigns this distinct_id (100% rollout, no conditions). */
function assignedVariant(distinctId, key = FLAG_KEY, variants = VARIANTS) {
  const h = flagHash(key, distinctId, 'variant');
  let edge = 0;
  for (const v of variants) {
    edge += v.pct / 100;
    if (h < edge) return v.key;
  }
  return variants[variants.length - 1].key;
}

/**
 * @param {object} p
 * @param {boolean} p.everExposed      any `$feature_flag_called` for `ads`, ever
 * @param {string[]} p.eligibleIds     distinct_ids on signed-out, non-UK/EEA show pageviews since launch
 * @param {string[]} [p.postExposures] exposure variants reported since launch (diagnostic only)
 * @returns {{arm: 'ads'|'no-ads'|null, reason: string}}
 */
function assignArm({ everExposed, eligibleIds = [], postExposures = [] }) {
  if (!everExposed) return { arm: null, reason: 'never-eligible' };
  const ids = (eligibleIds || []).filter(Boolean);
  if (!ids.length) return { arm: null, reason: 'no-eligible-pageview' };
  const arms = new Set(ids.map((id) => assignedVariant(id)));
  if (arms.size > 1) return { arm: null, reason: 'ids-in-both-arms' };
  const [arm] = arms;
  const reported = (postExposures || []).filter((v) => ARMS.includes(v));
  if (!reported.length) return { arm, reason: 'returning-no-new-exposure' };
  return { arm, reason: reported.every((v) => v === arm) ? 'exposure' : 'stale-exposure' };
}

function emptyArm() {
  return {
    people: 0, viaExposure: 0, viaReturning: 0, staleExposure: 0,
    showPageviews: 0, ticketClicks: 0, signIns: 0, emailsCaptured: 0,
    returnedPeople: 0, adFills: 0, commission: 0, conversions: 0,
    perPerson: [], // [ticketClicks, showPageviews] per person, for the clustered interval
  };
}

/**
 * @param {Array<object>} rows one per person: everExposed, eligibleIds, postExposures, showPageviews, ticketClicks, signIns, emailsCaptured,
 *   activeDays, adFills, commission?, conversions?
 */
function summarizeArms(rows) {
  const arms = { ads: emptyArm(), 'no-ads': emptyArm() };
  const excluded = {};
  for (const r of rows) {
    const { arm, reason } = assignArm(r);
    if (!arm) { excluded[reason] = (excluded[reason] || 0) + 1; continue; }
    const a = arms[arm];
    a.people++;
    if (reason === 'exposure') a.viaExposure++;
    else if (reason === 'stale-exposure') a.staleExposure++;
    else a.viaReturning++;
    a.showPageviews += r.showPageviews || 0;
    a.ticketClicks += r.ticketClicks || 0;
    a.signIns += r.signIns || 0;
    a.emailsCaptured += r.emailsCaptured || 0;
    a.returnedPeople += (r.activeDays || 0) >= 2 ? 1 : 0;
    a.adFills += r.adFills || 0;
    a.commission += r.commission || 0;
    a.conversions += r.conversions || 0;
    a.perPerson.push([r.ticketClicks || 0, r.showPageviews || 0]);
  }
  return { arms, excluded };
}

/**
 * Sample-ratio check for a 50/50 split: two-sided p from a chi-square with
 * 1 df. A p below 0.01 means the arms are not filling evenly and the
 * comparison is suspect until the cause is found.
 */
function sampleRatioP(a, b) {
  const n = a + b;
  if (!n) return 1;
  const chi = ((a - n / 2) ** 2 + (b - n / 2) ** 2) / (n / 2);
  // P(X > chi) for 1 df = erfc(sqrt(chi/2)).
  return erfc(Math.sqrt(chi / 2));
}

function erfc(x) {
  // Abramowitz-Stegun 7.1.26, |error| < 1.5e-7.
  const t = 1 / (1 + 0.3275911 * x);
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return y * Math.exp(-x * x);
}

/**
 * Ratio-of-sums rate (e.g. ticket clicks per pageview) with a variance that
 * treats the PERSON as the unit (people were randomized, and one heavy reader's
 * clicks are not independent events). Delta method: var(R) =
 * sum((y_i - R x_i)^2) / (sum x)^2 * n/(n-1).
 * @param {Array<[number, number]>} pairs [numerator, denominator] per person
 */
function clusteredRate(pairs) {
  const n = pairs.length;
  const sy = pairs.reduce((s, [y]) => s + y, 0);
  const sx = pairs.reduce((s, [, x]) => s + x, 0);
  if (n < 2 || !sx) return null;
  const r = sy / sx;
  const ss = pairs.reduce((s, [y, x]) => s + (y - r * x) ** 2, 0);
  return { rate: r, variance: (ss / (sx * sx)) * (n / (n - 1)) };
}

/**
 * Rate ratio (ads / no-ads) with a 95% interval on the log scale, from two
 * clusteredRate() results.
 */
function rateRatio(a, b) {
  if (!a || !b || !a.rate || !b.rate) return null;
  const ratio = a.rate / b.rate;
  const se = Math.sqrt(a.variance / (a.rate * a.rate) + b.variance / (b.rate * b.rate));
  return { ratio, low: ratio * Math.exp(-1.96 * se), high: ratio * Math.exp(1.96 * se) };
}

/**
 * The readout is only valid while the PostHog flag still has the variants and
 * split this file hashes with. Returns problems (empty = matches).
 * @param {Array<{key: string, rollout_percentage: number}>} flagVariants from the flag's multivariate config
 */
function variantConfigProblems(flagVariants) {
  const got = (flagVariants || []).map((v) => `${v.key}:${v.rollout_percentage}`).join(',');
  const want = VARIANTS.map((v) => `${v.key}:${v.pct}`).join(',');
  return got === want ? [] : [`flag variants are ${got || 'missing'}, readout assumes ${want}`];
}

module.exports = {
  ARMS, NO_AD_COUNTRIES, VARIANTS, flagHash, assignedVariant, assignArm, summarizeArms,
  sampleRatioP, clusteredRate, rateRatio, variantConfigProblems,
};
