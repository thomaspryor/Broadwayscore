'use strict';
// BRO-9568: the words and numbers of the money email's season sections, as plain data, so the email
// (render.js) and the /biz pages (src/components/biz/SeasonBoxOffice*.tsx) say exactly the same thing.
// No HTML here. Text that carries emphasis or links is a list of runs:
//   'plain text' | { b: 'bold text' } | { a: { title, url } }
// Minus signs are U+2212; the email writes them as &minus;.
// Every rule in this file is one of Tom's notes on the email (OWNER-RULES.md); the comments say which.
const L = require('./lib');
const { usd, fmtDay } = L;

const MINUS = '\u2212';
const MN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dayNoYear = (iso) => fmtDay(iso).replace(/, \d{4}$/, '');
const shortDay = (iso) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || ''); return m ? `${MN[Number(m[2]) - 1].slice(0, 3)} ${Number(m[3])}, ${m[1]}` : String(iso || ''); };
const pctTxt = (p) => (Number.isFinite(p) ? `${p > 0 ? '+' : p < 0 ? MINUS : ''}${Math.abs(p).toFixed(1)}%` : 'n/a');
const price = (n) => `$${Math.round(n)}`;
// Ticket counts: "302K" for a week, "1.79M" for a period.
const tix = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : `${Math.round(v / 1000)}K`);
// Whole millions from $10M up (owner, Dec 16: no needless decimals on big amounts).
const signedUsd = (n) => `${n >= 0 ? '+' : MINUS}${usd(Math.abs(n) >= 1e7 ? Math.round(Math.abs(n) / 1e6) * 1e6 : Math.abs(n))}`;
const wholePct = (p) => { const r = Math.round(p); return `${r > 0 ? '+' : r < 0 ? MINUS : ''}${Math.abs(r)}%`; };
const nShows = (k) => `${k} show${k === 1 ? '' : 's'}`;
// Runs joined with single spaces, empty pieces dropped.
const joinRuns = (pieces) => {
  const out = [];
  for (const p of pieces.filter((x) => x && (!Array.isArray(x) || x.length))) {
    if (out.length) out.push(' ');
    out.push(...(Array.isArray(p) ? p : [p]));
  }
  return out;
};

// Owner (Dec 15): this season so far beside the whole of last season, one row per outcome.
// Owner (Dec 18): "Is this table MECE?", "if 12 opened, and 0 are in the closed rows, how are only 10
// still running?", "Where does Closing without Recouping sit here?". Every show sits in exactly one row
// (a recouped show still running counts as recouped), running shows split by whether a closing date is
// set, and the outcome rows must add up to Opened.
/** $31M of $58M read "almost half" (BRO-10396's screen check): the word has to agree with the numbers beside it. */
const halfWords = share => (share > 0.52 ? 'more than half' : share >= 0.48 ? 'about half' : 'almost half');

function seasonTiles(b) {
  const closing = b.runningClosing || 0;
  const rows = [[b.recouped.length, 'Recouped'], [b.lost.length, 'Closed, not recouped'], [b.closedPending, 'Closed, result not in yet'],
    [closing, 'Running, closing date set'], [b.running - closing, 'Running, no closing date']];
  const sum = rows.reduce((t, [v]) => t + v, 0);
  if (sum !== b.total) throw new Error(`season table rows add to ${sum}, not the ${b.total} shows opened`);
  return [[b.total, 'Commercial shows opened'], ...rows];
}

