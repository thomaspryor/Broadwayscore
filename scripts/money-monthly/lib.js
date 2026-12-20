'use strict';
// BRO-6773: pure logic for the monthly Profitability Scorecard email.
// Preview-only: nothing here sends or creates a broadcast (CLAUDE.md §17).

const { isLossDesignation, isRecoupedDesignation, hasNoInvestorsToRepay, ownReturnedEstimatePct, modelMiddleReturnedPct, lossDesignationFor } = require('../lib/commercial-designations');
const { weekTotal, priorYearWeekKey } = require('../lib/grosses-aggregate');
const { rangeOf, costRange, costRangeText } = require('../lib/cost-range');
const { foldDiacritics } = require('../lib/title-match');
const isFinalDesignation = (d) => isLossDesignation(d) || isRecoupedDesignation(d);

// A firstAdded day with more than this many entries is a bulk backfill, not news.
const BULK_DAY_THRESHOLD = 8;
const ESTIMATE_MOVE_MIN_PTS = 15;
// A reported weekly running cost is news when its citation is dated in the window and,
// if we held a figure at the last issue, it moved by at least this share.
const COST_MOVE_MIN_SHARE = 0.10;
const REPORTED_COST_METHODS = new Set(['trade-reported', 'producer-confirmed']);
// A capitalization already on the scorecard is news again when a dated source in the window revises it by this share.
const CAP_REVISION_MIN_SHARE = 0.05;
// More label-only estimate moves than this in one issue means the model itself changed: none are reported.
const MAX_UNEXPLAINED_MOVES = 5;
// A box office week is called a record only when it beats this many comparable prior-year weeks.
const RECORD_MIN_YEARS = 10;
const RECORD_WINDOW_DAYS = 7;
const SITE = 'https://broadwayscorecard.com';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function fmtDay(d) {
  const [y, m, day] = d.split('-').map(Number);
  return `${MONTHS[m - 1]} ${day}, ${y}`;
}

// Window for the issue: the calendar month before `today` (NY date string), or [since, today].
function resolveWindow({ today, month, since }) {
  const t = new Date(`${today}T12:00:00Z`);
  if (since) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new Error(`bad --since: ${since}`);
    // Owner (Dec 15): a catch-up issue is titled by the months it covers ("November and December").
    const months = [];
    for (let [y, m] = since.split('-').map(Number); `${y}-${String(m).padStart(2, '0')}` <= today.slice(0, 7); m === 12 ? (y++, m = 1) : m++) months.push(MONTHS[m - 1]);
    const crossesYear = since.slice(0, 4) !== today.slice(0, 4);
    const first = crossesYear ? `${months[0]} ${since.slice(0, 4)}` : months[0];
    const last = crossesYear ? `${months[months.length - 1]} ${today.slice(0, 4)}` : months[months.length - 1];
    const label = months.length === 1 ? months[0] : months.length === 2 ? `${first} and ${last}` : `${first} to ${last}`;
    return { start: since, end: today, label, monthKey: today.slice(0, 7), catchup: true };
  }
  let y; let m;
  if (month) {
    const mm = /^(\d{4})-(\d{2})$/.exec(month);
    if (!mm) throw new Error(`bad --month: ${month}`);
    y = Number(mm[1]); m = Number(mm[2]);
  } else {
    y = t.getUTCFullYear(); m = t.getUTCMonth(); // 0-based current month == 1-based previous month
    if (m === 0) { y -= 1; m = 12; }
  }
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const pad = (n) => String(n).padStart(2, '0');
  return { start: `${y}-${pad(m)}-01`, end: `${y}-${pad(m)}-${pad(last)}`, label: MONTHS[m - 1], monthKey: `${y}-${pad(m)}`, catchup: false };
}

// UTC instant of midnight in New York on a YYYY-MM-DD date (EDT -04:00 or EST -05:00 by date):
// the "as of" moment for the estimate baseline fetched from the data repo's history.
function nyMidnightUtc(iso) {
  // Midnight itself decides the offset: DST changes at 2am, so noon on Nov 1 or Mar 8 would mislead.
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  for (const off of ['04', '05']) {
    const at = `${iso}T${off}:00:00Z`;
    const p = Object.fromEntries(fmt.formatToParts(new Date(at)).map((x) => [x.type, x.value]));
    if (`${p.year}-${p.month}-${p.day}` === iso && p.hour === '00') return at;
  }
  throw new Error(`no New York midnight found for ${iso}`);
}

