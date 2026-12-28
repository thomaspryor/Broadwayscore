/**
 * social-channels-report.js — the weekly social channels email (BRO-9741).
 *
 * Pure: no I/O. scripts/email-social-report.js fetches Buffer posts and
 * PostHog visits, this module turns them into the report, and
 * scripts/lib/social-channels-email.js renders it.
 *
 * The owner's rule for every claim (Dec 21-22 2026): a change counts only
 * against a fair comparison (the channel's own normal), when it is bigger
 * than normal weekly noise, and when it leads to a decision. A week with
 * nothing beyond normal says so. Weekly judging goes through insight-gate.js
 * (judgeWeek); see ./insight-gate-adapter.js.
 *
 * Fairness of "this week vs normal": Buffer only reports a post's totals so
 * far, so an old post has had longer to collect views than a new one. Each
 * Monday run stores this week's numbers as measured that Monday (the
 * snapshot), and later weeks compare against those snapshots, so every week
 * is measured at the same point. Weeks from before the first snapshot are
 * rebuilt from today's totals (backfilled), which flatters them; while fewer
 * than MIN_REAL_WEEKS real snapshots exist, a "below normal" verdict is not
 * shown, since it could come from that flattery alone.
 *
 * Where a number comes from, per network (Buffer, checked Dec 22 2026):
 *   reach   views (Instagram, Threads, TikTok, YouTube) or impressions (X, Facebook); Bluesky none
 *   likes   reactions + comments + shares + reposts + quotes + saves (every network)
 *   clicks  link clicks, X and Facebook only
 *   follows new followers from a post, Instagram only
 *   watch   average seconds watched, TikTok (and Instagram videos)
 * Buffer's API has no follower counts for any network.
 */
const { judgeWeek } = require('./insight-gate-adapter');

const NETWORKS = ['twitter', 'threads', 'bluesky', 'facebook', 'instagram', 'tiktok', 'youtube'];
const NETWORK_NAMES = { twitter: 'X', bluesky: 'Bluesky', threads: 'Threads', instagram: 'Instagram', facebook: 'Facebook', tiktok: 'TikTok', youtube: 'YouTube' };
// Short names for table cells (one line on a phone).
const LANE_SHORT = { score: 'Review scores', brief: 'Compare', 'london-compare': 'London compare', 'weekly-roundup': 'Weekly roundup', 'closing-soon': 'Closing soon', video: 'Videos', other: 'Other' };
const LANE_NAMES = { score: 'review score posts', brief: 'compare posts', 'london-compare': 'London comparison posts', 'weekly-roundup': 'weekly roundups', 'closing-soon': 'closing soon posts', video: 'videos', other: 'other posts' };
const DAY_MS = 86400000;
const WEEKS = 8;
const MIN_REAL_WEEKS = 4;
// A post "stood out" when it reached STANDOUT_X times its network's typical
// post, with at least STANDOUT_MIN_REACH people, judged against at least
// STANDOUT_MIN_BASELINE earlier posts on that network.
const STANDOUT_X = 3;
const STANDOUT_MIN_REACH = 150;
const STANDOUT_MIN_BASELINE = 8;
// Networks whose public profile shows a follower count (social-followers.js).
const FOLLOWER_NETWORKS = ['bluesky', 'instagram', 'tiktok', 'youtube'];
// A best post needs at least this many views, so 40 views against a typical 4 does not lead the list.
const TOP_MIN_REACH = 50;
// Post types are compared over 8 weeks only when each side has this many posts.
const LANE_MIN_POSTS = 8;
const LANE_GAP = 1.5;
const LANE_MIN_NETWORKS = 2;
// A week first measured more than this long after it ended is not comparable.
// Weeks end at 00:00 UTC Monday; the run is Monday 09:30 UTC (13:30 backup), so a
// first measurement up to Tuesday afternoon UTC still counts as on time.
// HogQL match() pattern for the domains the traffic email's sourceName() calls Reddit.
const REDDIT_DOMAIN_RE = '(^|\\\\.)reddit\\\\.|^com\\\\.reddit\\\\.';
const LATE_MS = 42 * 3600 * 1000;

const networkName = (s) => NETWORK_NAMES[s] || s;

/** Monday of the UTC week holding ms, as YYYY-MM-DD. */
function weekKey(ms) {
  // Monday-start weeks in UTC, matching how the Monday traffic email dates visits.
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - day * DAY_MS).toISOString().slice(0, 10);
}
const addWeeks = (key, n) => new Date(Date.parse(`${key}T12:00:00Z`) + n * 7 * DAY_MS).toISOString().slice(0, 10);

