'use strict';
/**
 * The owner's weekly cost check and social report as dashboard cards (BRO-9749). The numbers come from
 * the same reports his Monday emails are drawn from (expense-report.js, social-channels-report.js), so
 * the page and the emails cannot disagree. The model functions return plain JSON that the page keeps.
 */
const { buildWeeklyCheck } = require('../expense-report');
const { n0, n1, usd, usd2, pc, times, pill } = require('./format');
const { day, dayLong, addDays } = require('./dates');

const table = (head, rows) => ({ type: 'table', head, rows });
const note = (text) => ({ type: 'note', text });
const chart = (kind, x, series, fmt, label) => ({ type: 'chart', kind, x, xn: 'Week of', fmt, label, series: series.map(([n, d, tone = 'c1']) => ({ n, d, tone })) });
const card = (id, title, sub, blocks) => ({ id, title, sub, blocks: blocks.filter(Boolean) });
const num = (v) => (Number.isFinite(v) ? v : null);

/** An expense-report judge() or social judgeWeek() verdict as a label. `bad`: higher is worse. */
function verdictPill(j, bad = false) {
  const v = j && j.verdict;
  if (v === 'up') return pill('▲ Above usual', bad ? 'bad' : 'good');
  if (v === 'down') return pill('▼ Below usual', bad ? 'good' : 'bad');
  if (v === 'no-data') return pill('Readings missing', 'warn');
  if (j && j.highSide) return pill('Higher than usual, in range');
  return pill(v === 'normal' ? 'Normal week' : 'Too new to judge');
}
const range = (j, f) => (j && Number.isFinite(j.low) && Number.isFinite(j.high) ? `${f(j.low)} to ${f(j.high)}` : undefined);

// ---- costs

const SCRAPING_FMT = { brightdata: 'usd', browserbase: 'usd', scoring: 'usd' };

/** The Monday cost check for the week ending `end`, kept to what the cards show. */
function costWeekModel({ expenses, providerDaily, reviewQueue, end, today = addDays(end, 1) }) {
  const r = buildWeeklyCheck({ expenses, providerDaily, reviewQueue, asOf: addDays(end, 1) });
  const { upcoming } = buildWeeklyCheck({ expenses, asOf: today }); // the page is rebuilt daily: due from today, not from Monday
  const j = (x) => ({ verdict: x.verdict, mean: num(x.mean), low: num(x.low), high: num(x.high), highSide: !!x.highSide });
  return {
    start: r.weekStart, end: r.weekEnd, total: r.weekTotal, judge: j(r.weekJudge), weeks: [...r.history].reverse().concat(r.weekTotal),
    month: r.month, monthDay: r.monthDay, mtd: r.mtd, avgMtd: r.avgMtd, overage: { week: r.overage.week, mtd: r.overage.mtd },
    flags: r.flags.map((f) => ({ vendor: f.vendor || (f.kind === 'reader' ? 'Receipts' : ''), text: f.text.replace(/ this week\b/g, ' last week'), good: !!f.good })),
    from: today, upcoming: upcoming.map((u) => ({ date: u.date, vendor: u.vendor, amount: u.amount })),
    charged: r.topVendors.slice(0, 8), newestReceipt: r.newestReceipt,
    scraping: {
      metrics: r.scraping.metrics.map((m) => ({ label: m.label, fmt: SCRAPING_FMT[m.key] || 'int', value: num(m.value), judge: j(m.judge) })),
      plans: r.scraping.plans.map((p) => ({ name: p.name, renews: p.renewalDate || null, usedPct: p.usedPct, projPct: num(p.projPct), cancelled: p.cancelled, week: p.weekCredits, leak: !!p.flag })),
      newestDay: r.scraping.newestDay,
    },
  };
}