function usd(n) {
  if (!Number.isFinite(n)) return '';
  // Owner (Dec 16): big totals are whole numbers ($981M, $1,044M), never $980.6M or $1.04B.
  if (n >= 1e8) return `$${Math.round(n / 1e6).toLocaleString('en-US')}M`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`; // $17M, never $17.0M
  return `$${Math.round(n / 1e3)}K`;
}

const monthBefore = (ym) => { const [y, m] = ym.split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };

// Recoupment is news when its month sits inside the window, or (monthly issues only)
// is the month before and we learned it inside the window (ingest lag). Catch-up windows
// get no grace, so a backfilled older recoupment cannot ride in on a long --since.
function isRecoupmentNews(e, w) {
  if (!e || !e.recouped || !/^\d{4}-\d{2}$/.test(e.recoupedDate || '')) return false;
  const d = e.recoupedDate;
  // A recoupment dated inside the window is news. firstAdded is when the show's record was made, often
  // months before it recouped (Buena Vista Social Club: added Oct 2026, recouped Dec 2026), so it is not a test here.
  if (d >= w.start.slice(0, 7) && d <= w.end.slice(0, 7)) return !e.firstAdded || String(e.firstAdded).slice(0, 10) <= w.end;
  const fa = e.firstAdded ? String(e.firstAdded).slice(0, 10) : null;
  return !w.catchup && !!fa && fa >= w.start && fa <= w.end && d === monthBefore(w.start.slice(0, 7));
}

const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const MONTH_RE = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
const DATE_RE = new RegExp(`\\b${MONTH_RE} (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b|\\b(\\d{1,2}) ${MONTH_RE} (\\d{4})\\b|\\b(\\d{4})-(\\d{2})-(\\d{2})\\b`, 'gi');
const realDate = (y, mo, d) => { const t = new Date(Date.UTC(+y, +mo - 1, +d)); return t.getUTCFullYear() === +y && t.getUTCMonth() === +mo - 1 && t.getUTCDate() === +d; };
// Publication date of the source a capitalization figure came from, as YYYY-MM-DD, or null.
// Citations name the primary source first ("NYT (Jun 8, 2026) ...; THR (Aug 11, 2026) repeated it"),
// so the FIRST full date wins: later corroborating mentions must not make an old figure look new.
// Dates after `notAfter` (e.g. an opening date the article mentions) are skipped.
function capitalizationPublishedDate(src, notAfter) {
  if (!src) return null;
  // Never read a date out of a URL (CLAUDE.md rule 3): only the citation text counts.
  for (const m of String(src).replace(/https?:\/\/\S+/g, ' ').matchAll(DATE_RE)) {
    const [y, mo, d] = m[1] ? [m[3], MONTH_NUM[m[1].slice(0, 3).toLowerCase()], m[2]]
      : m[4] ? [m[6], MONTH_NUM[m[5].slice(0, 3).toLowerCase()], m[4]] : [m[7], m[8], m[9]];
    if (!realDate(y, mo, d)) continue;
    const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (!notAfter || iso <= notAfter) return iso;
  }
  return null;
}

// Last N days before the window: an article from then that we only ingested inside the window
// (monthly issues only) still counts, so ingest lag cannot drop a figure from every issue.
const CAP_GRACE_DAYS = 7;
const daysBefore = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);

// One guard for "this capitalization figure is a cited, public number" (BRO-9015). Placeholder
// citations ("No verified public source found", "Not publicly disclosed ...") are not citations.
const NO_CITATION_RE = /^\s*(no verified|not publicly|no public|not disclosed)/i;
function hasCitedCapitalization(e) {
  return !!e && Number.isFinite(e.capitalization) && !!e.capitalizationSource && !NO_CITATION_RE.test(e.capitalizationSource) && !e.modelCapitalizationEstimate;
}
const capOf = (e) => (hasCitedCapitalization(e) ? { value: e.capitalization, upTo: e.capitalizationBasis === 'maximum' } : null);
// Outlet named at the start of a citation: "Broadway Journal (Nov 23, 2026): ..." -> "Broadway Journal".
const outletOf = (src) => { if (/^\s*https?:\/\//i.test(String(src || ''))) return null; const m = /^\s*([^(:;]{2,40}?)\s*[(:]/.exec(String(src || '')); return m ? m[1].trim() : null; };

function bulkDays(commercial) {
  const counts = {};
  for (const e of Object.values(commercial)) {
    if (e && e.firstAdded) { const d = String(e.firstAdded).slice(0, 10); counts[d] = (counts[d] || 0) + 1; }
  }
  return new Set(Object.keys(counts).filter((d) => counts[d] > BULK_DAY_THRESHOLD));
}

const midOf = (r) => (Array.isArray(r) && r.length >= 2 ? (r.length === 3 ? r[1] : (r[0] + r[1]) / 2) : null);

function snapshotOf(commercial) {
  const out = {};
  for (const [slug, e] of Object.entries(commercial)) {
    if (!e) continue;
    out[slug] = {
      pct: midOf(e.modelRecoupmentPct),
      cap: Number.isFinite(e.capitalization) ? e.capitalization : null,
      capUpTo: e.capitalizationBasis === 'maximum',
      nut: Number.isFinite(e.weeklyRunningCost) ? e.weeklyRunningCost : null,
      // BRO-9171: a private-source cost is stored only as public bounds; no figure to snapshot.
      nutRange: rangeOf(e),
      method: e.costMethodology || null,
      designation: e.designation || null,
    };
  }
  return out;
}

// Box office for the weeks that END inside the window (Broadway weeks end Sunday).
// Market totals, prior-year comparison, the month's top week, and the top grossers.
function boxOffice(weeks, w, titleOf) {
  if (!weeks) return null;
  const keys = Object.keys(weeks).sort();
  const inWindow = keys.filter((k) => k >= w.start && k <= w.end);
  const rows = inWindow.map((key) => {
    const total = weekTotal(weeks, key);
    // Tight match (4 days) so two weeks this year can never share one prior-year week.
    const priorKey = priorYearWeekKey(keys, key, { maxDays: 4 });
    const prior = priorKey ? weekTotal(weeks, priorKey) : null;
    return { key, total, prior, priorKey, shows: Object.keys(weeks[key] || {}).length };
  }).filter((r) => r.total);
  if (!rows.length) return null;
  const pct = (a, b) => (a != null && b ? Math.round(((a - b) / b) * 1000) / 10 : null);
  const total = rows.reduce((n, r) => n + r.total, 0);
  const distinctPrior = new Set(rows.map((r) => r.priorKey)).size === rows.length;
  const priorAll = distinctPrior && rows.every((r) => r.prior) ? rows.reduce((n, r) => n + r.prior, 0) : null;
  const top = rows.reduce((a, b) => (b.total > a.total ? b : a));
  // Record: beats every week within RECORD_WINDOW_DAYS of the same date in every earlier
  // year we hold (at least RECORD_MIN_YEARS of them). The window is wide so a holiday that
  // moves (Thanksgiving, Christmas on a weekday) is compared with its own week, not the
  // quieter week next to it. Nominal dollars, as the League reports records.
  let comparable = 0; let beatsAll = true;
  const [ty, tm, td] = top.key.split('-').map(Number);
  for (let back = 1; back <= 40; back++) {
    const target = Date.UTC(ty - back, tm - 1, td);
    let best = null;
    for (const k of keys) {
      if (Math.abs(Date.parse(`${k}T00:00:00Z`) - target) > RECORD_WINDOW_DAYS * 864e5) continue;
      const t = weekTotal(weeks, k);
      if (t && (best == null || t > best)) best = t;
    }
    if (best == null) continue;
    comparable++;
    if (best >= top.total) beatsAll = false;
  }
  // A month ending on a Sunday: that week's grosses publish the next day or two, so the
  // first-Monday draft can run before them. Say so instead of showing a short month.
  const endD = new Date(`${w.end}T00:00:00Z`);
  endD.setUTCDate(endD.getUTCDate() - endD.getUTCDay());
  const expectedLast = endD.toISOString().slice(0, 10);
  const pendingWeek = expectedLast >= w.start && expectedLast > rows[rows.length - 1].key ? expectedLast : null;
  const bySlug = {};
  for (const r of rows) {
    for (const [slug, v] of Object.entries(weeks[r.key])) {
      if (!titleOf(slug) || !v || typeof v.gross !== 'number') continue;
      bySlug[slug] = (bySlug[slug] || 0) + v.gross;
    }
  }
  const topGrossers = Object.entries(bySlug).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([slug, gross]) => ({ slug, title: titleOf(slug), gross, url: `${SITE}/show/${slug}` }));
  return {
    weeks: rows.length,
    firstWeek: rows[0].key,
    lastWeek: rows[rows.length - 1].key,
    total,
    yoyPct: pct(total, priorAll),
    topWeek: { key: top.key, total: top.total, shows: top.shows, yoyPct: pct(top.total, top.prior), record: beatsAll && comparable >= RECORD_MIN_YEARS, comparableYears: comparable },
    topGrossers,
    pendingWeek,
  };
}

// BRO-9171 (owner, Dec 14): the plain "Broadway grossed $X, down Y%" line is what everyone already
// has. This says WHY it moved, from the same matched weeks: tickets sold, average price paid, how
// many shows were playing, how full the houses were, and which shows made the difference (shows
// playing in only one of the two periods, and the biggest movers among shows in both).
function sumPeriod(weeks, keys) {
  // Price and fullness only from rows that report the numbers they divide, so a show with a gross but
  // no attendance (or no seats) never inflates the average ticket or pushes houses over 100% (review, Dec 14).
  const o = { gross: 0, pricedGross: 0, attendance: 0, fillAttendance: 0, seats: 0, perfs: 0, showWeeks: 0, bySlug: {}, weeksBySlug: {}, pricedBySlug: {}, attBySlug: {}, firstAttBySlug: {}, flatAttBySlug: {} };
  for (const k of keys) {
    for (const [slug, v] of Object.entries(weeks[k] || {})) {
      if (!v || typeof v.gross !== 'number') continue;
      o.gross += v.gross; o.showWeeks++;
      if (Number.isFinite(v.attendance) && v.attendance > 0) {
        o.pricedGross += v.gross; o.attendance += v.attendance;
        o.pricedBySlug[slug] = (o.pricedBySlug[slug] || 0) + v.gross; o.attBySlug[slug] = (o.attBySlug[slug] || 0) + v.attendance;
        // Dec 18 audit: Wicked's 2025-26 rows carry the same full-house attendance (15,408 = every seat) in all
        // 29 weeks, a filled-in figure. Attendance that never moves and always equals the seats is not reported.
        if (!(slug in o.firstAttBySlug)) { o.firstAttBySlug[slug] = v.attendance; o.flatAttBySlug[slug] = v.attendance === v.seatsOffered; }
        else if (v.attendance !== o.firstAttBySlug[slug] || v.attendance !== v.seatsOffered) o.flatAttBySlug[slug] = false;
        if (Number.isFinite(v.seatsOffered) && v.seatsOffered > 0) { o.fillAttendance += v.attendance; o.seats += v.seatsOffered; }
      }
      if (Number.isFinite(v.performances)) o.perfs += v.performances;
      o.bySlug[slug] = (o.bySlug[slug] || 0) + v.gross;
      o.weeksBySlug[slug] = (o.weeksBySlug[slug] || 0) + 1;
    }
  }
  return o;
}
// The same weeks and totals as boxOffice() (every show in the League week, zero weeks dropped), so the
// tiles, the lead and the subject line never disagree. showOf(slug) gives the show record or null.
function boxOfficeWhy(weeks, w, showOf) {
  if (!weeks) return null;
  const keys = Object.keys(weeks).sort();
  const cur = keys.filter((k) => k >= w.start && k <= w.end && weekTotal(weeks, k));
  const prior = cur.map((k) => priorYearWeekKey(keys, k, { maxDays: 4 }));
  if (!cur.length || prior.some((k) => !k) || new Set(prior).size !== prior.length) return null;
  const a = sumPeriod(weeks, cur); const b = sumPeriod(weeks, prior);
  if (!a.gross || !b.gross || !a.attendance || !b.attendance) return null;
  const pct = (x, y) => (y ? Math.round(((x - y) / y) * 1000) / 10 : null);
  const n = cur.length;
  const priorLast = prior[prior.length - 1];
  const titleOf = (slug) => { const s = showOf(slug); return s ? s.title : null; };
  // New: began after last year's period ended. Closed: has a closing date before this period. A show
  // missing from one period for any other reason (a break, a missing week) is neither, so it is
  // counted apart and never called an opening or a closing. A show in both periods but for a
  // different number of weeks is counted apart too, so a part run is never compared with a full one.
  const startOf = (s) => (s && (s.previewsStartDate || s.openingDate)) || null;
  const onlyNow = Object.keys(a.bySlug).filter((s) => !(s in b.bySlug));
  const onlyThen = Object.keys(b.bySlug).filter((s) => !(s in a.bySlug));
  const arrived = onlyNow.filter((slug) => { const st = startOf(showOf(slug)); return st && st > priorLast; });
  const departed = onlyThen.filter((slug) => { const s = showOf(slug); return s && s.closingDate && s.closingDate < cur[0]; });
  const both = Object.keys(a.bySlug).filter((s) => s in b.bySlug && a.weeksBySlug[s] === b.weeksBySlug[s]);
  const apart = onlyNow.length - arrived.length + onlyThen.length - departed.length + Object.keys(a.bySlug).filter((s) => s in b.bySlug && a.weeksBySlug[s] !== b.weeksBySlug[s]).length;
  const sum = (arr, o) => arr.reduce((t, s) => t + o.bySlug[s], 0);
  const named = (arr, o) => arr.filter((slug) => titleOf(slug)).sort((x, y) => o.bySlug[y] - o.bySlug[x]).slice(0, 3).map((slug) => ({ slug, title: titleOf(slug), gross: o.bySlug[slug], url: `${SITE}/show/${slug}` }));
  const movers = both.filter((slug) => titleOf(slug) && b.bySlug[slug] > 0).map((slug) => ({ slug, title: titleOf(slug), delta: a.bySlug[slug] - b.bySlug[slug], pct: pct(a.bySlug[slug], b.bySlug[slug]), url: `${SITE}/show/${slug}` }));
  const bothThen = sum(both, b);
  return {
    weeks: n,
    first: cur[0], last: cur[n - 1],
    priorFirst: prior[0], priorLast,
    gross: { now: a.gross, then: b.gross, pct: pct(a.gross, b.gross) },
    tickets: { now: a.attendance, then: b.attendance, pct: pct(a.attendance, b.attendance) },
    price: { now: a.pricedGross / a.attendance, then: b.pricedGross / b.attendance, pct: pct(a.pricedGross / a.attendance, b.pricedGross / b.attendance) },
    showsPerWeek: { now: Math.round(a.showWeeks / n), then: Math.round(b.showWeeks / n) },
    full: a.seats && b.seats ? { now: Math.round((100 * a.fillAttendance) / a.seats), then: Math.round((100 * b.fillAttendance) / b.seats) } : null,
    perfs: { now: a.perfs, then: b.perfs },
    arrivals: { count: arrived.length, gross: sum(arrived, a), top: named(arrived, a) },
    departures: { count: departed.length, gross: sum(departed, b), top: named(departed, b) },
    apart,
    groups: groupBreakdown(a, b, showOf, grossesSeasonStart(cur[n - 1]), cur[n - 1]),
    insights: grossInsights(weeks, keys, cur, a, b, showOf),
    stayed: { count: both.length, now: sum(both, a), then: bothThen, pct: bothThen ? pct(sum(both, a), bothThen) : null, up: movers.filter((m) => m.delta > 0).sort((x, y) => y.delta - x.delta).slice(0, 2), down: movers.filter((m) => m.delta < 0).sort((x, y) => x.delta - y.delta).slice(0, 2) },
  };
}

// Owner (Dec 17): "the shows that have been running for more than 2 years are grossing less this year
// by X% and X amount of dollars, and the limited runs from last year ... by Y% and Y dollars". So the
// change is split by kind of show, each group the same shows in both periods (a show is in one group
// only, so the groups add up to the total). Age is counted from the season the newer period sits in.
const LIMITED_RUN_DAYS = 200; // about six months, first preview to closing (planned or actual)
// The start of the season n seasons before the one starting at seasonStart (each season starts at its own Memorial Day).
const seasonBack = (seasonStart, n) => memorialDay(Number(seasonStart.slice(0, 4)) - n);
const seasonName = (start) => `${start.slice(0, 4)}-${String(Number(start.slice(0, 4)) + 1).slice(2)}`;
// A limited engagement: the show's own limitedRun flag when the record has one (set from what was announced);
// otherwise a run of about six months or less, for plays, specials and revivals only. An original musical
// that closes early is an open-ended show that closed, never a limited run (Galileo, owner Dec 17).
function isLimitedRun(show) {
  if (!show) return false;
  if (typeof show.limitedRun === 'boolean') return show.limitedRun;
  const first = show.previewsStartDate || show.openingDate;
  const days = first && show.closingDate ? (Date.parse(show.closingDate) - Date.parse(first)) / 864e5 : null;
  if (!Number.isFinite(days) || days < 0 || days > LIMITED_RUN_DAYS) return false;
  return show.type !== 'musical' || show.isRevival === true;
}
// Which season a show opened in, counted back from the season starting at seasonStart: 0 this season,
// 1 last season, 2 the season before, 3 anything older. null with no date.
function seasonsAgo(show, seasonStart, cap = 3) {
  const opened = show && (show.openingDate || show.previewsStartDate);
  if (!opened) return null;
  for (let n = 0; n < cap; n++) if (opened >= seasonBack(seasonStart, n)) return n;
  return cap;
}
// Round each value to the unit so the rounded values add up to total exactly (largest remainder).
function roundToTotal(values, total, unit) {
  if (!unit) return values.slice();
  const base = values.map((v) => Math.floor(v / unit));
  let diff = Math.round(total / unit) - base.reduce((t, v) => t + v, 0);
  const order = values.map((v, i) => [v / unit - base[i], i]).sort((x, y) => (diff > 0 ? y[0] - x[0] : x[0] - y[0])).map((x) => x[1]);
  for (let k = 0; diff !== 0 && order.length; k++) { const i = order[k % order.length]; base[i] += diff > 0 ? 1 : -1; diff += diff > 0 ? -1 : 1; }
  return base.map((v) => v * unit);
}
// Owner (Dec 17): long runners down X% and $X (the same shows), last season's hits a year on (the same
// shows), this season's new open-ended shows against last season's new ones at the same point, this
// season's new limited runs against last season's. Last season's openings that still play add their
// gross now (what they made last season is already in the new-show rows), so the rows add up to the change.
// Owner (Dec 17): "Why is there no comp for this?" Every row compares shows of the same age with the
// same age group last season: long runners (third season or later), second-season shows, and this
// season's new open-ended shows and new limited runs against last season's at the same point.
// Owner (Dec 17): "Should we split this group out further? If the really long runners are DOWN this
// year, but the newly added long runners are up a lot?": long runners split into the fourth season or
// later and the third season, each against the same age last season.
const GROUP_ORDER = ['older', 'third', 'second', 'newOpen', 'newLimited', 'other'];
function groupBreakdown(a, b, showOf, seasonStart, lastWeek) {
  const pct = (x, y) => (y ? Math.round(((x - y) / y) * 1000) / 10 : null);
  const slugs = [...new Set([...Object.keys(a.bySlug), ...Object.keys(b.bySlug)])];
  const ago = new Map(slugs.map((sl) => [sl, seasonsAgo(showOf(sl), seasonStart, 4)]));
  const lim = (sl) => isLimitedRun(showOf(sl));
  const pick = (f) => slugs.filter(f);
  const sets = {
    older: { now: pick((sl) => ago.get(sl) >= 3), then: pick((sl) => ago.get(sl) === 4) },
    third: { now: pick((sl) => ago.get(sl) === 2), then: pick((sl) => ago.get(sl) === 3) },
    second: { now: pick((sl) => ago.get(sl) === 1), then: pick((sl) => ago.get(sl) === 2) },
    newOpen: { now: pick((sl) => ago.get(sl) === 0 && !lim(sl)), then: pick((sl) => ago.get(sl) === 1 && !lim(sl)) },
    newLimited: { now: pick((sl) => ago.get(sl) === 0 && lim(sl)), then: pick((sl) => ago.get(sl) === 1 && lim(sl)) },
    // Also catches last season's grosses of a show dated this season (a bad date, a transfer), so every
    // dollar sits in exactly one row and the rows add up to the total.
    other: { now: pick((sl) => ago.get(sl) == null), then: pick((sl) => ago.get(sl) == null || ago.get(sl) === 0) },
  };
  const sum = (o, arr, f = 'bySlug') => arr.reduce((t, s) => t + ((o[f] || {})[s] || 0), 0);
  const item = (slug) => {
    const s = showOf(slug);
    const closed = s && s.closingDate && s.closingDate <= lastWeek ? s.closingDate : null;
    return { slug, title: s ? s.title : null, now: a.bySlug[slug] || 0, then: b.bySlug[slug] || 0, delta: (a.bySlug[slug] || 0) - (b.bySlug[slug] || 0), closed, url: `${SITE}/show/${slug}` };
  };
  const out = [];
  for (const key of GROUP_ORDER) {
    const inNow = sets[key].now.filter((sl) => a.bySlug[sl] > 0);
    const inThen = sets[key].then.filter((sl) => b.bySlug[sl] > 0);
    if (!inNow.length && !inThen.length) continue;
    const now = sum(a, inNow); const then = sum(b, inThen);
    const tixNow = sum(a, inNow, 'attBySlug'); const tixThen = sum(b, inThen, 'attBySlug');
    const pNow = tixNow ? sum(a, inNow, 'pricedBySlug') / tixNow : null; const pThen = tixThen ? sum(b, inThen, 'pricedBySlug') / tixThen : null;
    // Long runners: the shows in the group both seasons (the like-for-like change), and the ones that joined it.
    const sameSet = key === 'older' ? inThen : key === 'other' ? inNow.filter((sl) => inThen.includes(sl)) : [];
    const per = sameSet.map(item).filter((x) => x.title);
    const joined = key === 'older' ? inNow.filter((sl) => ago.get(sl) === 3) : [];
    const movers = per.filter((x) => x.then > 0 && Math.abs(x.delta) >= Math.min(5e6, 0.02 * then));
    const named = (arr, f) => arr.map(item).filter((x) => x.title && x[f] > 0).sort((x, y) => y[f] - x[f]);
    out.push({
      key, season: seasonName(seasonStart), lastSeason: seasonName(seasonBack(seasonStart, 1)), seasonBefore: seasonName(seasonBack(seasonStart, 2)), seasonEarlier: seasonName(seasonBack(seasonStart, 3)),
      showsNow: inNow.length, showsThen: inThen.length,
      now, then, delta: now - then, pct: then ? pct(now, then) : null,
      tickets: tixNow && tixThen ? pct(tixNow, tixThen) : null,
      price: pNow && pThen ? { now: pNow, then: pThen, pct: pct(pNow, pThen) } : null,
      closed: per.filter((x) => x.closed && x.then > 0).length,
      down: movers.filter((x) => x.delta < 0).sort((x, y) => x.delta - y.delta).slice(0, 2),
      up: movers.filter((x) => x.delta > 0).sort((x, y) => y.delta - x.delta).slice(0, 2),
      topNow: named(inNow, 'now').slice(0, 3),
      topThen: named(inThen, 'then').slice(0, 3),
      same: sameSet.length ? { shows: sameSet.filter((sl) => a.bySlug[sl] > 0).length, showsThen: sameSet.length, now: sum(a, sameSet), then: sum(b, sameSet), pct: pct(sum(a, sameSet), sum(b, sameSet)) } : null,
      joined: joined.length ? { shows: joined.length, gross: sum(a, joined), top: named(joined, 'now').slice(0, 3) } : null,
    });
  }
  const sumNow = out.reduce((t, g) => t + g.now, 0); const sumThen = out.reduce((t, g) => t + g.then, 0);
  if (Math.abs(sumNow - a.gross) > 1 || Math.abs(sumThen - b.gross) > 1) throw new Error(`groupBreakdown: rows hold ${sumNow}/${sumThen}, totals are ${a.gross}/${b.gross}`);
  return out;
}

// Owner (Dec 17): "You are a Broadway analyst ... lacking any new real insight". The facts behind the
// headline: where this stretch ranks against past seasons, crowds against prices, the premium-ticket
// shows (an average ticket of $200 or more), and the single show that moved gross most.
const PREMIUM_PRICE = 200;
function grossInsights(weeks, keys, cur, a, b, showOf) {
  const n = cur.length;
  const titleOf = (slug) => { const s = showOf(slug); return s ? s.title : null; };
  // The same stretch (week 1 of the season, n weeks) in every earlier season with all n weeks on file.
  const history = [];
  // The season's year comes from its Memorial Day, so a first week in January can never shift it.
  const y0 = cur[0] > memorialDay(Number(cur[0].slice(0, 4))) ? Number(cur[0].slice(0, 4)) : Number(cur[0].slice(0, 4)) - 1;
  const plusDays = (d, k) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + k); return x.toISOString().slice(0, 10); };
  for (let y = y0 - 1; y >= 2001; y--) {
    const md = memorialDay(y);
    // Exactly weeks 1..n: every week in the window must be on file, so a gap never pulls in a later week.
    const ks = keys.filter((k) => k > md && k <= plusDays(md, 7 * n)).filter((k) => weekTotal(weeks, k));
    if (ks.length !== n) continue;
    history.push({ season: `${y}-${String(y + 1).slice(2)}`, gross: sumPeriod(weeks, ks).gross });
  }
  // Last season is the same weeks the tiles compare with (the week a year back), so the finding and the
  // tile never show two different "last season" totals.
  const lastName = `${y0 - 1}-${String(y0).slice(2)}`;
  if (history[0] && history[0].season === lastName) history[0].gross = b.gross;
  else history.unshift({ season: lastName, gross: b.gross });
  const priceOf = (o, slug) => (o.attBySlug[slug] ? o.pricedBySlug[slug] / o.attBySlug[slug] : null);
  const premium = (o) => Object.keys(o.bySlug).filter((sl) => titleOf(sl) && o.bySlug[sl] >= 1e6 && priceOf(o, sl) >= PREMIUM_PRICE)
    .sort((x, y) => o.bySlug[y] - o.bySlug[x]).map((sl) => ({ slug: sl, title: titleOf(sl), gross: o.bySlug[sl], price: priceOf(o, sl), closed: (showOf(sl) || {}).status === 'closed', url: `${SITE}/show/${sl}` }));
  const pNow = premium(a); const pThen = premium(b);
  // Tickets only when every week on both sides reported attendance (Dec 18 review: a week with a gross
  // and no attendance would make a ticket change up out of nothing).
  const filled = (o, sl) => o.flatAttBySlug[sl] && (o.weeksBySlug[sl] || 0) >= 4;
  const ticketsOf = (x, y, sl) => (filled(x, sl) || filled(y, sl) ? { attendanceFilledIn: true }
    : x.pricedBySlug[sl] === x.bySlug[sl] && y.pricedBySlug[sl] === y.bySlug[sl] ? { ticketsNow: x.attBySlug[sl], ticketsThen: y.attBySlug[sl] } : {});
  // Among shows that played every week of both stretches, so a closing or an opening is never the swing.
  const swing = Object.keys(a.bySlug).filter((sl) => sl in b.bySlug && titleOf(sl) && a.weeksBySlug[sl] === n && b.weeksBySlug[sl] === n)
    .map((sl) => ({ slug: sl, title: titleOf(sl), now: a.bySlug[sl], then: b.bySlug[sl], delta: a.bySlug[sl] - b.bySlug[sl], priceNow: priceOf(a, sl), priceThen: priceOf(b, sl), ...ticketsOf(a, b, sl), url: `${SITE}/show/${sl}` }))
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta))[0] || null;
  // Musicals against plays (owner, Dec 17: an analyst's read of the season).
  const kinds = {};
  for (const [o, side] of [[a, 'now'], [b, 'then']]) {
    for (const sl of Object.keys(o.bySlug)) {
      const t = (showOf(sl) || {}).type;
      const k = t === 'musical' ? 'musicals' : t === 'play' ? 'plays' : null;
      if (!k) continue;
      const x = kinds[k] || (kinds[k] = { now: 0, then: 0, showsNow: 0, showsThen: 0, weeklyNow: 0, weeklyThen: 0 });
      x[side] += o.bySlug[sl]; x[side === 'now' ? 'showsNow' : 'showsThen']++;
      // Owner (Dec 17): "30 musicals are running right now?": the count a reader means is how many run in
      // a typical week, so keep the weekly average beside the count of every show that played.
      x[side === 'now' ? 'weeklyNow' : 'weeklyThen'] += (o.weeksBySlug[sl] || 0) / n;
    }
  }
  return {
    history,
    kinds,
    perShowWeek: { now: a.gross / a.showWeeks, then: b.gross / b.showWeeks },
    premium: { now: { count: pNow.length, gross: pNow.reduce((t, x) => t + x.gross, 0), shows: pNow }, then: { count: pThen.length, gross: pThen.reduce((t, x) => t + x.gross, 0), shows: pThen } },
    swing,
  };
}

// Owner (Dec 16): Broadway compares by season, and the Broadway League's season starts the week after
// Memorial Day (the last Monday in May). The first week ending after that Monday is week 1.
function memorialDay(year) {
  const d = new Date(Date.UTC(year, 4, 31));
  d.setUTCDate(31 - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}
function grossesSeasonStart(end) {
  const y = Number(end.slice(0, 4));
  const md = memorialDay(y);
  return end > md ? md : memorialDay(y - 1);
}
// Season to date: the same matched-weeks comparison as boxOfficeWhy, from week 1 of the season to the window end.
function seasonToDate(weeks, w, showOf) {
  const start = grossesSeasonStart(w.end);
  // Week keys are Sundays and Memorial Day is a Monday, so "on or after" is "after".
  const y = boxOfficeWhy(weeks, { start, end: w.end }, showOf);
  return y ? { ...y, seasonStart: start, label: `${start.slice(0, 4)}-${String(Number(start.slice(0, 4)) + 1).slice(2)}` } : null;
}

// Latest week inside the window for one show: { key, gross, capacity } or null.
function lastWeekInWindow(weeks, slug, w, notAfter) {
  if (!weeks) return null;
  const end = notAfter && notAfter < w.end ? notAfter : w.end;
  const keys = Object.keys(weeks).filter((k) => k >= w.start && k <= end && weeks[k][slug] && typeof weeks[k][slug].gross === 'number').sort();
  if (!keys.length) return null;
  const k = keys[keys.length - 1]; const v = weeks[k][slug];
  return { key: k, gross: v.gross, capacity: typeof v.capacity === 'number' ? v.capacity : null };
}

// BRO-9171: what investors got back, in cents per dollar invested, only when the model's data
// quality is medium or high (low-quality estimates are not shown). Never a negative number.
const CONFIDENT_QUALITY = new Set(['medium', 'high']);
function investorReturn(e) {
  if (!e || !CONFIDENT_QUALITY.has(e.modelDataQuality)) return null;
  const mid = midOf(e.modelInvestorMultiple);
  if (mid == null || !Number.isFinite(mid)) return null;
  return { cents: Math.max(0, Math.round(mid * 100)), quality: e.modelDataQuality };
}
// Had a recouped show recouped by `asOf` (YYYY-MM-DD)? recoupedDate may be a day, a month or a year.
// A month counts only once it is over (or nearly: asOf on the 28th or later), so the column never
// claims a recoupment before the day it names. With no date, a show that had closed by then had
// recouped by then; a running one is not counted.
function recoupedAsOf(date, asOf, closedBy) {
  const d = String(date || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d <= asOf;
  if (/^\d{4}-\d{2}$/.test(d)) return d < asOf.slice(0, 7) || (d === asOf.slice(0, 7) && Number(asOf.slice(8)) >= 28);
  if (/^\d{4}$/.test(d)) return d < asOf.slice(0, 4);
  return !!closedBy;
}
const { nextLivesOf } = require('../lib/next-lives');
// What a show closing soon is expected to end as (owner Dec 16: "add expected outcomes to the shows that are
// closing soon"). Read from the same figure the row shows, so the outcome never disagrees with it: a
// reported figure when the row shows one, else our model's middle (the "~5% our est." range), else the
// record's own estimate. Flop under 30% returned, Fizzle under 100%, Recouped at 100% or more.
const SOON_DAYS = 120;
function expectedOutcome(e, site = null) {
  if (!e || e.recouped === true || isFinalDesignation(e.designation)) return null;
  // A row that shows no figure ("No estimate yet", "Too early to estimate") gets no outcome either.
  if (!site || (!site.range && !site.reported)) return null;
  const shownPct = (v) => { const n = String(v || '').match(/\d+(?:\.\d+)?(?=\s*%|\s*[–-])/g); return n ? n.map(Number).reduce((a, b) => a + b, 0) / n.length : null; };
  const pct = site.reported ? (shownPct(site.reported.value) ?? ownReturnedEstimatePct(e)) : (modelMiddleReturnedPct(e) ?? ownReturnedEstimatePct(e));
  if (pct == null) return null;
  return pct >= 100 ? 'Recouped' : lossDesignationFor(pct);
}
const closesSoon = (closes, end) => !!closes && (Date.parse(closes) - Date.parse(end)) / 864e5 <= SOON_DAYS;
// The season containing `end` (week after Memorial Day to the Sunday after the next one).
function seasonOf(end) {
  // Owner (Dec 16): a season starts the week after Memorial Day, as the Broadway League counts it
  // (a show opening on Memorial Day itself is in the new season).
  const y = Number(end.slice(0, 4));
  const startY = end >= memorialDay(y) ? y : y - 1;
  return { start: memorialDay(startY), label: `${startY}-${String(startY + 1).slice(2)}` };
}

// BRO-9171: the email shows each show the way its page does. `profitOf(show)` returns the site's
// own profitability display (scripts/lib/mobile-show-commercial.ts buildMobileProfitability: the
// rounded "~0–30%" range, its bar width, and the Capitalization / Weekly Cost tiles), so the email
// never prints a sharper number than the site. Tests pass a stub; without it rows carry no range.
// A weekly cost quoted from the owner's private industry documents shows only as a ±5% range
// (owner, Dec 14), even when the record still holds the single figure (BRO-9171, Dec 18 audit:
// a show printed its exact private figure).
function privateCostRange(rec) {
  if (!rec) return null;
  const stored = rangeOf(rec);
  if (stored) return stored;
  return Number.isFinite(rec.weeklyRunningCost) && /\bindustry source\b/i.test(String(rec.weeklyRunningCostSource || '')) ? costRange(rec.weeklyRunningCost) : null;
}
function siteView(profitOf, show, rec = null) {
  const p = profitOf ? profitOf(show) : null;
  if (!p) return null;
  const priv = privateCostRange(rec);
  const tile = (label) => {
    if (label === 'Weekly Cost' && priv) return costRangeText(priv);
    const t = (p.st || []).find((x) => x.l === label); return t ? t.v : null;
  };
  const likely = (p.ln || []).map((x) => x.t).find((t) => /^Likely: /.test(t));
  return {
    range: p.eb && p.eb.v ? p.eb.v : null,
    bar: p.eb && Number.isFinite(p.eb.w) ? p.eb.w : null,
    cap: tile('Capitalization'),
    weekly: tile('Weekly Cost'),
    label: p.ds && p.ds.l ? p.ds.l : null,
    likely: likely ? likely.replace(/^Likely: /, '').replace(/ · .*$/, '') : null,
    // BRO-9399: a fresh trade-reported payback the page shows instead of our estimate.
    reported: p.rp ? { value: p.rp.v, cite: p.rp.c, running: !!p.rp.running } : null,
    // Why the page shows no estimate ("Too early to estimate"), when it says.
    hold: ((p.nt || []).find((t) => /^Recoupment estimate: /.test(t)) || '').replace(/^Recoupment estimate: /, '') || null,
  };
}
// What the shared email poster tile needs (email-components posterImg): the show's id, title and images.
function posterRef(show) {
  return show ? { id: show.id, slug: show.slug, title: show.title, images: show.images || {} } : null;
}

function thumbOf(show) {
  const t = show && show.images && show.images.thumbnail;
  if (!t) return null;
  if (/^https?:\/\//i.test(t)) return t; // some shows hold an absolute image URL
  return SITE + (t.startsWith('/') ? t : `/${t}`);
}

// BRO-9171 (owner, Dec 14): replaces the bare "89 of 323 recouped" line. Closed Broadway shows
// that opened in a named span and have a known outcome, split by musicals/plays and
// originals/revivals. Rows under TRACK_MIN_SHOWS shows are left out.
const TRACK_SINCE_YEAR = 2010;
const TRACK_MIN_SHOWS = 10;
function trackRecord(commercial, bySlug, sinceYear = TRACK_SINCE_YEAR) {
  const rows = { all: [0, 0], newMusical: [0, 0], musicalRevival: [0, 0], newPlay: [0, 0], playRevival: [0, 0] };
  let lastYear = 0;
  for (const [slug, e] of Object.entries(commercial)) {
    const show = bySlug.get(slug);
    if (!e || !show || show.status !== 'closed' || e.nonprofitOrg || show.type === 'tour') continue;
    if ((show.category || 'broadway') !== 'broadway' || !show.openingDate) continue;
    const y = Number(show.openingDate.slice(0, 4));
    if (!(y >= sinceYear)) continue;
    const won = isRecoupedDesignation(e.designation); const lost = isLossDesignation(e.designation);
    if (!won && !lost) continue;
    lastYear = Math.max(lastYear, y);
    const revival = !!show.isRevival || show.type === 'revival' || (Array.isArray(show.tags) && show.tags.includes('revival')); // same rule as src/lib/engine.ts
    const keys = ['all'];
    // Owner (Dec 15): new musicals vs musical revivals, new plays vs play revivals.
    if (show.type === 'musical') keys.push(revival ? 'musicalRevival' : 'newMusical');
    else if (show.type === 'play') keys.push(revival ? 'playRevival' : 'newPlay');
    for (const k of keys) { rows[k][1]++; if (won) rows[k][0]++; }
  }
  if (rows.all[1] < 20) return null;
  const LABELS = { newMusical: 'New musicals', musicalRevival: 'Musical revivals', newPlay: 'New plays', playRevival: 'Play revivals', all: 'All shows' };
  const out = ['newMusical', 'musicalRevival', 'newPlay', 'playRevival', 'all']
    .filter((k) => rows[k][1] >= TRACK_MIN_SHOWS)
    .map((k) => ({ key: k, label: LABELS[k], recouped: rows[k][0], total: rows[k][1], pct: Math.round((100 * rows[k][0]) / rows[k][1]) }));
  return { since: sinceYear, through: lastYear, rows: out };
}

// Owner (Dec 15): week-over-week and year-over-year for the newest week in the window. Market totals,
// tickets, average ticket and fullness, each against the week before and the same week a year earlier.
function weekStats(weeks, key) {
  if (!key || !weeks[key]) return null;
  const o = sumPeriod(weeks, [key]);
  if (!o.gross) return null;
  return { key, gross: o.gross, tickets: o.attendance || null, price: o.attendance ? o.pricedGross / o.attendance : null, full: o.seats ? Math.round((100 * o.fillAttendance) / o.seats) : null, shows: o.showWeeks };
}
function latestWeek(weeks, w) {
  if (!weeks) return null;
  const keys = Object.keys(weeks).sort();
  const inWin = keys.filter((k) => k >= w.start && k <= w.end && weekTotal(weeks, k));
  if (!inWin.length) return null;
  const key = inWin[inWin.length - 1];
  const idx = keys.indexOf(key);
  const prevKey = idx > 0 ? keys[idx - 1] : null;
  // The week before must be the calendar week before (7 days), not an older gap in the history.
  const weekBefore = prevKey && Date.parse(`${key}T00:00:00Z`) - Date.parse(`${prevKey}T00:00:00Z`) === 7 * 864e5 ? prevKey : null;
  const yearKey = priorYearWeekKey(keys, key, { maxDays: 4 });
  const now = weekStats(weeks, key);
  if (!now) return null;
  return { now, weekBefore: weekStats(weeks, weekBefore), yearBefore: weekStats(weeks, yearKey) };
}

// Late arrivals the projection allows for: none once a show announced now could no longer open
// before the season ends (spring openings are announced about three months ahead or more).
const lateArrivals = (asOf, seasonEnd) => { const days = (Date.parse(seasonEnd) - Date.parse(asOf)) / 864e5; return days > 150 ? 2 : days > 90 ? 1 : 0; };

function buildIssue({ commercial, shows, snapshot, window: w, grossesWeeks = null, profitOf = null, watch = null, announcedTours = [], capitalOf = null, squareOf = null, returnedAsOf = null }) {
  const bySlug = new Map(shows.filter((s) => s.market === 'broadway').map((s) => [s.slug, s]));
  const isBroadway = (show) => !!show && (show.category || 'broadway') === 'broadway' && show.type !== 'tour';
  const inWin = (d) => !!d && d >= w.start && d <= w.end;
  const bulk = bulkDays(commercial);
  const link = (slug) => `${SITE}/show/${slug}`;

  const recoupments = [];
  const closings = [];
  const costs = [];
  const capitalization = [];
  const unexplainedMoves = [];
  const undatedCapitalization = [];
  for (const [slug, e] of Object.entries(commercial)) {
    const show = bySlug.get(slug);
    // A tour stop or a nonprofit has no investors of its own to repay, so nothing here is news for it.
    if (!e || !show || hasNoInvestorsToRepay(e)) continue;
    // The bulk-backfill rule is about when a record was made, so it only guards the late-learned
    // (month before) path; a recoupment dated inside the window is news whenever its record was made.
    const recoupInWindow = /^\d{4}-\d{2}$/.test(e.recoupedDate || '') && e.recoupedDate >= w.start.slice(0, 7) && e.recoupedDate <= w.end.slice(0, 7);
    if (isRecoupmentNews(e, w) && (recoupInWindow || !bulk.has(String(e.firstAdded || '').slice(0, 10)))) {
      recoupments.push({ slug, title: show.title, date: e.recoupedDate, designation: e.designation, cap: capOf(e), opened: show.openingDate || null, source: /^https?:\/\//.test(e.recoupedSource || '') ? e.recoupedSource : null, sourceOutlet: outletOf(e.recoupedSource), site: siteView(profitOf, show, commercial[slug]), thumb: thumbOf(show), poster: posterRef(show), url: link(slug) });
    }
    // Closings: a final label, or (BRO-9015) a commercial run that ended with no recoupment
    // announced. A recouped:true run still labeled TBD is a data gap, not a loss story: skipped.
    const final = isFinalDesignation(e.designation);
    if (show.status === 'closed' && inWin(show.closingDate) && isBroadway(show) && !e.nonprofitOrg && (final || !e.recouped)) {
      closings.push({ slug, title: show.title, closed: show.closingDate, opened: show.openingDate || null, final, designation: final ? e.designation : null, cap: capOf(e), returned: investorReturn(e), site: siteView(profitOf, show, commercial[slug]), thumb: thumbOf(show), poster: posterRef(show), url: link(slug) });
    }
    // A newly reported weekly running cost (dated citation in the window).
    const costPub = REPORTED_COST_METHODS.has(e.costMethodology) ? capitalizationPublishedDate(e.weeklyRunningCostSource, w.end) : null;
    const range = privateCostRange(e);
    const costLive = !e.nonprofitOrg && (show.status !== 'closed' || inWin(show.closingDate));
    if (costPub && inWin(costPub) && range && costLive) {
      // BRO-9171: a private-source cost: its range only, no outlet, no "was".
      const prevRange = snapshot && snapshot[slug] ? snapshot[slug].nutRange : null;
      if (!prevRange || prevRange.low !== range.low || prevRange.high !== range.high) {
        costs.push({ slug, title: show.title, nut: null, range, was: null, outlet: null });
      }
    } else if (costPub && inWin(costPub) && Number.isFinite(e.weeklyRunningCost) && costLive) {
      const was = snapshot && snapshot[slug] && Number.isFinite(snapshot[slug].nut) ? snapshot[slug].nut : null;
      if (was == null || Math.abs(e.weeklyRunningCost - was) / was >= COST_MOVE_MIN_SHARE) {
        costs.push({ slug, title: show.title, nut: e.weeklyRunningCost, was, outlet: outletOf(e.weeklyRunningCostSource) });
      }
    }
    // BRO-6871: a capitalization figure is news only when its source was published inside the
    // window (Oct 2026 issue listed an Aug article and a Jan 2025 SEC filing as "new" because we
    // happened to add them in October). No parseable date = not provably new = skipped.
    const pub = capitalizationPublishedDate(e.capitalizationSource, w.end);
    const fa = e.firstAdded ? String(e.firstAdded).slice(0, 10) : null;
    const lateIngest = !w.catchup && !!pub && !!fa && pub < w.start && pub >= daysBefore(w.start, CAP_GRACE_DAYS) && fa >= w.start && fa <= w.end;
    const publishedInWindow = !!pub && ((pub >= w.start && pub <= w.end) || lateIngest);
    const prev = snapshot && snapshot[slug];
    const alreadyHad = !!prev && prev.cap != null; // on the scorecard at the last issue: not new, whatever the citation says
    // ...unless a source dated in the window revised it (Operation Mincemeat: "up to $14.5M" -> $12M actual, Nov 2026).
    const revised = alreadyHad && prev.cap > 0 && Number.isFinite(e.capitalization) && Math.abs(e.capitalization - prev.cap) / prev.cap >= CAP_REVISION_MIN_SHARE;
    const current = show.status !== 'closed' || (show.closingDate >= w.start && show.closingDate <= w.end); // an old closed show added late is backfill, not news
    if (publishedInWindow && (!alreadyHad || revised) && current && hasCitedCapitalization(e) && !e.nonprofitOrg) {
      capitalization.push({ slug, title: show.title, value: e.capitalization, upTo: e.capitalizationBasis === 'maximum', was: revised ? prev.cap : null, wasUpTo: revised ? !!prev.capUpTo : false, outlet: outletOf(e.capitalizationSource) });
    } else if (!pub && current && fa && fa >= w.start && fa <= w.end && hasCitedCapitalization(e)) {
      undatedCapitalization.push(slug); // added this window but citation has no date: cannot prove it is new
    }
  }
  const moves = [];
  if (snapshot) {
    for (const [slug, e] of Object.entries(commercial)) {
      const show = bySlug.get(slug); const prev = snapshot[slug];
      if (!e || !show || !prev || show.status !== 'open' || e.recouped) continue;
      const now = midOf(e.modelRecoupmentPct);
      if (now == null || prev.pct == null) continue;
      const delta = Math.round(now - prev.pct);
      if (Math.abs(delta) < ESTIMATE_MOVE_MIN_PTS) continue;
      // Why it moved. Same capitalization and running cost with a different cost label is a data
      // relabel, not news (The Great Gatsby, Nov 2026: $900K relabeled as a Reddit estimate moved the
      // estimate 56% -> 4% on steady grosses). Those are held back.
      const nowRange = rangeOf(e);
      const nutChanged = (Number.isFinite(e.weeklyRunningCost) && prev.nut != null && e.weeklyRunningCost !== prev.nut)
        || (nowRange != null && JSON.stringify(nowRange) !== JSON.stringify(prev.nutRange || null));
      const capChanged = Number.isFinite(e.capitalization) && prev.cap != null && e.capitalization !== prev.cap;
      const relabel = !nutChanged && !capChanged && (e.costMethodology || null) !== (prev.method || null);
      const move = { slug, title: show.title, from: Math.round(prev.pct), to: Math.round(now), delta, reason: capChanged ? 'capitalization' : nutChanged ? 'running cost' : 'box office', url: link(slug) };
      if (relabel) unexplainedMoves.push(slug); else moves.push(move);
    }
    // Many grosses-only moves at once means the model changed, not the shows: report none of them.
    const grossOnly = moves.filter((m) => m.reason === 'box office');
    if (grossOnly.length > MAX_UNEXPLAINED_MOVES) {
      for (const m of grossOnly) { unexplainedMoves.push(m.slug); moves.splice(moves.indexOf(m), 1); }
    }
    moves.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  }
  // One row per show for newly reported figures: capitalization, running cost, and the estimate move they caused.
  const figuresBySlug = new Map();
  const fig = (slug, title) => { if (!figuresBySlug.has(slug)) figuresBySlug.set(slug, { slug, title, cap: null, nut: null, move: null, outlets: [], site: siteView(profitOf, bySlug.get(slug), commercial[slug]), thumb: thumbOf(bySlug.get(slug)), poster: posterRef(bySlug.get(slug)), url: link(slug) }); return figuresBySlug.get(slug); };
  // Owner (Dec 15): only the figure we know now, never what it "was".
  for (const c of capitalization) { const f = fig(c.slug, c.title); f.cap = { value: c.value, upTo: c.upTo, revised: c.was != null }; if (c.outlet) f.outlets.push(c.outlet); }
  for (const c of costs) { const f = fig(c.slug, c.title); f.nut = { value: c.nut, was: c.was, range: c.range || null }; if (c.outlet && !f.outlets.includes(c.outlet)) f.outlets.push(c.outlet); }
  for (let i = moves.length - 1; i >= 0; i--) {
    const f = figuresBySlug.get(moves[i].slug);
    if (f) { f.move = moves[i]; moves.splice(i, 1); }
  }
  const figures = [...figuresBySlug.values()].sort((a, b) => ((b.cap && b.cap.value) || 0) - ((a.cap && a.cap.value) || 0) || ((b.nut && (b.nut.value || (b.nut.range && b.nut.range.low))) || 0) - ((a.nut && (a.nut.value || (a.nut.range && a.nut.range.low))) || 0));
  recoupments.sort((a, b) => a.title.localeCompare(b.title));
  closings.sort((a, b) => (b.final - a.final) || a.closed.localeCompare(b.closed));
  const box = boxOffice(grossesWeeks, w, (slug) => (isBroadway(bySlug.get(slug)) ? bySlug.get(slug).title : null));

  // Track record table (replaces the old one-line headline stat, BRO-9171).
  const track = trackRecord(commercial, bySlug);

  // Season payback scoreboard: Broadway shows that opened this season, by where they stand, beside
  // the season before (owner, Dec 15: "Could we also add the previous season too?").
  const season = seasonOf(w.end);
  const prevStartY = Number(season.start.slice(0, 4)) - 1;
  const dayBefore = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
  const prevSeason = { start: memorialDay(prevStartY), end: dayBefore(memorialDay(prevStartY + 1)), label: `${prevStartY}-${String(prevStartY + 1).slice(2)}` };
  // Owner (Dec 16): capital raised and paid back so far per season, with an estimate standing in for every
  // show that disclosed no capitalization, so a season with many undisclosed figures is not understated.
  // capitalOf(show, record) is the site's own per-show figure (season-profile.ts, passed in by generate.mjs).
  const newBoard = (label, full) => ({ season: label, full, recouped: [], lost: [], running: 0, runningClosing: 0, closedPending: 0, total: 0, capital: { raised: 0, estimated: 0, missing: 0, returned: 0, returnedShows: 0, returnedUnknown: 0 }, capCaps: [] });
  // withReturned: true uses today's share; a number is the share as of a past date (null: not known).
  const addCapital = (b, show, e, withReturned) => {
    if (!capitalOf) return;
    const c = capitalOf(show, e);
    if (!c) { b.capital.missing++; return; }
    if (c.excluded) return;
    b.capital.raised += c.cap;
    b.capCaps.push(c.cap);
    if (c.estimated) b.capital.estimated++;
    const share = withReturned === true ? (c.share ? c.share.mid : null) : withReturned === false ? null : withReturned;
    if (share != null) { b.capital.returned += c.cap * share; b.capital.returnedShows++; } else if (withReturned !== true && withReturned !== false) b.capital.returnedUnknown++;
  };
  const board = newBoard(season.label, false);
  const prevBoard = newBoard(prevSeason.label, true);
  // Owner (Dec 15): last season at this same point in the year too, so the partial count has a like-for-like
  // comparison. Shows that had opened by this date a year ago, placed where they stood on that date.
  // The same calendar day a year earlier; Feb 29 becomes Feb 28.
  const sameDay = `${Number(w.end.slice(0, 4)) - 1}${w.end.slice(4) === '-02-29' ? '-02-28' : w.end.slice(4)}`;
  const sameBoard = { ...newBoard(prevSeason.label, false), asOf: sameDay };
  // Owner (Dec 16): projected whole-season totals. Shows already scheduled to open before the season
  // ends (an opening date, or previews starting two weeks before the end), plus a few late arrivals.
  const seasonEnd = dayBefore(memorialDay(Number(season.start.slice(0, 4)) + 1));
  const sched = newBoard(season.label, false);
  const openedTitles = new Set();
  const schedCandidates = [];
  // One production listed twice (EVITA and Evita, Dec 2026) counts once.
  const titleOf = (show) => foldDiacritics(String(show.title || '').toLowerCase()).replace(/[^a-z0-9]+/g, ' ').trim();
  const previewCut = new Date(Date.parse(`${seasonEnd}T00:00:00Z`) - 14 * 864e5).toISOString().slice(0, 10);
  const running = [];
  for (const [slug, e] of Object.entries(commercial)) {
    const show = bySlug.get(slug);
    // A tour stop or a nonprofit has no investors of its own to repay: the site leaves it out of the
    // season counts and the % recouped column (isExcludedFromSeasonStats), so the email does too.
    if (!e || !show || !isBroadway(show) || e.nonprofitOrg || hasNoInvestorsToRepay(e)) continue;
    const b = show.openingDate && show.openingDate >= season.start && show.openingDate <= w.end ? board
      : show.openingDate && show.openingDate >= prevSeason.start && show.openingDate <= prevSeason.end ? prevBoard : null;
    if (b) {
      b.total++;
      // Dec 18 audit: a show whose own row says "Too early to estimate" or "No estimate yet" adds nothing to
      // "Paid back so far" while it runs (the total held ~$11M of model shares for four such shows).
      const sv = profitOf && (show.status === 'open' || show.status === 'previews') && e.recouped !== true && !isRecoupedDesignation(e.designation) ? siteView(profitOf, show, e) : null;
      addCapital(b, show, e, sv && !sv.range && !sv.reported ? 0 : true);
      const item = { title: show.title, thumb: thumbOf(show), poster: posterRef(show), url: link(slug) };
      if (isRecoupedDesignation(e.designation) || e.recouped === true) b.recouped.push(item);
      else if (isLossDesignation(e.designation)) b.lost.push(item);
      else if (show.status === 'open' || show.status === 'previews') { b.running++; if (show.closingDate) b.runningClosing++; }
      else if (show.status === 'closed') b.closedPending++;
    }
    // Previews with no opening date yet count as scheduled when previews start two weeks or more before
    // the season ends (including shows already in previews).
    const opensLater = show.status !== 'closed' && (show.openingDate ? show.openingDate > w.end && show.openingDate <= seasonEnd
      : !!show.previewsStartDate && show.previewsStartDate >= season.start && show.previewsStartDate <= previewCut);
    if (b === board) openedTitles.add(titleOf(show));
    if (opensLater) schedCandidates.push({ show, e });
    if (show.openingDate && show.openingDate >= prevSeason.start && show.openingDate <= sameDay) {
      sameBoard.total++;
      const item = { title: show.title, thumb: thumbOf(show), poster: posterRef(show), url: link(slug) };
      const closedBy = !!show.closingDate && show.closingDate <= sameDay;
      const recoupedBy = (isRecoupedDesignation(e.designation) || e.recouped === true) && recoupedAsOf(e.recoupedDate, sameDay, closedBy);
      // Owner (Dec 18): "Why no amount paid back so far for last season, when 1 show had recouped?!" Paid
      // back as of that date: all of it for a show recouped by then, else the model run on the grosses up to
      // that date (returnedAsOf, from generate.mjs). With no way to size a show, the column stays n/a.
      addCapital(sameBoard, show, e, recoupedBy ? 1 : returnedAsOf ? returnedAsOf(show, e, sameDay) : null);
      if (recoupedBy) sameBoard.recouped.push(item);
      else if (closedBy && isLossDesignation(e.designation)) sameBoard.lost.push(item);
      else if (closedBy) sameBoard.closedPending++;
      else {
        sameBoard.running++;
        // When a closing was announced is not stored. A limited run announces its end at the start; any other
        // show counts as having a closing date on that day only if it closed within eight weeks of it.
        const within8 = !!show.closingDate && Date.parse(show.closingDate) - Date.parse(sameDay) <= 56 * 864e5;
        if (isLimitedRun(show) || within8) sameBoard.runningClosing++;
      }
    }
    // Owner (Dec 15): every running commercial show, not a top five. Each reads the way its page does:
    // our range, a fresh reported figure, or the page's reason for showing no estimate.
    if ((show.status === 'open' || show.status === 'previews') && e.recouped !== true && !isFinalDesignation(e.designation)) {
      const site = siteView(profitOf, show, commercial[slug]);
      const pct = midOf(e.modelRecoupmentPct);
      running.push({ slug, title: show.title, closes: upcomingClose(show, w.end), pct: pct == null ? null : Math.round(pct), cap: capOf(e), site, previewsUntil: show.status === 'previews' ? (show.openingDate || 'TBA') : null, thumb: thumbOf(show), poster: posterRef(show), url: link(slug) });
    }
  }
  // A twin of a show already opened is skipped; of two scheduled twins, the one with a dated opening wins.
  const schedTitles = new Set(openedTitles);
  schedCandidates.sort((a, b) => (a.show.openingDate ? 0 : 1) - (b.show.openingDate ? 0 : 1));
  for (const { show, e } of schedCandidates) {
    const key = titleOf(show);
    if (schedTitles.has(key)) continue;
    schedTitles.add(key);
    sched.total++;
    // A show with previews but no opening date yet is sized from its previews date (the estimator reads the season from it).
    addCapital(sched, show.openingDate ? show : { ...show, openingDate: show.previewsStartDate }, e, false);
  }
  // Highest share paid back first (the site's bar), then reported figures, then shows with no estimate yet.
  const rank = (x) => (x.site && x.site.reported ? 1 : x.site && x.site.range ? 0 : 2);
  running.sort((a, b) => rank(a) - rank(b) || ((b.site && b.site.bar) || 0) - ((a.site && a.site.bar) || 0) || a.title.localeCompare(b.title));
  const estimates = running;
  const scoreboard = board.total >= 3 ? board : null;
  const prevScoreboard = scoreboard && prevBoard.total >= 3 ? prevBoard : null;
  const sameScoreboard = prevScoreboard && sameBoard.total >= 1 ? sameBoard : null;
  // Late arrivals: shows announced after mid-December that still opened that season. A Dec 16 search
  // of trade announcements found 2 of 13 such openings in 2025-26 and 1 of 16 in 2024-25, so the high
  // end allows up to two more (lateArrivals), each at this season's median capital so far.
  let projection = null;
  if (scoreboard && prevScoreboard && sched.capital.missing === 0 && board.capital.missing === 0 && board.capital.raised > 0) {
    const caps = board.capCaps.slice().sort((a, b) => a - b);
    const typical = caps.length ? caps[Math.floor(caps.length / 2)] : 0;
    const shows = board.total + sched.total;
    const capital = board.capital.raised + sched.capital.raised;
    const late = lateArrivals(w.end, seasonEnd);
    projection = { shows: [shows, shows + late], capital: [capital, capital + late * typical], scheduled: sched.total, estimatedScheduled: sched.capital.estimated };
  }
  // At Risk and Closing Watch, as /biz lists them (getShowsAtRisk / getClosingWatch, passed in by generate.mjs).
  const watchRow = (x) => { const show = bySlug.get(x.slug); return show ? { ...x, title: show.title, closes: upcomingClose(show, w.end), site: siteView(profitOf, show, commercial[x.slug]), thumb: thumbOf(show), poster: posterRef(show), url: link(x.slug) } : null; };
  const atRisk = watch && Array.isArray(watch.atRisk) ? watch.atRisk.map(watchRow).filter(Boolean) : [];
  // Dec 18 audit: "2 weeks under break-even so far" (the run of weeks in a row) hid that Maybe Happy
  // Ending was under in 7 of its last 8. Count the last 8 reported weeks instead.
  const recentUnder = (slug, be) => {
    if (!grossesWeeks || !Number.isFinite(be) || be <= 0) return null;
    const ks = Object.keys(grossesWeeks).filter((k) => k <= w.end && grossesWeeks[k] && grossesWeeks[k][slug] && Number.isFinite(grossesWeeks[k][slug].gross)).sort().slice(-8);
    return ks.length ? { under: ks.filter((k) => grossesWeeks[k][slug].gross < be).length, of: ks.length } : null;
  };
  const closingWatch = watch && Array.isArray(watch.closing) ? watch.closing.map(watchRow).filter(Boolean).map((x) => ({ ...x, recentUnder: recentUnder(x.slug, x.breakEven) })) : [];
  const closingUnrecouped = watch && Array.isArray(watch.closingUnrecouped) ? watch.closingUnrecouped.map(watchRow).filter(Boolean) : [];
  // A break-even worked from a private industry cost would let a reader back out that cost (Dec 18 review).
  for (const x of [...closingWatch, ...atRisk, ...closingUnrecouped]) if (privateCostRange(commercial[x.slug])) x.breakEven = null;
  const latest = latestWeek(grossesWeeks, w);
  const yoy = box && box.yoyPct != null ? { total: box.total, pct: box.yoyPct, weeks: box.weeks, firstWeek: box.firstWeek, lastWeek: box.lastWeek } : null;
  const showOfBw = (slug) => { const s = bySlug.get(slug); return isBroadway(s) ? s : null; };
  const why = yoy ? boxOfficeWhy(grossesWeeks, w, showOfBw) : null;
  const seasonBox = why ? seasonToDate(grossesWeeks, w, showOfBw) : null;

  // Owner rule no-repeats (BRO-9513): a show is carded once, so a watch list skips a show an earlier card holds.
  // render.js applies the same rule; doing it here keeps the counts in the meta file true.
  const closedOrRecouped = new Set([...recoupments, ...closings].map((x) => x.slug).filter(Boolean));
  for (let i = figures.length - 1; i >= 0; i--) if (figures[i].slug && closedOrRecouped.has(figures[i].slug)) figures.splice(i, 1);
  const carded = new Set([...recoupments, ...closings, ...figures].map((x) => x.slug).filter(Boolean));
  for (const list of [closingWatch, closingUnrecouped, atRisk]) { const keep = list.filter((x) => { if (x.slug && carded.has(x.slug)) return false; if (x.slug) carded.add(x.slug); return true; }); list.splice(0, list.length, ...keep); }
  const totals = { recoupments: recoupments.length, closings: closings.length, figures: figures.length, moves: moves.length, estimates: estimates.length };
  const sections = {
    recoupments,
    closings,
    estimates,
    figures,
    moves,
  };
  // Owner (Dec 15): every show row says what is next for it (a tour, a West End or Off-Broadway move).
  const rowsWithShows = [recoupments, closings, estimates, figures, atRisk, closingWatch, closingUnrecouped];
  for (const list of rowsWithShows) for (const row of list) if (row && row.slug) {
    row.next = nextLivesOf(bySlug.get(row.slug), shows, w.end, { announced: announcedTours });
    // Owner (Dec 15): every row of a show with an announced closing says so (recouped and new-figure rows too).
    if (row.closes === undefined) row.closes = upcomingClose(bySlug.get(row.slug), w.end);
    row.closesExtended = !!row.closes && extendedTwice(bySlug.get(row.slug));
    // Owner (Dec 16): a show with an announced closing that has not recouped gets the outcome we expect,
    // by the same rule the site uses for a closed show with no announcement (Flop, Fizzle or Recouped).
    if (!row.likely && closesSoon(row.closes, w.end)) row.likely = expectedOutcome(commercial[row.slug], row.site);
    row.square = squareOf ? squareOf(row.slug) : null;
  }
  const newsCount = (totals.recoupments + totals.closings + totals.figures) + (yoy ? 1 : 0)  // unattached moves have no section, so they are not news;
  return { window: w, sections, totals, boxOffice: box, yoy, why, seasonBox, latest, scoreboard, prevScoreboard, sameScoreboard, projection, atRisk, closingWatch, closingUnrecouped, track, newsCount, quiet: newsCount === 0, hasBaseline: !!snapshot, undatedCapitalization, unexplainedMoves };
}

// Subject: the two strongest items, ranked recoupment > closing > new reported figures. Plain box office is the fallback.
// Owner (Dec 18): "Profitability Scorecard, Nov–Dec: 3 new recoupments and 1 new closing". Short month
// names joined by an en dash, and counts of what is new (never a show's title).
const shortMonths = (label) => String(label).replace(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/g, (x) => x.slice(0, 3)).replace(/ and /, '\u2013');
function buildSubject(issue) {
  const m = shortMonths(issue.window.catchup ? issue.window.label.replace('since ', 'Since ') : issue.window.label);
  if (issue.quiet) return `Profitability Scorecard, ${m}: a quiet month, nothing new to report`;
  const t = issue.totals; const box = issue.boxOffice;
  const n = (k, one, many) => `${k} new ${k === 1 ? one : many}`;
  const bits = [];
  if (t.recoupments) bits.push(n(t.recoupments, 'recoupment', 'recoupments'));
  if (t.closings) bits.push(n(t.closings, 'closing', 'closings'));
  if (t.figures) bits.push(`new figures for ${t.figures} show${t.figures === 1 ? '' : 's'}`);
  if (!bits.length && box) bits.push(`${usd(box.total)} at the box office`);
  if (!bits.length) bits.push('new money data');
  const full = `Profitability Scorecard, ${m}: ${bits.slice(0, 2).join(' and ')}`;
  return full.length <= SUBJECT_MAX ? full : `Profitability Scorecard, ${m}`;
}
const SUBJECT_MAX = 90;

// Owner (Dec 15): a running show's announced closing date, when it is still ahead (YYYY-MM-DD), else null.
function upcomingClose(show, asOf) {
  // A closed show has run its last performance: its row says "Ran ... to", never "Closes" (ship-check).
  if (!show || show.status === 'closed') return null;
  const d = typeof show.closingDate === 'string' ? show.closingDate.slice(0, 10) : '';
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= asOf ? d : null;
}
// The site keeps a run extended twice or more in At Risk (src/lib/closing-watch.ts splitStruggling):
// its date is the latest extension, so the row says "Extended to", never "Closes".
function extendedTwice(show) {
  return !!show && Math.max(Array.isArray(show.closingExtensions) ? show.closingExtensions.length : 0, Number(show.closingExtensionCount) || 0) >= 2;
}

// The /biz sections, as the page lists them (src/app/biz/page.tsx): Closing Watch, Closing Before
// Recouping and At Risk come from one assignment (getHealthSectionLabels), so a struggling show that
// announced its closing is never listed At Risk (owner Dec 15: Stranger Things, Galileo).
function watchFromSections({ struggling, closingWatch, sectionOf }) {
  const pick = (label) => struggling.filter((s) => sectionOf.get(s.slug) === label);
  return { atRisk: pick('At Risk'), closingUnrecouped: pick('Closing Before Recouping'), closing: closingWatch.filter((s) => sectionOf.get(s.slug) === 'Closing Watch') };
}

// Season capital per show (owner Dec 16): a disclosed capitalization, else our own estimate, else
// the comparables estimate. A special (a limited holiday or magic run) counts only with a disclosed
// figure: the Dec 16 Gemini and GPT audits both judged a play-sized guess wrong for them.
function makeCapitalOf(sp, estimator) {
  return (show, c) => {
    const disclosed = sp.isOwnEstimate(c) ? null : c.capitalization;
    let cap = disclosed > 0 ? disclosed : c.capitalization > 0 ? c.capitalization : null;
    if (!cap && show.type === 'special') return { cap: 0, estimated: false, share: null, excluded: true };
    if (!cap && !c.nonprofitOrg) { const est = estimator(show, c) || (show.type !== 'musical' ? estimator({ ...show, type: 'play' }, c) : null); cap = est ? est.value : null; }
    if (!cap) return null;
    const share = c.recouped === true || ['closed', 'open', 'previews'].includes(show.status) ? sp.returnedCapitalShare(c, show.status) : null;
    return { cap, estimated: !(disclosed > 0), share };
  };
}

module.exports = { privateCostRange, seasonsAgo, isLimitedRun, roundToTotal, groupBreakdown, grossInsights, PREMIUM_PRICE, LIMITED_RUN_DAYS, makeCapitalOf, lateArrivals, expectedOutcome, closesSoon, seasonOf, memorialDay, grossesSeasonStart, seasonToDate, upcomingClose, extendedTwice, watchFromSections, nextLivesOf, recoupedAsOf, SUBJECT_MAX, boxOfficeWhy, latestWeek, thumbOf, trackRecord, siteView, capitalizationPublishedDate, resolveWindow, nyMidnightUtc, isRecoupmentNews, bulkDays, snapshotOf, buildIssue, buildSubject, boxOffice, hasCitedCapitalization, outletOf, usd, fmtDay, midOf, BULK_DAY_THRESHOLD, RECORD_MIN_YEARS, isFinalDesignation };