function median(xs) {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

/** Buffer metrics [{type,value}] → the numbers this report uses. */
function postNumbers(metrics) {
  const m = {};
  for (const { type, value } of metrics || []) if (Number.isFinite(value)) m[type] = value;
  return {
    reach: m.views ?? m.impressions ?? null,
    likes: ['reactions', 'comments', 'shares', 'reposts', 'quotes', 'saves'].reduce((s, t) => s + (m[t] || 0), 0),
    comments: m.comments || 0,
    clicks: m.clicks ?? null,
    follows: m.follows ?? null,
    watch: m.averageTimeWatched ?? null,
  };
}

/** One network's week: posts → totals. */
function summarize(posts, service) {
  const withReach = posts.filter((p) => p.reach != null);
  const reach = withReach.reduce((s, p) => s + p.reach, 0);
  const likesOnReach = withReach.reduce((s, p) => s + p.likes, 0);
  const clicks = posts.filter((p) => p.clicks != null);
  const follows = posts.filter((p) => p.follows != null);
  const watch = posts.filter((p) => p.watch != null && p.watch > 0);
  return {
    posts: posts.length,
    // A week with no posts reached 0 people; null only for a network that reports no reach (Bluesky).
    reach: withReach.length ? reach : (posts.length || service === 'bluesky' ? null : 0),
    medianReach: median(withReach.map((p) => p.reach)),
    likes: posts.reduce((s, p) => s + p.likes, 0),
    comments: posts.reduce((s, p) => s + p.comments, 0),
    likeRate: reach > 0 ? likesOnReach / reach : null,
    likesOnReach,
    clicks: clicks.length ? clicks.reduce((s, p) => s + p.clicks, 0) : null,
    follows: follows.length ? follows.reduce((s, p) => s + p.follows, 0) : null,
    watch: watch.length ? median(watch.map((p) => p.watch)) : null,
  };
}

/**
 * Posts (buildPostRows rows from social-report.js, plus metrics) → per-week,
 * per-network summaries for every week in `weeks`.
 */
function weeklyFromPosts(posts, weeks) {
  const out = {};
  for (const w of weeks) out[w] = {};
  const byWeek = {};
  for (const p of posts) {
    const w = weekKey(Date.parse(p.sentAt));
    if (!(w in out)) continue;
    ((byWeek[w] ||= {})[p.service] ||= []).push(p);
  }
  for (const w of weeks) for (const s of NETWORKS) out[w][s] = summarize((byWeek[w] && byWeek[w][s]) || [], s);
  return out;
}

/**
 * @param posts   [{id, service, sentAt, lane, title, link, metrics}] sent posts, 9+ weeks
 * @param people  {week: {network: uniquePeople}} people the automatic posts sent to the site
 * @param peopleTotal {week: uniquePeople} the same across all networks, deduplicated
 * @param reddit  {week: uniquePeople} people from Reddit (the owner's own posts; shown apart)
 * @param history {weeks: {week: {backfilled?, networks: {network: summary}}}} stored snapshots
 * @param now     ms; the report covers the last full Mon-Sun week (UTC) before now
 * @returns {report, history} report for the email, history with this week's snapshot added
 */
function buildChannelsReport({ posts = [], people = {}, peopleTotal = {}, reddit = {}, funnel = null, followers = null, failed = [], history = { weeks: {} }, now = Date.now() } = {}) {
  const week = addWeeks(weekKey(now), -1);
  const prior = Array.from({ length: WEEKS }, (_, i) => addWeeks(week, i - WEEKS)); // oldest first
  const rows = posts.map((p) => ({ ...p, ...postNumbers(p.metrics), week: weekKey(Date.parse(p.sentAt)) }));
  const rebuilt = weeklyFromPosts(rows, [...prior, week]);

  const stored = (history && history.weeks) || {};
  const weekData = {};
  for (const w of prior) weekData[w] = stored[w] && !stored[w].backfilled ? stored[w] : { backfilled: true, networks: rebuilt[w] };
  // A re-run (backup cron, redispatch, manual run) keeps the snapshot taken on
  // time and never re-measures the week at a later age. A first measurement
  // more than LATE_MS after the week ended is not comparable either, so it is
  // stored as backfilled.
  const existing = stored[week] || null; // kept as is, backfilled or not: never re-measured
  const late = now - Date.parse(`${addWeeks(week, 1)}T00:00:00Z`) > LATE_MS;
  weekData[week] = existing || { networks: rebuilt[week], measuredAt: new Date(now).toISOString(), ...(late ? { backfilled: true } : {}) };
  // Follower counts are read live each run (public profile pages). A network's
  // first reading of a week is kept; a re-run only fills networks the first run
  // could not read. A reading under half (or over 3x + 100) the last one is
  // taken for a misread page and dropped, so it cannot stick and skew later weeks.
  const lastReading = (n) => { for (let i = prior.length - 1; i >= 0; i--) { const v = ((stored[prior[i]] || {}).followers || {})[n]; if (Number.isFinite(v)) return { v, week: prior[i] }; } return null; };
  const followersRejected = [];
  if (followers) {
    const have = weekData[week].followers || {};
    const add = {};
    for (const [n, v] of Object.entries(followers)) {
      if (!Number.isFinite(v) || Number.isFinite(have[n])) continue;
      const last = lastReading(n);
      if (last && last.v >= 20 && (v < last.v * 0.5 || v > last.v * 3 + 100)) { followersRejected.push({ network: n, read: v, last: last.v }); continue; }
      add[n] = v;
    }
    if (Object.keys(add).length) weekData[week] = { ...weekData[week], followers: { ...have, ...add } };
  }
  const realWeeks = prior.filter((w) => !weekData[w].backfilled).length;
  const firstWeek = (net) => rows.filter((r) => !net || r.service === net).reduce((m, r) => (m && m < r.week ? m : r.week), null);
  // Weeks before an account's first post are not "zero weeks" (per network too).
  const judgedFor = (net) => { const f = firstWeek(net); return f ? prior.filter((w) => w >= f) : []; };
  const judged = judgedFor(null);
  // Trends compare the latest half of the judged weeks with the half before it.
  const half = Math.floor(judged.length / 2);
  const recentHalf = half >= 3 ? judged.slice(-half) : [];
  const earlierHalf = half >= 3 ? judged.slice(-2 * half, -half) : [];

  // Buffer metrics: a drop counts only against weeks measured the same way (real
  // snapshots), and only once MIN_REAL_WEEKS of them exist. Backfilled weeks are
  // flattered, so a drop against them could be that flattery alone.
  const judgeBuffer = (cur, weeks, valueOf) => {
    const j = judgeWeek(cur, weeks.map(valueOf));
    if (j.verdict !== 'down') return j;
    const real = weeks.filter((w) => !weekData[w].backfilled);
    if (real.length < MIN_REAL_WEEKS) return { ...j, verdict: 'normal', downHeld: true };
    const r = judgeWeek(cur, real.map(valueOf));
    return r.verdict === 'down' ? r : { ...r, verdict: r.verdict === 'too-few' ? 'too-few' : 'normal' };
  };
  const sum = (w, key, nets = NETWORKS) => nets.reduce((s, n) => s + ((weekData[w].networks[n] || {})[key] || 0), 0);
  const peopleIn = (w, n) => ((people[w] || {})[n] || 0);
  // Total people across networks: the deduplicated count when given (a reader
  // who came from two networks is one person), else the per-network sum.
  const peopleAll = (w) => (Number.isFinite(peopleTotal[w]) ? peopleTotal[w] : NETWORKS.reduce((s, n) => s + peopleIn(w, n), 0));
  const reachNets = NETWORKS.filter((n) => n !== 'bluesky');

  // Headline numbers: this week, its normal range, and whether it is outside it.
  const tiles = {
    reach: { key: 'reach', value: sum(week, 'reach', reachNets), ...judgeBuffer(sum(week, 'reach', reachNets), judged, (w) => sum(w, 'reach', reachNets)) },
    likes: { key: 'likes', value: sum(week, 'likes'), ...judgeBuffer(sum(week, 'likes'), judged, (w) => sum(w, 'likes')) },
    // Visits come straight from PostHog for every week, so drops are fair from day one.
    people: { key: 'people', value: peopleAll(week), ...judgeWeek(peopleAll(week), judged.map(peopleAll)) },
    reddit: { key: 'reddit', value: reddit[week] || 0, ...judgeWeek(reddit[week] || 0, prior.map((w) => reddit[w] || 0)) },
  };
  // Engagement rate: likes, comments and shares per view, on the networks that
  // report views. Shown with its pooled 8-week usual, not judged: the weekly
  // noise gate is built for counts, not rates.
  const reachSum = (ws) => ws.reduce((s, w) => s + sum(w, 'reach', reachNets), 0);
  // Only likes on posts that reported views count (as in the network table);
  // snapshots stored before that field existed fall back to the network's likes.
  const likesOnReach = (ws) => ws.reduce((s, w) => s + reachNets.reduce((t, n) => { const x = weekData[w].networks[n] || {}; return t + (x.likesOnReach ?? (x.reach ? x.likes || 0 : 0)); }, 0), 0);
  tiles.rate = { key: 'rate', value: reachSum([week]) > 0 ? likesOnReach([week]) / reachSum([week]) : null, usual: reachSum(judged) > 0 ? likesOnReach(judged) / reachSum(judged) : null };
  // Beyond normal only when this week's rate is outside a 99% prediction
  // interval from the earlier weeks' rates (6+ weeks; Student t, so about 1
  // week in 100 by chance). Being merely the highest of 8 happens 2 weeks in 9.
  // A drop waits for MIN_REAL_WEEKS measured the same way, like the counts.
  const weekRates = judged.filter((w) => reachSum([w]) > 0).map((w) => likesOnReach([w]) / reachSum([w]));
  if (tiles.rate.value != null) {
    const mu = weekRates.reduce((a, b) => a + b, 0) / (weekRates.length || 1);
    const sd = Math.sqrt(weekRates.reduce((a, b) => a + (b - mu) ** 2, 0) / Math.max(1, weekRates.length - 1));
    const n = weekRates.length;
    const T995 = { 5: 4.03, 6: 3.71, 7: 3.5, 8: 3.36, 9: 3.25, 10: 3.17, 11: 3.11 }; // two-sided 99%, by degrees of freedom
    const lim = sd * Math.sqrt(1 + 1 / Math.max(1, n)) * (T995[n - 1] || 3.11);
    const d = tiles.rate.value - mu;
    tiles.rate.verdict = n < 6 ? 'too-few' : sd > 0 && d > lim ? 'up' : sd > 0 && d < -lim && realWeeks >= MIN_REAL_WEEKS ? 'down' : 'normal';
  }
  const posted = sum(week, 'posts');
  const postedNormal = median(judged.map((w) => sum(w, 'posts')));

  // Per network: this week against its own normal.
  const networks = NETWORKS.map((n) => {
    const cur = weekData[week].networks[n] || summarize([], n);
    const own = judgedFor(n);
    const val = (key) => (w) => (weekData[w].networks[n] || {})[key] || 0;
    const eight = summarize(rows.filter((r) => r.service === n && own.includes(r.week)));
    return {
      network: n,
      name: networkName(n),
      ...cur,
      people: peopleIn(week, n),
      reachJudge: cur.reach == null ? null : judgeBuffer(cur.reach, own, val('reach')),
      likesJudge: judgeBuffer(cur.likes, own, val('likes')),
      peopleJudge: judgeWeek(peopleIn(week, n), own.map((w) => peopleIn(w, n))),
      weeksJudged: own.length,
      normal: { medianReach: eight.medianReach, likeRate: eight.likeRate, watch: eight.watch, postsPerWeek: own.length ? eight.posts / own.length : null, peoplePerWeek: own.length ? own.reduce((s, w) => s + peopleIn(w, n), 0) / own.length : null },
    };
  }).filter((r) => r.posts > 0 || r.normal.postsPerWeek > 0);

  // Posts that stood out: far above their own network's typical post.
  const standouts = rows.filter((r) => r.week === week && r.reach != null).map((r) => {
    const base = rows.filter((b) => b.service === r.service && prior.includes(b.week) && b.reach != null);
    const typical = median(base.map((b) => b.reach));
    return { ...r, typical, times: typical ? r.reach / typical : null, baseline: base.length };
  }).filter((r) => r.baseline >= STANDOUT_MIN_BASELINE && r.reach >= STANDOUT_MIN_REACH && r.times >= STANDOUT_X)
    .sort((a, b) => b.times - a.times).slice(0, 3);

  const patternOut = {};
  const standoutPattern = describeStandouts(standouts, rows, prior, patternOut);

  // Post types over the 8 earlier weeks (this week's young posts left out, so
  // a type posted mostly lately is not judged on half-grown numbers). Compared
  // inside each network: a type's typical post against the network's typical
  // post. A type counts as better or worse only when that holds on at least
  // LANE_MIN_NETWORKS networks with LANE_MIN_POSTS posts each, so one network's
  // habits (videos only exist on TikTok and YouTube) cannot pass for a type effect.
  const window = rows.filter((r) => prior.includes(r.week) && r.reach != null);
  const lanes = [];
  for (const lane of new Set(window.map((r) => r.lane))) {
    const per = [];
    for (const n of NETWORKS) {
      const mine = window.filter((r) => r.service === n && r.lane === lane).map((r) => r.reach);
      const rest = window.filter((r) => r.service === n && r.lane !== lane).map((r) => r.reach);
      if (mine.length >= LANE_MIN_POSTS && rest.length >= LANE_MIN_POSTS) per.push({ network: n, posts: mine.length, ratio: median(mine) / Math.max(1, median(rest)) });
    }
    if (per.length >= LANE_MIN_NETWORKS) lanes.push({ lane, name: LANE_NAMES[lane] || lane, networks: per, posts: per.reduce((s, x) => s + x.posts, 0), index: median(per.map((x) => x.ratio)) });
  }
  lanes.sort((a, b) => b.index - a.index);

  // Audience: followers where the network shows a public count. A network whose
  // page did not answer shows its latest earlier reading, marked carried, so a
  // failed read does not shrink the total. The change is shown only against
  // last week's reading, so it is always one week's change.
  const audience = NETWORKS.map((n) => {
    const own = ((weekData[week].followers || {})[n]);
    const last = lastReading(n);
    const carried = !Number.isFinite(own) && !!last;
    const nowN = Number.isFinite(own) ? own : carried ? last.v : null;
    const change = Number.isFinite(own) && last && last.week === prior[prior.length - 1] ? own - last.v : null;
    return { network: n, name: networkName(n), followers: nowN, carried, carriedFrom: carried ? last.week : null, change };
  }).filter((a) => networks.some((r) => r.network === a.network));
  const knownFollowers = audience.filter((a) => a.followers != null);

  // Top posts this week: against their own network's typical post, so a
  // TikTok video and an X card are compared fairly. Bluesky reports no views.
  const typicalOf = {};
  for (const n of NETWORKS) typicalOf[n] = median(rows.filter((b) => b.service === n && prior.includes(b.week) && b.reach != null).map((b) => b.reach));
  const baseCount = (n) => rows.filter((b) => b.service === n && prior.includes(b.week) && b.reach != null).length;
  const topPosts = rows.filter((r) => r.week === week && r.reach != null && r.reach >= TOP_MIN_REACH && typicalOf[r.service] && baseCount(r.service) >= STANDOUT_MIN_BASELINE)
    .map((r) => ({ id: r.id, link: r.link, title: r.title || 'Untitled post', network: r.service, name: networkName(r.service), lane: r.lane, laneName: LANE_NAMES[r.lane] || r.lane, reach: r.reach, likes: r.likes, times: r.reach / typicalOf[r.service], likeRate: r.reach > 0 ? r.likes / r.reach : null }))
    .sort((a, b) => b.times - a.times).slice(0, 5)
    .map((p) => ({ ...p, breakout: standouts.some((x) => x.id === p.id) }));

  // Post types, all of them, over the 8 earlier weeks: posts, views against the
  // other posts on the same network (median across networks with 3+ of each), likes per view.
  const types = [];
  const win8 = rows.filter((r) => prior.includes(r.week));
  for (const lane of new Set(win8.map((r) => r.lane))) {
    const mine = win8.filter((r) => r.lane === lane);
    const ratios = [];
    // Against the other posts on the same network: a type that is all a
    // network posts (videos on TikTok) has nothing to be compared with there.
    for (const n of NETWORKS) {
      const m = mine.filter((r) => r.service === n && r.reach != null).map((r) => r.reach);
      const rest = win8.filter((r) => r.service === n && r.lane !== lane && r.reach != null).map((r) => r.reach);
      if (m.length >= 3 && rest.length >= 3) ratios.push(median(m) / Math.max(1, median(rest)));
    }
    // Trend: the share of this type's posts that beat their network's other
    // posts (median), latest half of the weeks against the half before.
    // The bar is set inside each period, so posts are compared with posts of the same age.
    const beats = (ws) => {
      const bar = Object.fromEntries(NETWORKS.map((n) => [n, median(win8.filter((r) => ws.includes(r.week) && r.service === n && r.lane !== lane && r.reach != null).map((r) => r.reach))]));
      const ps = mine.filter((r) => ws.includes(r.week) && r.reach != null && bar[r.service] != null);
      return [ps.filter((r) => r.reach > bar[r.service]).length, ps.length];
    };
    const [bA, nA] = beats(recentHalf); const [bB, nB] = beats(earlierHalf);
    const withReach = mine.filter((r) => r.reach != null);
    const reachSum = withReach.reduce((s, r) => s + r.reach, 0);
    types.push({ trend: shareTrend(bA, nA, bB, nB, { minN: 8 }), lane, name: LANE_SHORT[lane] || cap(LANE_NAMES[lane] || lane), posts: mine.length, index: ratios.length ? median(ratios) : null,
      likeRate: reachSum > 0 ? withReach.reduce((s, r) => s + r.likes, 0) / reachSum : null,
      strong: lanes.some((l) => l.lane === lane && l.networks.every((x) => x.ratio >= LANE_GAP)),
      weak: lanes.some((l) => l.lane === lane && l.networks.every((x) => x.ratio <= 1 / LANE_GAP)) });
  }
  types.sort((a, b) => (b.posts - a.posts));

  // What people who came from posts did on the site, against people from Google
  // (the site's biggest source) and from Reddit. 8 earlier weeks summed, since one
  // week of posts brings too few people to read a rate.
  const funnelSum = (g, weeks) => weeks.reduce((acc, w) => { const f = (funnel[w] || {})[g] || {}; for (const k of ['people', 'multi', 'back', 'buyers']) acc[k] += f[k] || 0; return acc; }, { people: 0, multi: 0, back: 0, buyers: 0 });
  // A failed query (funnel null) shows as unavailable, never as zeros.
  // Each source's people this week are judged against its own weeks; each
  // share carries a trend (latest half of the weeks against the half before).
  // Reddit and Google don't depend on the autoposts, so they use all 8 weeks.
  const funnelRows = funnel && ['posts', 'reddit', 'search'].map((g) => {
    // Only weeks the query covered: a week missing from the data is unknown, not zero.
    const ws = (g === 'posts' && judged.length ? judged : prior).filter((w) => w in funnel);
    const h = Math.floor(ws.length / 2);
    const cur = funnelSum(g, [week]);
    const r = funnelSum(g, h >= 3 ? ws.slice(-h) : []); const e = funnelSum(g, h >= 3 ? ws.slice(-2 * h, -h) : []);
    return { group: g, week: cur, eight: funnelSum(g, ws), weeks: ws.length,
      usual: median(ws.map((w) => funnelSum(g, [w]).people)),
      peopleJudge: judgeWeek(cur.people, ws.map((w) => funnelSum(g, [w]).people)),
      trend: Object.fromEntries(['multi', 'back', 'buyers'].map((k) => [k, shareTrend(r[k], r.people, e[k], e.people)])) };
  });

  // Video watching: TikTok and Instagram report average seconds watched.
  const video = networks.filter((r) => r.watch != null || r.normal.watch != null).map((r) => ({ network: r.network, name: r.name, watch: r.watch, usual: r.normal.watch }));

  // Funnel strip: this week's views, likes, link clicks (X + Facebook), site visits, ticket clicks.
  const clicks = networks.reduce((s, r) => s + (r.clicks || 0), 0);
  const failedThisWeek = failed.filter((f) => f.dueAt && weekKey(Date.parse(f.dueAt)) === week);

  // Decisions: only what clears a fair comparison and points at an action.
  const decisions = [];
  for (const l of lanes) {
    const allUp = l.networks.every((x) => x.ratio >= LANE_GAP);
    const allDown = l.networks.every((x) => x.ratio <= 1 / LANE_GAP);
    if (!allUp && !allDown) continue;
    const names = l.networks.map((x) => networkName(x.network)).join(', ');
    decisions.push({ kind: 'lane', text: allUp
      ? `${cap(l.name)} reached about ${l.index.toFixed(1)} times as many as other posts on the same network, on every network with enough of them (${names}; ${l.posts} posts, last ${WEEKS} weeks). Worth posting more of them.`
      : `${cap(l.name)} reached about ${Math.round(l.index * 100)}% of what other posts reach on the same network, on every network with enough of them (${names}; ${l.posts} posts, last ${WEEKS} weeks). Worth posting fewer, or changing them.` });
  }
  const zeroSite = networks.filter((r) => r.weeksJudged >= WEEKS && r.normal.postsPerWeek >= 2 && (r.normal.peoplePerWeek || 0) < 1 && !['tiktok', 'youtube', 'instagram'].includes(r.network));
  for (const r of zeroSite) decisions.push({ kind: 'network', text: `${r.name} sent fewer than 1 visit a week to the site over ${WEEKS} weeks while posting ${r.normal.postsPerWeek.toFixed(0)} times a week. If site visits are the goal, it is the first network to cut.` });
  for (const s of standouts) decisions.push({ kind: 'standout', text: `"${s.title}" on ${networkName(s.service)} reached ${fmt(s.reach)}, ${s.times.toFixed(1)} times a typical ${networkName(s.service)} post. One post proves little, but it is worth a look at what made it travel.` });

  // The headline uses only the three totals and the strict standout test. The
  // per-network table colours its own cells, but with ~20 per-network checks a
  // week one would trip by chance most weeks, so they never drive the headline.
  const flagged = [tiles.reach, tiles.likes, tiles.people].filter((t) => t.verdict === 'up' || t.verdict === 'down');
  const tileFlags = flagged.map((t) => `${{ reach: 'Views and impressions', likes: 'Likes and comments', people: 'Site visits from posts' }[t.key]} ${t.verdict === 'up' ? 'above' : 'below'} normal`);
  // Name the post once; the numbers live in the breakout section, not here too.
  const titles = [...new Set(standouts.map((s) => s.title || 'A post'))];
  const nets = standouts.map((s) => networkName(s.service));
  const andList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : xs[0]);
  const standoutLine = !standouts.length ? null
    : titles.length === 1 ? `${titles[0].replace(/ \(video\)$/, ' video')} broke out on ${andList([...new Set(nets)])}`
      : `${standouts.length === 1 ? 'One post' : `${standouts.length} posts`} broke out, on ${andList([...new Set(nets)])}`;
  // A silent week is never "nothing moved": the owner must hear that posting stopped, whatever the reason.
  const silent = posted === 0 && postedNormal >= 1;
  const silentLine = silent ? `No automatic posts went out (usual ${Math.round(postedNormal)}). They go out only for openings, shows closing soon and the weekly roundup` : null;
  const lines = [silentLine, ...tileFlags, standoutLine].filter(Boolean);
  const verdict = lines.length ? `${lines.join('. ')}.` : 'Nothing moved outside its normal range this week.';

  // What to try next: only calls that cleared a test (a breakout pattern beyond
  // chance, a post type whose record moved beyond chance), plus the slow
  // 8-week calls in the first email of each month. Empty means nothing qualified.
  const nextSteps = [];
  if (patternOut.proven) nextSteps.push(`Post more ${patternOut.proven}: they break out more often than other posts, by more than chance.`);
  // Only types the table can show a figure for, so advice never sits beside a dash.
  for (const t of types.filter((x) => x.index != null)) {
    if (t.trend === 'up') nextSteps.push(`${t.name} posts have been beating their network more often lately, by more than chance. Post a few more and see if it holds.`);
    if (t.trend === 'down') nextSteps.push(`${t.name} posts have been beating their network less often lately, by more than chance. Worth a look at what changed in them.`);
  }
  if (new Date(now).getUTCDate() <= 7) for (const d of decisions) if (d.kind !== 'standout') nextSteps.push(d.text);

  const report = {
    nextSteps,
    generatedAt: new Date(now).toISOString(),
    week, weekEnd: addWeeks(week, 1), prior, realWeeks, minRealWeeks: MIN_REAL_WEEKS,
    // First email of the month carries the slow 8-week calls (post types, networks to cut).
    monthly: new Date(now).getUTCDate() <= 7,
    verdict, silent, posted, postedNormal, tiles, networks, standouts, standoutPattern, lanes, decisions,
    audience, followersKnown: knownFollowers.length,
    // Networks whose public page normally shows a count but gave none this week (and none to carry).
    followersMissing: audience.filter((a) => a.followers == null && FOLLOWER_NETWORKS.includes(a.network)).map((a) => a.name), followersTotal: knownFollowers.reduce((s, a) => s + a.followers, 0),
    followersChange: knownFollowers.some((a) => a.change != null) ? knownFollowers.reduce((s, a) => s + (a.change || 0), 0) : null,
    followersRejected,
    trendWeeks: half >= 3 ? half : null,
    // The usual week's follower change, once 4 week-on-week pairs were read.
    followersUsual: (() => { const ch = []; for (let i = 1; i < prior.length; i++) { const a = (stored[prior[i - 1]] || {}).followers || {}; const b = (stored[prior[i]] || {}).followers || {}; const both = Object.keys(b).filter((n) => Number.isFinite(a[n]) && Number.isFinite(b[n])); if (both.length) ch.push(both.reduce((t, n) => t + b[n] - a[n], 0)); } return ch.length >= 4 ? median(ch) : null; })(),
    topPosts, types, funnel: funnelRows, video, clicks, failed: failedThisWeek.map((f) => ({ network: f.service, name: networkName(f.service) })),
    judgedWeeks: judged.length,
    series: {
      people: [...prior, week].map((w) => ({ week: w, byNetwork: Object.fromEntries(NETWORKS.map((n) => [n, peopleIn(w, n)])) })),
      reddit: [...prior, week].map((w) => ({ week: w, people: reddit[w] || 0 })),
      reach: [...prior, week].map((w) => ({ week: w, reach: sum(w, 'reach', reachNets), backfilled: !!weekData[w].backfilled, byNetwork: Object.fromEntries(reachNets.map((n) => [n, (weekData[w].networks[n] || {}).reach || 0])) })),
    },
  };
  const oldest = addWeeks(week, -(WEEKS + 3)); // keep 12 weeks
  // The send receipt is separate from whether the snapshot counts for comparisons.
  const newHistory = { alreadyEmailed: !!(existing && existing.emailedAt), weeks: Object.fromEntries(Object.entries({ ...stored, [week]: weekData[week] }).filter(([w]) => w >= oldest)) };
  return { report, history: newHistory };
}

