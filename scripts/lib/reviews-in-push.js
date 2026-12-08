/**
 * Pure decisions for the "The reviews are in" mobile push dispatched from
 * opening-night-broadcast.yml (BRO-6219). The app repo's sender does the
 * selecting and sending; this decides WHICH shows get dispatched and when the
 * web-side "pushed" marker may be written.
 */

const DAY_MS = 86_400_000;
const PUSH_CATEGORIES = new Set(['broadway', 'west-end']);
/** A show that opened longer ago than this never gets a late "reviews are in". */
const MAX_AGE_DAYS = 4;

/** The run-name the app workflow gives a reviews-in run (send-notifications.yml run-name). */
function runNameFor(showId) {
  return `send-notifications reviews-in ${showId}`;
}

/**
 * Shows to dispatch: ready for broadcast (same review thresholds as the email),
 * Broadway or West End only (Off-Broadway reaches people through their To Watch
 * list in the app), opened recently, and not already marked pushed.
 * @param {{readyIds: string[], shows: Array<object>, sent: Record<string, object>, now?: number}} input
 */
function pushCandidates({ readyIds, shows, sent, now = Date.now() }) {
  const byId = new Map(shows.map(s => [s.id, s]));
  const out = [];
  for (const id of readyIds) {
    const s = byId.get(id);
    if (!s) continue;
    const category = s.category || 'broadway';
    if (!PUSH_CATEGORIES.has(category)) continue;
    if (sent && sent[`push:${id}`]) continue;
    // First 10 chars: openingDate is a plain date, but a full timestamp must not read as NaN and drop the show.
    const opened = Date.parse(`${String(s.openingDate || '').slice(0, 10)}T12:00:00Z`);
    if (Number.isNaN(opened) || now - opened > MAX_AGE_DAYS * DAY_MS) continue;
    out.push({ id, slug: s.slug || s.id, title: s.title, category });
  }
  return out;
}

/**
 * What the app sender needs to match the "never miss" threshold modes (BRO-6583),
 * read from the mobile feed entry the same job just built (generate-mobile-artifacts.sh
 * runs before the push step). Same fields and gates the app shows:
 *   criticScore / criticLabel  only when the feed marks the score displayable (cr.q === 1);
 *                              an unqualified score never counts toward Gold or 75+
 *   audienceGrade              the letter (ag.g)
 *   showType                   'musical' | 'play' | ... (ty)
 * Empty strings mean "unknown" and the dispatch marks the facts as final
 * (facts=dispatch), so the app does not fill the gaps from an older live feed;
 * a mode it cannot confirm does not match (it never guesses).
 * @param {object|undefined} feedShow one entry of public/data/mobile-shows.json
 */
function feedFacts(feedShow) {
  const cr = feedShow && feedShow.cr;
  const shown = cr && cr.q === 1 && typeof cr.s === 'number' && Number.isFinite(cr.s);
  const ag = feedShow && feedShow.ag && typeof feedShow.ag.g === 'string' ? feedShow.ag.g : '';
  return {
    criticScore: shown ? String(Math.round(cr.s)) : '',
    criticLabel: shown && typeof cr.l === 'string' ? cr.l : '',
    audienceGrade: ag,
    showType: feedShow && typeof feedShow.ty === 'string' ? feedShow.ty : '',
  };
}

/** Which threshold modes these facts satisfy. MIRRORS the app's modesSatisfied (lib/alerts/review-modes.ts); keep in step. */
function qualFlags(facts) {
  const flags = [];
  if (facts.criticLabel === 'Critical Gold') flags.push('critical-gold');
  if (facts.criticScore !== '' && Number(facts.criticScore) >= 75) flags.push('recommended-75');
  if (facts.audienceGrade === 'A' || facts.audienceGrade === 'A+') flags.push('audience-a');
  if (facts.showType === 'musical') flags.push('new-musical');
  return flags;
}

/**
 * Shows that were pushed once and have since qualified for a threshold mode they did not
 * satisfy at push time (BRO-6662: the audience grade or a displayable score lands after the
 * critics). `pushfacts:<id>` is written by the dispatch with every mode the feed satisfied at push time
 * (and after each recheck); a show without it (pushed before this existed) is never rechecked, since
 * nobody can tell who already got it. Only the improvement triggers a dispatch, so a score
 * drifting 87 -> 88 costs nothing.
 * @param {{shows: Array<object>, sent: Record<string, object>, feedById: Map<string, object>, now?: number}} input
 */