function costCards(d) {
  const starts = d.weeks.map((_, i) => addDays(d.start, -7 * (d.weeks.length - 1 - i)));
  const monthName = new Date(`${d.month}-15T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  const f = (m, v) => (v == null ? '–' : m.fmt === 'usd' ? usd2(v) : n0(v));
  const s = d.scraping;
  return [
    card('cost-week', 'Costs last week', `Bills charged ${dayLong(d.start)} to ${dayLong(d.end)}, without Anthropic overage.`, [
      table(['', 'Amount', 'Usual'], [
        [{ v: 'Last week', p: verdictPill(d.judge, true) }, usd(d.total), d.judge.mean == null ? '–' : { v: usd(d.judge.mean), s: range(d.judge, usd) }],
        [`${monthName} 1 to ${d.monthDay}`, usd(d.mtd), d.avgMtd ? { v: usd(d.avgMtd), s: 'same days, last 3 months' } : '–'],
      ]),
      chart('bar', starts.map(day), [['Costs', d.weeks]], 'usd', 'Costs each week'),
      (d.overage.week > 0 || d.overage.mtd > 0) && note(`Anthropic overage, left out above: ${usd(d.overage.week)} last week, ${usd(d.overage.mtd)} in ${monthName} so far.`),
    ]),
    card('cost-flags', 'Costs worth a look', '', [d.flags.length
      ? { type: 'list', tone: 'gold', items: d.flags.map((x, i) => ({ id: `cost-flag-${i}`, title: x.vendor || 'Costs', text: x.text })) }
      : note('Nothing last week: no unusual charges, no new suppliers, no missed bills.')]),
    d.charged.length > 0 && card('cost-charged', 'Charged last week', '', [table(['Supplier', 'Charges', 'Amount'], d.charged.map((v) => [v.vendor, n0(v.count), usd2(v.amount)]))]),
    d.upcoming.length > 0 && card('cost-upcoming', 'Bills due in the next 7 days', `From ${dayLong(d.from)}, based on when each one usually arrives.`, [table(['Date', 'Supplier', 'Usual amount'], d.upcoming.map((u) => [day(u.date), u.vendor, usd2(u.amount)]))]),
    s.metrics.length > 0 && card('scraping-week', 'Scraping last week', `Usage as each service reports it, which can differ from its bills. Newest reading: ${s.newestDay ? dayLong(s.newestDay) : 'none'}.`, [
      table(['', 'Last week', 'Usual'], s.metrics.map((m) => [{ v: m.label, p: verdictPill(m.judge, true) }, f(m, m.value), m.judge.mean == null ? '–' : { v: f(m, m.judge.mean), s: range(m.judge, (v) => f(m, v)) }])),
      s.plans.length > 0 && table(['Plan allowance', 'Used so far', 'Expected by renewal'], s.plans.map((p) => [
        { v: p.name, s: p.renews ? `${p.cancelled ? 'Cancelled, ends' : 'Renews'} ${day(p.renews)}` : p.cancelled ? 'Cancelled' : undefined },
        p.cancelled ? '–' : `${p.usedPct}%`,
        p.cancelled ? (p.week ? { v: n0(p.week), s: 'credits last week', p: p.leak ? pill('Should be zero', 'bad') : undefined } : 'Not used')
          : { v: p.projPct == null ? '–' : `${p.projPct}%`, p: p.projPct > 100 ? pill('Would run out', 'bad') : undefined },
      ])),
    ]),
  ].filter(Boolean);
}

// ---- social

const SOURCES = { posts: 'Our posts', reddit: 'Your Reddit', search: 'Google' };
const mark = (t) => (t === 'up' ? pill('▲ Up', 'good') : t === 'down' ? pill('▼ Down', 'bad') : undefined);

/** The weekly social report kept to what the cards show. Post links are left out: their ids look like people's. */
function socialModel(r) {
  const j = (x) => (x ? { verdict: x.verdict, mean: num(x.mean), low: num(x.low), high: num(x.high) } : null);
  const t = r.tiles;
  return {
    week: r.week, verdict: r.verdict, silent: !!r.silent, posted: r.posted, postedNormal: num(r.postedNormal), failed: (r.failed || []).map((f) => f.name),
    tiles: Object.fromEntries(['reach', 'likes', 'people', 'reddit'].map((k) => [k, { value: t[k].value, judge: j(t[k]) }])),
    rate: { value: num(t.rate.value), usual: num(t.rate.usual), verdict: t.rate.verdict || null },
    followers: { total: r.followersTotal, change: num(r.followersChange), known: r.followersKnown, missing: r.followersMissing || [] },
    networks: r.networks.map((n) => ({ name: n.name, posts: n.posts, reach: num(n.reach), reachJudge: j(n.reachJudge), people: n.people, peopleJudge: j(n.peopleJudge), rate: num(n.likeRate), rateUsual: num(n.normal && n.normal.likeRate),
      followers: num(((r.audience || []).find((a) => a.network === n.network) || {}).followers) })),
    top: (r.topPosts || []).map((p) => ({ title: p.title, name: p.name, reach: p.reach, times: p.times, breakout: !!p.breakout })), pattern: r.standoutPattern || null,
    types: (r.types || []).map((x) => ({ name: x.name, posts: x.posts, index: num(x.index), rate: num(x.likeRate), trend: x.trend || null, strong: !!x.strong, weak: !!x.weak })),
    funnel: (r.funnel || []).map((x) => ({ group: x.group, week: x.week, eight: x.eight, weeks: x.weeks, usual: num(x.usual), judge: j(x.peopleJudge), trend: x.trend || {} })),
    next: r.nextSteps || [],
    series: { reach: totals(r.series.reach), people: totals(r.series.people) },
  };
}
const totals = (s) => (s || []).map((w) => ({ week: w.week, n: Object.values(w.byNetwork || {}).reduce((a, b) => a + (b || 0), 0) }));

/** The report is of the week ending `end`; an older one says so on every card. */
function socialSection(d, end) {
  const x1 = (v) => `${(Math.round(v * 10) / 10).toFixed(1)}x`; const rate = (v) => (v == null ? '–' : pc(v));
  const old = addDays(d.week, 6) < end ? `These numbers are for the week of ${dayLong(d.week)}. The newest week has not arrived yet.` : undefined;
  const T = d.tiles; const tile = (label, k) => [{ v: label, p: d.silent && (k === 'reach' || k === 'likes') ? pill('No posts', 'warn') : verdictPill(T[k].judge) }, n0(T[k].value), T[k].judge.mean == null ? '–' : n0(T[k].judge.mean)];
  const posts = d.funnel.find((f) => f.group === 'posts'); const first = Math.max(0, d.series.reach.findIndex((w) => w.n > 0)); const reach = d.series.reach.slice(first);
  const visits = d.series.people.slice(Math.max(0, d.series.people.findIndex((w) => w.n > 0)));
  const share = (f, k) => (f.eight.people < 20 ? 'Too few' : { v: pc(f.eight[k] / f.eight.people, 0), p: mark(f.trend[k]) });
  const fun = d.funnel.filter((f) => f.eight.people > 0);
  const cards = [
    card('social-week', 'Social last week', `${d.verdict}${d.silent ? '' : ` ${times(d.posted, 'automatic post')}${d.postedNormal == null ? '' : `, usual ${n0(d.postedNormal)}`}.`}${d.failed.length ? ` ${d.failed.length} failed to post (${[...new Set(d.failed)].join(', ')}).` : ''}`, [
      table(['', 'Last week', 'Usual'], [
        tile('Views', 'reach'), tile('Likes, comments and shares', 'likes'),
        [{ v: 'Engagement rate', p: d.rate.verdict ? verdictPill(d.rate) : undefined }, rate(d.rate.value), rate(d.rate.usual)],
        tile('Site visits from posts', 'people'), tile('Site visits from your Reddit posts', 'reddit'),
        ...(posts ? [['Tapped a ticket link, from posts', n0(posts.week.buyers), posts.weeks ? n1(posts.eight.buyers / posts.weeks) : '–']] : []),
      ]),
      note(d.followers.known ? `${n0(d.followers.total)} followers${d.followers.change == null ? '' : `, ${d.followers.change >= 0 ? 'up' : 'down'} ${n0(Math.abs(d.followers.change))} on the week before`}, on the networks that show a count.${d.followers.missing.length ? ` ${d.followers.missing.join(' and ')} followers could not be read.` : ''}` : 'Follower counts could not be read last week.'),
    ]),
    card('social-next', 'What to try next on social', '', [d.next.length ? { type: 'list', tone: 'blue', items: d.next.map((t, i) => { const at = t.indexOf('. ') + 1 || t.length; return { id: `social-next-${i}`, title: t.slice(0, at), text: t.slice(at).trim() }; }) } : note('Nothing cleared the bar for a change, so keep the current mix.')]),
    reach.length > 1 && card('social-views', 'Views each week', 'All networks except Bluesky, which shares no view counts.', [chart('bar', reach.map((w) => day(w.week)), [['Views', reach.map((w) => w.n)]], 'int', 'Social views each week')]),
    visits.length > 1 && card('social-visits', 'Site visits from automatic posts', '', [chart('bar', visits.map((w) => day(w.week)), [['Visits', visits.map((w) => w.n)]], 'int', 'Site visits from automatic posts each week')]),
    d.top.length > 0 && card('social-top', 'Best posts last week', 'Views, beside a typical post on the same network.', [table(['Post', 'Views', 'Against typical'], d.top.map((p) => [{ v: p.title, s: p.name }, n0(p.reach), { v: x1(p.times), p: p.breakout ? pill('Broke out', 'good') : undefined }])), d.pattern && note(d.pattern)]),
    card('social-networks', 'By network', 'Last week, with the usual week under it.', [table(['Network', 'Views', 'Engagement', 'Site visits'], d.networks.map((n) => [
      { v: n.name, s: `${times(n.posts, 'post')}${n.followers == null ? '' : `, ${times(n.followers, 'follower')}`}` },
      n.reach == null ? 'Not shared' : { v: n0(n.reach), s: n.reachJudge && n.reachJudge.mean != null ? `usual ${n0(n.reachJudge.mean)}` : undefined },
      { v: rate(n.rate), s: n.rateUsual == null ? undefined : `usual ${rate(n.rateUsual)}` },
      { v: n0(n.people), s: n.peopleJudge && n.peopleJudge.mean != null ? `usual ${n0(n.peopleJudge.mean)}` : undefined }]))]),
    d.types.length > 0 && card('social-types', 'What kind of post works', 'The 8 weeks before last week. “Reach” is views against other posts on the same network. A dash means there is nothing to compare with.', [table(['Type', 'Posts', 'Reach', 'Engagement'], d.types.map((t) => [t.name, n0(t.posts),
      t.index == null ? '–' : { v: x1(t.index), p: t.strong ? pill('Better', 'good') : t.weak ? pill('Worse', 'bad') : mark(t.trend) }, rate(t.rate)]))]),
    fun.length > 0 && card('social-actions', 'What visitors from social and Google did', 'People are last week’s. The percentages cover the 8 weeks before it, and Up or Down is a real change within those weeks.', [table(['', ...fun.map((f) => SOURCES[f.group] || f.group)], [
      ['People', ...fun.map((f) => ({ v: n0(f.week.people), s: f.usual == null ? undefined : `usual ${n0(f.usual)}`, p: f.judge && ['up', 'down'].includes(f.judge.verdict) ? verdictPill(f.judge) : undefined }))],
      ['Opened 2 or more pages', ...fun.map((f) => share(f, 'multi'))], ['Came back another day', ...fun.map((f) => share(f, 'back'))], ['Tapped a ticket link', ...fun.map((f) => share(f, 'buyers'))]])]),
    fun.length === 0 && card('social-actions', 'What visitors from social and Google did', '', [note('The website numbers for these visitors could not be read last week.')]),
  ].filter(Boolean);
  return { id: 'social', nav: 'Social', title: 'How social is doing', sub: 'Weeks run Monday to Sunday, UTC. A visit counts a person once a day.', cards: old ? cards.map((c) => ({ ...c, stale: old })) : cards };
}

module.exports = { costWeekModel, costCards, socialModel, socialSection, verdictPill };