/**
 * What this week's breakout posts share, and whether past weeks back it up.
 * Same title on several networks means the content travelled, not one network.
 * A shared post type is checked against the 8 earlier weeks: how often that
 * type broke out (STANDOUT_X its network's typical post) against everything
 * else. "Do more" is said only when the type broke out at least twice and at
 * twice the rate of other posts; otherwise the line says it is not a pattern yet.
 */
function describeStandouts(standouts, rows, prior, out = {}) {
  if (!standouts.length) return null;
  const lines = [];
  const byTitle = {};
  for (const s of standouts) if (s.title) (byTitle[s.title] ||= []).push(s);
  const shared = Object.entries(byTitle).find(([, list]) => list.length >= 2);
  if (shared) {
    const nets = [...new Set(shared[1].map((s) => networkName(s.service)))];
    const what = shared[1].every((s) => s.lane === 'video') ? 'video' : 'post';
    if (nets.length > 1) lines.push(`${shared[1].length === standouts.length ? `Same ${what} on ` : `The same ${what} went big on `}${nets.slice(0, -1).join(', ')} and ${nets[nets.length - 1]}, so the content travelled, not one network.`);
  }
  const lanesSeen = [...new Set(standouts.map((s) => s.lane))];
  if (lanesSeen.length === 1 && lanesSeen[0]) {
    const lane = lanesSeen[0];
    const past = rows.filter((r) => prior.includes(r.week) && r.reach != null);
    const typicalBy = {};
    for (const n of new Set(past.map((r) => r.service))) typicalBy[n] = median(past.filter((r) => r.service === n).map((r) => r.reach));
    const broke = (r) => typicalBy[r.service] && r.reach >= STANDOUT_MIN_REACH && r.reach / typicalBy[r.service] >= STANDOUT_X;
    const mine = past.filter((r) => r.lane === lane);
    const rest = past.filter((r) => r.lane !== lane);
    const hitM = mine.filter(broke).length;
    const hitR = rest.filter(broke).length;
    const name = LANE_NAMES[lane] || lane;
    if (mine.length >= LANE_MIN_POSTS && rest.length >= LANE_MIN_POSTS) {
      const rateM = hitM / mine.length;
      const rateR = hitR / rest.length;
      const record = `Over the 8 weeks before, ${hitM} of ${mine.length} ${name} broke out, against ${hitR} of ${rest.length} other posts with a view count.`;
      const p = fisherGreater(hitM, mine.length, hitR, rest.length);
      if (rateM > rateR && p < 0.05) { lines.push(`${record} That is more than chance, so post more ${name}.`); out.proven = name; }
      else if (rateM > rateR) lines.push(`${record} Leaning toward ${name}, not proven yet.`);
      else lines.push(`${record} So ${name} are not a pattern yet.`);
    }
  }
  // Views are not visits: posts on these networks carry no link to the site.
  if (standouts.every((s) => ['tiktok', 'youtube', 'instagram'].includes(s.service))) lines.push(`${standouts.length === 1 ? 'It carries' : 'These carry'} no link, so views here bring no site visits.`);
  return lines.length ? lines.join(' ') : null;
}