function recheckCandidates({ shows, sent, feedById, now = Date.now() }) {
  const out = [];
  for (const s of shows) {
    if (!sent || !sent[`push:${s.id}`]) continue;
    const base = sent[`pushfacts:${s.id}`];
    if (!base || !Array.isArray(base.quals)) continue;
    const [candidate] = pushCandidates({ readyIds: [s.id], shows, sent: {}, now });
    if (!candidate) continue;
    const entry = feedById.get(s.id);
    if (!entry) continue;
    const facts = feedFacts(entry);
    const quals = qualFlags(facts);
    const gained = quals.filter(q => !base.quals.includes(q));
    if (gained.length === 0) continue;
    out.push({ ...candidate, facts, quals: [...new Set([...base.quals, ...quals])], gained });
  }
  return out;
}

/**
 * BRO-8914: is the LIVE site already showing this show's critic score? The app reads the live
 * mobile feed, so a "reviews are in" push sent before the deploy that carries the reviews lands
 * opens a show page with no reviews (Galileo, 2026-12-06: pushed 04:42Z, first deploy with its
 * reviews live 04:44:48Z, full set ~05:00Z). The dispatch holds the push (no marker, so the next
 * run retries) until the live entry has scored reviews AND the score is shown on the page (pq=1,
 * the same flag the app uses for "score or TBD").
 * @param {object|undefined} liveShow one entry of the live https://broadwayscorecard.com/data/mobile-shows.json
 */
function liveFeedShowsReviews(liveShow, builtShow) {
  const cr = liveShow && liveShow.cr;
  if (!(cr && cr.pq === 1 && typeof cr.rc === 'number' && cr.rc > 0
    && typeof cr.s === 'number' && Number.isFinite(cr.s))) return false;
  // An older deploy can carry a displayed score from far fewer reviews (an early-review score):
  // when this run's own build is known, the live count must reach at least half of it.
  const built = builtShow && builtShow.cr && builtShow.cr.rc;
  return !(typeof built === 'number' && built > 0 && cr.rc < Math.ceil(built / 2));
}

/** BRO-8914: a recheck push names modes (Gold, 75+, ...) the live page must already show. */
function liveFeedHasModes(liveShow, modes) {
  const live = qualFlags(feedFacts(liveShow));
  return (modes || []).every(m => live.includes(m));
}

/** The committed/built feed is trusted for facts only when it was built this recently (a retry can read an old committed file). */
const FEED_MAX_AGE_MS = 3 * 60 * 60 * 1000;
function feedIsFresh(ts, now = Date.now()) {
  const t = Date.parse(String(ts || ''));
  return !Number.isNaN(t) && now - t >= -60_000 && now - t <= FEED_MAX_AGE_MS;
}

/** The run we dispatched: matching name, created at or after the dispatch (clock-skew slack). */
function findDispatchedRun(runs, showId, dispatchedAtMs, slackMs = 60_000) {
  const name = runNameFor(showId);
  const hits = runs
    .filter(r => (r.displayTitle || r.name) === name)
    .filter(r => Date.parse(r.createdAt) >= dispatchedAtMs - slackMs)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return hits[0] || null;
}

/** 'pending' until the run finishes; 'sent' only on success (the app exits non-zero when no ticket was accepted). */
function runOutcome(run) {
  if (!run || run.status !== 'completed') return 'pending';
  return run.conclusion === 'success' ? 'sent' : 'failed';
}

/**
 * BRO-8927: shows the post-deploy push may try, without the broadcast workflow's readiness list.
 * Same rule as that workflow (evaluateBroadcastReadiness) on shows opened in the last 2 days, so the
 * deploy path never pushes a show the hourly path would still hold. The live-feed gate (BRO-8914) and the
 * push:<id> marker still decide in dispatch-reviews-in-push.js; this only builds the candidate list.
 * @param {{shows:object[], reviews:object[], now?:number, evaluate:(rows:object[], category:string)=>{ready:boolean}}} o
 * @returns {string[]} show ids
 */
/** America/New_York calendar day (YYYY-MM-DD) of an instant, so "opened today" matches the broadcast path. */
function etDay(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function readyShowIds({ shows, reviews, now = Date.now(), evaluate }) {
  const byShow = new Map();
  for (const r of reviews) {
    if (!byShow.has(r.showId)) byShow.set(r.showId, []);
    byShow.get(r.showId).push(r);
  }
  const out = [];
  for (const s of shows) {
    const category = s.category || 'broadway';
    if (!PUSH_CATEGORIES.has(category)) continue;
    // Same filter as opening-night-broadcast.yml's find step: open or upcoming, opened today or earlier.
    if (s.status !== 'open' && s.status !== 'upcoming') continue;
    const day = String(s.openingDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > etDay(now) || day < etDay(now - 2 * DAY_MS)) continue;
    if (evaluate(byShow.get(s.id) || [], category).ready) out.push(s.id);
  }
  return out;
}

module.exports = { readyShowIds, liveFeedShowsReviews, liveFeedHasModes, recheckCandidates, qualFlags, pushCandidates, feedFacts, feedIsFresh, findDispatchedRun, runOutcome, runNameFor, MAX_AGE_DAYS };