// The season table: columns this season so far, last season by the same date, last season whole.
// Values are display strings; `na` marks a figure we cannot give. `muted` marks the whole-season column.
function scoreboardWords(b, prev, same, pr = null) {
  const a = seasonTiles(b); const p = prev ? seasonTiles(prev) : null; const q = same ? seasonTiles(same) : null;
  const columns = [{ key: 'now', lines: [b.season, 'so far'] }];
  if (q) columns.push({ key: 'same', lines: [same.season, `by ${shortDay(same.asOf).replace(/, \d{4}$/, '')}`] });
  if (p) columns.push({ key: 'prev', lines: [prev.season, 'whole season'], muted: true });
  const rows = a.map(([v, l], i) => ({ label: l, values: [String(v), ...(q ? [String(q[i][0])] : []), ...(p ? [String(p[i][0])] : [])] }));
  // Owner (Dec 16): money in and money back per season. Shown only when every column has a figure for
  // every show (an estimate fills a missing one); a show nothing can estimate would understate a season.
  const capital = [];
  const cols = [b, same, prev].filter(Boolean);
  if (cols.every((x) => x.capital && x.capital.raised > 0 && x.capital.missing === 0)) {
    const m = (n) => `~${usd(Math.round(n / 1e6) * 1e6)}`; // estimates: whole millions
    const vals = (f) => [f(b, 'now'), ...(same ? [f(same, 'same')] : []), ...(prev ? [f(prev, 'prev')] : [])];
    capital.push({ label: 'Capital raised', values: vals((x) => m(x.capital.raised)) });
    capital.push({ label: 'Paid back so far', values: vals((x, k) => (k === 'same' && x.capital.returnedUnknown ? null : m(x.capital.returned))) });
  }
  // Owner (Dec 16): projected whole-season totals beside last season's final ones.
  let projection = null;
  if (pr && prev) {
    const m = (n) => `~${usd(Math.round(n / 1e6) * 1e6)}`;
    // A projection to the nearest $5M (a whole-million guess reads as more exact than it is).
    const m5 = ([lo, hi]) => { const x = Math.round(lo / 5e6) * 5; const y = Math.round(hi / 5e6) * 5; return x === y ? `~$${x}M` : `~$${x}–${y}M`; };
    const n = ([lo, hi]) => (lo === hi ? String(lo) : `${lo}–${hi}`);
    const prevCap = prev.capital && prev.capital.missing === 0 && prev.capital.raised > 0 ? m(prev.capital.raised) : null;
    projection = [
      { value: n(pr.shows), label: `Projected openings, ${b.season}`, sub: `${prev.season}: ${prev.total}` },
      { value: m5(pr.capital), label: `Projected capital raised, ${b.season}`, sub: prevCap ? `${prev.season}: ${prevCap}` : null },
    ];
  }
  return { season: b.season, columns, rows, capital, projection };
}