/** One-sided Fisher exact test: chance of a hits share in group A at least this high if A and B were alike. */
function fisherGreater(a, nA, b, nB) {
  const k = a + b, n = nA + nB;
  const lnC = (x, y) => lnFact(x) - lnFact(y) - lnFact(x - y);
  const denom = lnC(n, k);
  let p = 0;
  for (let i = a; i <= Math.min(k, nA); i++) p += Math.exp(lnC(nA, i) + lnC(nB, k - i) - denom);
  return Math.min(1, p);
}
const LN_FACT = [0];
function lnFact(x) { for (let i = LN_FACT.length; i <= x; i++) LN_FACT[i] = LN_FACT[i - 1] + Math.log(i); return LN_FACT[x]; }

/**
 * Did a share move between two periods by more than chance? hits a of nA
 * (recent) against b of nB (earlier): 'up' or 'down' when a two-sided Fisher
 * test gives p < 0.05, else null. Each period needs 20+ people or posts.
 */
function shareTrend(a, nA, b, nB, { minN = 20, alpha = 0.05 } = {}) {
  if (nA < minN || nB < minN) return null;
  if (fisherGreater(a, nA, b, nB) < alpha / 2) return 'up';
  if (fisherGreater(b, nB, a, nA) < alpha / 2) return 'down';
  return null;
}

function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
function fmt(n) { return n == null ? 'n/a' : Math.round(n).toLocaleString('en-US'); }

/** Mark the week's snapshot as emailed (after a successful send). */
function markEmailed(history, week, at) {
  const h = { ...history, weeks: { ...history.weeks } };
  if (h.weeks[week]) h.weeks[week] = { ...h.weeks[week], emailedAt: at };
  delete h.alreadyEmailed;
  return h;
}

module.exports = { REDDIT_DOMAIN_RE, fisherGreater, shareTrend, describeStandouts, buildChannelsReport, markEmailed, weekKey, addWeeks, postNumbers, summarize, median, networkName, NETWORKS, NETWORK_NAMES, fmt };