// BRO-9171 (owner, Dec 14): explain the move, not just the total. Gross = tickets x average price,
// then who was playing. `y` is lib.boxOfficeWhy() or lib.seasonToDate(); `w` the email's window.
function boxOfficeWords(y, w = null) {
  // Name the real weeks: the newest grosses week can trail the period end, so "November and December"
  // would claim weeks the data does not have yet.
  const span = y.first && y.last && y.weeks > 1 ? `weeks ending ${dayNoYear(y.first)} to ${dayNoYear(y.last)}` : (y.last ? `the week ending ${dayNoYear(y.last)}` : (w ? w.label : ''));
  // Owner (Dec 16): Broadway compares by season, so the second block is the season to date (week 1 is
  // the week after Memorial Day, as the Broadway League counts it) against the same weeks last season.
  const isSeason = !!y.seasonStart;
  const ago = isSeason ? 'last season' : 'a year ago';
  const lead = isSeason ? '' : `All shows combined, ${span}, against the same weeks a year earlier.`;
  const g = y.gross; const t = y.tickets; const pr = y.price;
  const heading = isSeason ? `This season so far (${y.label})` : y.weeks > 1 ? `The last ${y.weeks} weeks together` : 'That week';
  // Owner (Dec 16): season totals are whole numbers ($981M, 7,792,000), never "$980.6M" or "7.79M".
  const tTix = isSeason ? (v) => (Math.round(v / 1000) * 1000).toLocaleString('en-US') : tix;
  const tiles = [
    { value: usd(g.now), label: 'Total gross', sub: `${pctTxt(g.pct)} from ${usd(g.then)} ${ago}` },
    { value: tTix(t.now), label: 'Tickets sold', sub: `${pctTxt(t.pct)} from ${tTix(t.then)} ${ago}` },
    { value: price(pr.now), label: 'Average ticket price', sub: `${pctTxt(pr.pct)} from ${price(pr.then)} ${ago}` },
    // Owner (Dec 17, analyst's read): more shows splitting less money says more than the show count alone.
    y.insights && y.insights.perShowWeek && isSeason
      ? { value: `$${(y.insights.perShowWeek.now / 1e6).toFixed(2)}M`, label: 'Gross per show, per week', sub: `${pctTxt(Math.round((y.insights.perShowWeek.now / y.insights.perShowWeek.then - 1) * 1000) / 10)} from $${(y.insights.perShowWeek.then / 1e6).toFixed(2)}M. An average of ${y.showsPerWeek.now} shows ran each week, ${y.showsPerWeek.now > y.showsPerWeek.then ? 'up' : y.showsPerWeek.now < y.showsPerWeek.then ? 'down' : 'the same as'} ${y.showsPerWeek.now === y.showsPerWeek.then ? 'last season' : `from ${y.showsPerWeek.then}`}.` }
      : { value: String(y.showsPerWeek.now), label: 'Shows running, weekly average', sub: `against ${y.showsPerWeek.then} ${ago}` },
  ];
  // Season scale: whole millions (owner, Dec 16), rounded before the sum so the rows still add up.
  const rnd = (v) => (isSeason && Math.min(g.now, g.then) >= 1e8 ? Math.round(v / 1e6) * 1e6 : v);
  const total = rnd(g.now) - rnd(g.then);
  // Owner (Dec 17): "a more thoughtful comparison, like the shows that have been running for more than
  // 2 years are grossing less this year by X% and X amount of dollars, and the limited runs from last
  // year ...". One row per kind of show, each with its dollars and percent; the rows add up to the total.
  const groups = y.groups || [];
  // Each row's amount is its own rounded was-to-now, so "$559M -> $632M" always sits next to +$73M; only
  // when those do not add up to the total does largest-remainder rounding decide.
  const own = groups.map((x) => rnd(x.now) - rnd(x.then));
  const shares = own.reduce((s, v) => s + v, 0) === total ? own : L.roundToTotal(groups.map((x) => x.delta), total, rnd(1.5e6) !== 1.5e6 ? 1e6 : 0);
  // A subtitle in brackets is dropped in lists, so brackets never nest (fresh-eyes review, Dec 17).
  const link = (x) => ({ a: { title: String(x.title).replace(/\s*\([^)]*\)\s*$/, ''), url: x.url } });
  // Owner (Dec 17): "Why is there no comp for this?": every row is shows of one age against the same
  // age group last season, so each has its own comparison. Names only, one short line each.
  const LABEL = {
    older: 'Long runners (fourth season or later)',
    third: 'Shows in their third season',
    second: 'Shows in their second season',
    newOpen: 'New open-ended shows',
    newLimited: 'New limited runs',
    other: 'Other shows',
  };
  const lastP = isSeason ? 'last season' : 'a year ago';
  const LastP = isSeason ? 'Last season' : 'A year ago';
  // Owner (Dec 17): "were there really only two shows in the second season?": the count always comes
  // first, then the two biggest names, then how many more.
  // Owner (Dec 17): "Why say '+1 more' when could just say the 1 show?": with three shows or fewer, name
  // them all; "and N more" only when it saves two names or more.
  const names = (arr, count) => {
    const n = count || arr.length;
    const out = [];
    const list = n <= 3 && arr.length >= n ? arr.slice(0, n) : arr.slice(0, 2);
    list.forEach((x, i) => { if (i) out.push(', '); out.push(link(x)); });
    if (!(n <= 3 && arr.length >= n)) out.push(` and ${n - Math.min(2, arr.length)} more`);
    return out;
  };
  // Owner (Dec 17): "Jesus this is still so unclear in general". Every note is short sentences, one fact
  // each, in words a theatre fan reads once: "$X last season, $Y now", then who is in the group.
  const thisP = isSeason ? 'This season' : 'Now';
  const rows = groups.map((x, i) => {
    // When rounding had to move a row's amount, its "last season" figure moves with it, so the two
    // figures always match the amount beside them.
    const wasNow = { b: `${usd(rnd(x.now) - shares[i])} ${lastP}, ${usd(rnd(x.now))} now.` };
    let note;
    if (x.key === 'older') {
      note = joinRuns([wasNow,
        x.same ? [`The ${nShows(x.same.showsThen)} that ${x.same.showsThen === 1 ? 'was' : 'were'} in this group last season grossed `, { b: `${usd(Math.abs(rnd(x.same.now) - rnd(x.same.then)))} ${x.same.now < x.same.then ? 'less' : 'more'} (${wholePct(x.same.pct)})` }, '.'] : null,
        x.joined ? [`${x.joined.shows} show${x.joined.shows === 1 ? '' : 's'} that opened in ${x.seasonEarlier} moved up into this group (`, ...names(x.joined.top, x.joined.shows), `), grossing ${usd(rnd(x.joined.gross))}.`] : null]);
    } else if (x.key === 'other') {
      note = joinRuns([wasNow]);
    } else {
      const opened = (season) => ((x.key === 'second' || x.key === 'third') && season ? ` that opened in ${season}` : '');
      note = joinRuns([wasNow,
        x.topNow.length ? [`${thisP}: ${nShows(x.showsNow)}${opened(x.key === 'third' ? x.seasonBefore : x.lastSeason)} (`, ...names(x.topNow, x.showsNow), ').'] : null,
        x.topThen.length ? [`${LastP}: ${nShows(x.showsThen)}${opened(x.key === 'third' ? x.seasonEarlier : x.seasonBefore)} (`, ...names(x.topThen, x.showsThen), ').'] : null]);
    }
    const shownPct = rnd(x.now) - shares[i] ? (shares[i] / (rnd(x.now) - shares[i])) * 100 : null;
    return { key: x.key, label: LABEL[x.key], amount: signedUsd(shares[i]), delta: shares[i], pct: shownPct != null && Math.abs(shownPct) <= 100 ? wholePct(shownPct) : null, note };
  });
  // Owner (Dec 17): an analyst's read ("BE BETTER"), led by "2 shows over 200/ticket vs 7 is really the
  // lead insight", in plain sentences ("this is still so unclear"). Up to four findings, each a short
  // bold lead and two or three short sentences with their numbers.
  const ins = y.insights || {};
  const finds = [];
  const pctOf = (x, y0) => Math.round(((x - y0) / y0) * 100);
  const went = (from, to) => (Math.abs(to - from) / from < 0.015 ? `stayed about ${price(to)}` : `${to < from ? 'fell' : 'rose'} from ${price(from)} to ${price(to)}`);
  // BRO-9171 (Dec 18 audit): "so the change is price" was wrong for Wicked, which also sold 14% fewer
  // tickets. Say both what the average ticket did and what the number of tickets did.
  const swingWhy = (x) => {
    if (!x.priceThen || !x.priceNow || x.attendanceFilledIn) return '';
    if (!x.ticketsNow || !x.ticketsThen) return ` Its average ticket ${went(x.priceThen, x.priceNow)}.`;
    const tp = (x.ticketsNow / x.ticketsThen - 1) * 100;
    const tixTxt = Math.abs(tp) < 2 ? 'it sold about as many tickets' : `it sold ${Math.abs(Math.round(tp))}% ${tp < 0 ? 'fewer' : 'more'} tickets`;
    return ` Its average ticket ${went(x.priceThen, x.priceNow)}, and ${tixTxt}.`;
  };
  const pm = ins.premium;
  if (pm && pm.then.count !== pm.now.count) {
    const fewer = pm.now.count < pm.then.count;
    const big = fewer ? pm.then : pm.now; const small = fewer ? pm.now : pm.then;
    // Dec 18 audit: most of last season's $200+ shows were limited runs that closed; say so.
    const goneN = fewer ? big.shows.filter((x) => x.closed).length : 0;
    const smallNames = small.count && small.count <= 3 ? ` (${small.shows.map((x) => x.title).join(', ')})` : '';
    // The analyst's takeaway (owner, Dec 17: "MAKE THESE CLEAR AND INSIGHTFUL"): set the $200+ shows
    // aside and say what the rest of Broadway did.
    const rest = (rnd(g.now) - rnd(pm.now.gross)) - (rnd(g.then) - rnd(pm.then.gross));
    const restTxt = Math.sign(rest) !== Math.sign(total) && total ? ` The rest of Broadway is ${rest > 0 ? 'up' : 'down'} ${usd(Math.abs(rest))}.` : '';
    const bigWhen = fewer ? LastP : thisP; const smallWhen = fewer ? thisP.toLowerCase() : lastP;
    finds.push({ lead: fewer ? `Fewer shows charging ${price(L.PREMIUM_PRICE)}+.` : `More shows charging ${price(L.PREMIUM_PRICE)}+.`,
      body: `${bigWhen} ${nShows(big.count)} ${fewer ? 'averaged' : 'average'} ${price(L.PREMIUM_PRICE)}+ a ticket, grossing ${usd(rnd(big.gross))}${fewer && goneN ? `; ${goneN} ${goneN === 1 ? 'has' : 'have'} since closed` : ''}. ${smallWhen[0].toUpperCase()}${smallWhen.slice(1)} ${small.count ? `${small.count} ${fewer ? (small.count === 1 ? 'does' : 'do') : 'did'}${smallNames}, grossing ${usd(rnd(small.gross))}` : `none ${fewer ? 'do' : 'did'}`}.${restTxt}` });
  }
  if (t.pct != null && pr.pct != null) {
    const crowd = Math.abs(t.pct) < 2 ? 'Same crowds' : t.pct < 0 ? 'Smaller crowds' : 'Bigger crowds';
    const cost = Math.abs(pr.pct) < 1.5 ? 'same prices' : pr.pct < 0 ? 'cheaper tickets' : 'pricier tickets';
    const tixLine = Math.abs(t.pct) < 0.05 ? 'The same number of tickets sold.' : Math.abs(t.pct) < 2 ? `About as many tickets sold (${pctTxt(t.pct)}).` : `Tickets sold ${pctTxt(t.pct)}.`;
    finds.push({ lead: `${crowd}, ${cost}.`, body: `${tixLine} The average ticket ${went(pr.then, pr.now)}.` });
  }
  const k = ins.kinds || {};
  if (k.musicals && k.plays && k.musicals.then && k.plays.then && Math.sign(k.musicals.now - k.musicals.then) * Math.sign(k.plays.now - k.plays.then) === -1) {
    const one = (x, n) => { const d = rnd(x.now) - rnd(x.then); const wn = Math.round(x.weeklyNow); const wt = Math.round(x.weeklyThen); return `${n} grossed ${usd(Math.abs(d))} ${d < 0 ? 'less' : 'more'} (${wn} running${n === 'Musicals' ? ' in an average week' : ''}${wn === wt ? ', the same as last season' : `, ${wn < wt ? 'down' : 'up'} from ${wt}`}).`; };
    const musUp = k.musicals.now > k.musicals.then;
    const otherD = total - (rnd(k.musicals.now) - rnd(k.musicals.then)) - (rnd(k.plays.now) - rnd(k.plays.then));
    const otherTxt = Math.abs(otherD) >= rnd(1e6) && otherD ? ` Concerts and specials grossed ${usd(Math.abs(otherD))} ${otherD > 0 ? 'more' : 'less'}.` : '';
    finds.push({ lead: musUp ? 'More from musicals, less from plays.' : 'Less from musicals, more from plays.', body: `${one(k.musicals, 'Musicals')} ${one(k.plays, 'Plays')}${otherTxt}` });
  }
  const sw = ins.swing;
  if (sw && total && Math.abs(sw.delta) >= 0.2 * Math.abs(total)) {
    // Share of the unrounded change; more than the whole change means other shows offset it.
    const share = Math.abs(sw.delta) / Math.abs(g.now - g.then);
    const sameWay = Math.sign(sw.delta) === Math.sign(total);
    const dir = total < 0 ? 'drop' : 'rise';
    const part = !sameWay ? '' : share > 1 ? ` That is more than the whole ${dir}.` : share >= 0.6 ? ` That is most of the ${dir}.` : share >= 0.4 ? ` That is ${halfWords(share)} of Broadway's ${usd(Math.abs(total))} ${dir}.` : '';
    finds.push({ lead: `${sw.title} alone ${sw.delta < 0 ? 'fell' : 'rose'} ${usd(Math.abs(rnd(sw.delta)))}.`, body: `${part.trim()} It played every week of both seasons.${swingWhy(sw)}`.trim() });
  }
  const findings = finds.slice(0, 4);
  // Where this season stands against past seasons: one plain line under the heading, never a bullet.
  let context = '';
  if (isSeason && ins.history && ins.history.length >= 3) {
    const best = ins.history.reduce((m, h) => (h.gross > m.gross ? h : m));
    const prevH = ins.history[1];
    const all = [...ins.history.map((h) => h.gross), g.now];
    const top = all.filter((v) => v > g.now).length === 0 && !ins.history.some((h) => h.gross === g.now);
    const since = ins.history[ins.history.length - 1].season.slice(0, 4);
    // Owner (Dec 17): "By these weeks, do you mean?": name the stretch (week count, late May to the latest
    // week). No "Memorial Day": Tom cut that as caveat text on Dec 16.
    // Dec 18 audit: "to December 13, last season grossed" read as this year's date; say it is the
    // same weeks of each season.
    const part = (iso) => { const m = /^\d{4}-(\d{2})-(\d{2})/.exec(iso || ''); if (!m) return 'now'; const d = Number(m[2]); return `${d <= 10 ? 'early' : d <= 20 ? 'mid' : 'late'}-${MN[Number(m[1]) - 1]}`; };
    const stretch = y.weeks === 1 ? 'In the first week of each season' : `In the first ${y.weeks} weeks of each season (late May to ${part(y.last)})`;
    if (top) context = `${stretch}, this season grossed ${usd(rnd(g.now))}, more than any season since records began in ${since}.`;
    else if (best === ins.history[0] && prevH) context = `${stretch}, ${lastP} grossed ${usd(rnd(best.gross))}, more than any season since records began in ${since}. This season grossed ${usd(rnd(g.now))} over the same stretch: ${Math.abs(pctOf(g.now, best.gross))}% less, but ${Math.abs(pctOf(g.now, prevH.gross))}% ${g.now >= prevH.gross ? 'more' : 'less'} than ${prevH.season}.`;
    else context = `${stretch}, this season grossed ${usd(rnd(g.now))}. The most for that stretch since records began in ${since} was ${usd(rnd(best.gross))}, in ${best.season}.`;
  }
  const whyHead = total === 0 ? `Why gross is level with ${isSeason ? 'last season' : 'last year'}` : `Why gross is ${total < 0 ? 'down' : 'up'} ${usd(Math.abs(total))} ${isSeason ? 'from last season' : 'from last year'}`;
  return { isSeason, heading, lead, tiles, whyHead, context, findings, rowsHead: 'By how long shows have been running', rows, total: signedUsd(total), totalDelta: total, first: y.first, last: y.last, weeks: y.weeks };
}

module.exports = { MINUS, halfWords, seasonTiles, scoreboardWords, boxOfficeWords, dayNoYear, shortDay, pctTxt, price, tix, signedUsd };
