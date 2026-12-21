import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const L = require('../../scripts/money-monthly/lib.js');
const { renderHtml } = require('../../scripts/money-monthly/render.js');
const { planAudienceSync, readAllContactPages } = require('../../scripts/money-monthly/audience.js');

const show = (o) => ({ market: 'broadway', status: 'open', type: 'musical', ...o });
const W = { start: '2026-10-01', end: '2026-10-31', label: 'October', monthKey: '2026-10', catchup: false };
// Capitalization items now ride in the per-show "New figures" rows (BRO-9015).
const capSlugs = (issue) => issue.sections.figures.filter((f) => f.cap).map((f) => f.slug);

test('resolveWindow: previous calendar month, year rollover, since, bad input', () => {
  assert.deepEqual(L.resolveWindow({ today: '2026-11-02' }).start, '2026-10-01');
  assert.equal(L.resolveWindow({ today: '2026-11-02' }).end, '2026-10-31');
  assert.equal(L.resolveWindow({ today: '2027-01-04' }).monthKey, '2026-12');
  assert.equal(L.resolveWindow({ today: '2026-03-02' }).end, '2026-02-28');
  assert.equal(L.resolveWindow({ today: '2026-11-01', since: '2026-09-01' }).catchup, true);
  assert.throws(() => L.resolveWindow({ today: '2026-11-01', month: 'nope' }));
});

test('recoupments: dated in the window, or learned in it; bulk-backfill days only guard the late path', () => {
  const commercial = {
    fresh: { recouped: true, recoupedDate: '2026-10', firstAdded: '2026-10-15T00:00:00Z', designation: 'Trickle' },
    old: { recouped: true, recoupedDate: '2024-04', firstAdded: '2026-10-15T00:00:00Z' },
    // Buena Vista Social Club, Dec 2026: its record was made months before it recouped, on a backfill day.
    longKnown: { recouped: true, recoupedDate: '2026-10', firstAdded: '2026-03-02T00:00:00Z' },
    late: { recouped: true, recoupedDate: '2026-09', firstAdded: '2026-10-03T00:00:00Z' },
  };
  // 12 other entries stamped the same day make these days bulk days
  for (let i = 0; i < 12; i++) commercial[`bulk${i}`] = { recouped: true, recoupedDate: '2026-09', firstAdded: '2026-10-20T00:00:00Z' };
  for (let i = 0; i < 12; i++) commercial[`mar${i}`] = { firstAdded: '2026-03-02T00:00:00Z' };
  const slugs = Object.keys(commercial);
  const shows = slugs.map((slug) => show({ slug, title: slug }));
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: W });
  assert.deepEqual(issue.sections.recoupments.map((r) => r.slug).sort(), ['fresh', 'late', 'longKnown']);
});

test('closings: final label or TBD in window; nonprofit, off-window and non-Broadway skipped', () => {
  const commercial = {
    a: { designation: 'Flop', capitalization: 9e6 }, b: { designation: 'TBD' }, c: { designation: 'Flop', nonprofitOrg: 'X' },
    d: { designation: 'Flop' }, e: { designation: 'Fizzle' },
  };
  const shows = [
    show({ slug: 'a', title: 'A', status: 'closed', closingDate: '2026-10-12' }),
    show({ slug: 'b', title: 'B', status: 'closed', closingDate: '2026-10-12' }),
    show({ slug: 'c', title: 'C', status: 'closed', closingDate: '2026-10-12' }),
    show({ slug: 'd', title: 'D', status: 'closed', closingDate: '2026-09-12' }),
    show({ slug: 'e', title: 'E', status: 'closed', closingDate: '2026-10-12', market: 'west-end' }),
  ];
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: W });
  assert.deepEqual(issue.sections.closings.map((c) => [c.slug, c.final]), [['a', true], ['b', false]]);
});

test('estimate moves need a baseline and ignore small or recouped shows', () => {
  const commercial = { a: { modelRecoupmentPct: [10, 40, 70] }, b: { modelRecoupmentPct: [10, 45, 70] }, c: { modelRecoupmentPct: [0, 90, 100], recouped: true } };
  const shows = ['a', 'b', 'c'].map((s) => show({ slug: s, title: s }));
  assert.equal(L.buildIssue({ commercial, shows, snapshot: null, window: W }).sections.moves.length, 0);
  const snapshot = { a: { pct: 20, cap: null }, b: { pct: 42, cap: null }, c: { pct: 10, cap: null } };
  const moves = L.buildIssue({ commercial, shows, snapshot, window: W }).sections.moves;
  assert.deepEqual(moves.map((m) => [m.slug, m.delta]), [['a', 20]]);
});

test('capitalization: skips estimates, unsourced, "no verified source" and old closed shows', () => {
  const base = { firstAdded: '2026-10-05T00:00:00Z', capitalization: 5e6 };
  const commercial = {
    ok: { ...base, capitalizationSource: 'SEC Form D (filed Oct 3, 2026)' },
    nosrc: { ...base, capitalizationSource: 'No verified public source found' },
    est: { ...base, capitalizationSource: 'x', modelCapitalizationEstimate: 5e6 },
    oldclosed: { ...base, capitalizationSource: 'Playbill 2013' },
  };
  const shows = [show({ slug: 'ok', title: 'ok' }), show({ slug: 'nosrc', title: 'n' }), show({ slug: 'est', title: 'e' }), show({ slug: 'oldclosed', title: 'o', status: 'closed', closingDate: '2013-01-01' })];
  assert.deepEqual(capSlugs(L.buildIssue({ commercial, shows, snapshot: null, window: W })), ['ok']);
});

test('quiet month: subject says so and the email says nothing crossed the bar', () => {
  const issue = L.buildIssue({ commercial: {}, shows: [], snapshot: null, window: W });
  assert.equal(issue.quiet, true);
  assert.match(L.buildSubject(issue), /a quiet month/);
  assert.match(renderHtml(issue), /Nothing crossed our bar/);
});

test('email copy: no em dashes, first-party links carry UTMs and subscriber access, unsubscribe link stays clean', () => {
  const commercial = { a: { designation: 'Flop', capitalization: 9e6 } };
  const issue = L.buildIssue({ commercial, shows: [show({ slug: 'a', title: 'A', status: 'closed', closingDate: '2026-10-12' })], snapshot: null, window: W });
  const html = renderHtml(issue, { unsubscribeUrl: 'https://broadwayscorecard.com/unsubscribe?email=x%40y.com' });
  assert.ok(!html.includes('—') && !L.buildSubject(issue).includes('—'));
  assert.match(html, /show\/a\?utm_source=money-list/);
  for (const pathname of ['/show/a', '/biz']) {
    const href = [...html.matchAll(/href="([^"]+)"/g)]
      .map((m) => m[1].replaceAll('&amp;', '&'))
      .find((url) => new URL(url).pathname === pathname);
    assert.ok(href, `missing ${pathname} link`);
    assert.equal(new URL(href).searchParams.get('subscriber'), '1', `${pathname} must bypass the signup gate for existing subscribers`);
  }
  assert.match(html, /href="https:\/\/broadwayscorecard\.com\/unsubscribe\?email=x%40y\.com"/);
  assert.match(L.buildSubject(issue), /1 new closing/);
});

test('audience sync plan: General readers are added too (BRO-9171); dedupes existing, owner test, duplicates, global unsubscribes', () => {
  const plan = planAudienceSync({
    signups: [{ email: 'New@x.com' }, { email: 'new@x.com' }, { email: 'gen@x.com' }, { email: 'have@x.com' }, { email: 'bad' }, { email: '' }, { email: 'genoff@x.com' }],
    general: [{ email: 'GEN@x.com' }, { email: 'genoff@x.com', unsubscribed: true }], existing: [{ email: 'have@x.com' }],
  });
  assert.deepEqual(plan.toAdd, ['new@x.com', 'gen@x.com']);
  assert.deepEqual(plan.inGeneral, ['gen@x.com']);
  assert.deepEqual(plan.alreadyThere, ['have@x.com']);
  assert.equal(plan.skipped, 4);
});

test('catch-up window: a backfilled older recoupment does not ride in on firstAdded', () => {
  const w = L.resolveWindow({ today: '2026-10-31', since: '2026-06-01' });
  assert.equal(L.isRecoupmentNews({ recouped: true, recoupedDate: '2026-05', firstAdded: '2026-07-20' }, w), false);
  assert.equal(L.isRecoupmentNews({ recouped: true, recoupedDate: '2026-07', firstAdded: '2026-07-20' }, w), true);
  assert.equal(L.isRecoupmentNews({ recouped: true, recoupedDate: '2026-08', firstAdded: '2026-09-02' }, w), true); // middle month
});

test('owner Dec 15: recouped rows are compact (keep the RECOUPED tag; capitalization + weekly cost + source on one line)', () => {
  const commercial = { a: { recouped: true, recoupedDate: '2026-09', firstAdded: '2026-09-03', designation: 'Easy Winner', capitalization: 6.5e6, capitalizationSource: 'https://example.com/cap', recoupedSource: 'https://example.com/a' } };
  const shows = [{ slug: 'a', title: 'A Show', market: 'broadway', status: 'open', openingDate: '2026-07-01' }];
  const html = renderHtml(L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-10-02', month: '2026-09' }) }));
  // Owner (Dec 16): date and time to recoup sit under the pill; the details below use the full card width.
  assert.match(html, />Sep 2026<br>after 2 mos</);
  assert.match(html, /<td align="center" style="text-align:center">(?:(?!<\/td>)[\s\S])*?text-align:center">Sep 2026<br>after 2 mos</, "date is centered under the pill");
  assert.doesNotMatch(html, /months after opening/);
  assert.match(html, /<td colspan="3" valign="top"><div[^>]*>[\s\S]*?Capitalization/);
  assert.doesNotMatch(html, /rowspan=/, "details must span the full card, under the poster too");
  // Owner (Dec 15, later): keep the unmissable green RECOUPED tag on each recouped row.
  const recoupedPart = html.slice(html.indexOf('A Show'), html.indexOf('A Show') + 4000);
  assert.match(recoupedPart, />Recouped</);
  // One line; each item stays whole and the dot stays with it.
  assert.match(html, /<div><span style="white-space:nowrap">Capitalization <b[^>]*>\$6\.5M<\/b><\/span>&nbsp;· <span style="white-space:nowrap"><a [^>]*>Source<\/a><\/span><\/div>/);
  assert.doesNotMatch(html, /Broadway Scorecard · Profitability Scorecard/);
});

test('subject counts every item, and every one is listed (owner, Dec 15: all of them, no top five)', () => {
  const commercial = {}; const shows = [];
  for (let i = 0; i < 7; i++) {
    commercial[`s${i}`] = { recouped: true, recoupedDate: '2026-09', firstAdded: `2026-09-0${i + 1}`, designation: 'Easy Winner' };
    shows.push({ slug: `s${i}`, title: `Show ${i}`, market: 'broadway', status: 'open' });
  }
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-10-02', month: '2026-09' }) });
  assert.equal(issue.sections.recoupments.length, 7);
  assert.match(L.buildSubject(issue), /7 new recoupments/);
  const html = renderHtml(issue);
  for (let i = 0; i < 7; i += 1) assert.match(html, new RegExp(`>Show ${i}</a>`)); // every one listed, no top five
  assert.doesNotMatch(html, />7 shows</, 'no count note: no other heading has one');
});

test('with a baseline, a brand-new production whose source is dated in the window counts as new', () => {
  const commercial = { newshow: { capitalization: 12e6, capitalizationSource: 'SEC Form D, filed Sep 9, 2026', firstAdded: '2026-09-10' } };
  const shows = [{ slug: 'newshow', title: 'New Show', market: 'broadway', status: 'open' }];
  const issue = L.buildIssue({ commercial, shows, snapshot: {}, window: L.resolveWindow({ today: '2026-10-02', month: '2026-09' }) });
  assert.equal(capSlugs(issue).length, 1);
});

test('BRO-6309: unsubscribed sign-ups are never added and are flagged if already in the audience', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const { planAudienceSync } = req('../../scripts/money-monthly/audience.js');
  const plan = planAudienceSync({
    signups: [
      { email: 'gone@real.org', unsubscribed_at: '2026-11-02' },
      { email: 'gone2@real.org', unsubscribed_at: '2026-11-02' },
      { email: 'stay@real.org', unsubscribed_at: null },
    ],
    general: [],
    existing: [{ id: 'c1', email: 'gone@real.org', unsubscribed: false }],
  });
  assert.deepEqual(plan.toAdd, ['stay@real.org']);
  assert.deepEqual(plan.toUnsubscribe.map((c) => c.id), ['c1']);
});

test('readAllContactPages follows has_more so an unsubscribed contact on page 2 is never re-added', async () => {
  const pages = [
    { data: [{ id: 'a', email: 'x@e.com' }], has_more: true },
    { data: [{ id: 'b', email: 'gone@e.com', unsubscribed: true }], has_more: false },
  ];
  const seen = [];
  const all = await readAllContactPages(async (after) => { seen.push(after); return pages[seen.length - 1]; });
  assert.deepEqual(seen, [null, 'a']);
  assert.equal(all.length, 2);
  const plan = planAudienceSync({ signups: [{ email: 'gone@e.com' }], general: [], existing: all });
  assert.deepEqual(plan.toAdd, []);
  await assert.rejects(readAllContactPages(async () => ({ data: [], has_more: true })), /empty/);
});

test('sync-audience never posts unsubscribed:false', () => {
  const src = require('node:fs').readFileSync(new URL('../../scripts/money-monthly/sync-audience.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /unsubscribed:\s*false/);
});

test('capitalization: only figures published inside the window, whenever we added them (Oct 2026 issue)', () => {
  const add = { firstAdded: '2026-10-17T07:48:36Z', capitalization: 3e7 };
  const commercial = {
    aug: { ...add, capitalizationSource: 'Broadway Journal (Philip Boroff, Aug 12, 2026): "X ($30 million)"' },
    old: { ...add, capitalizationSource: 'SEC Form D/A (filed Jan 22, 2025): offering capitalized at $16,000,000' },
    undated: { ...add, capitalizationSource: 'Broadway News' },
    octLateAdd: { firstAdded: '2026-11-01T00:00:00Z', capitalization: 2e7, capitalizationSource: 'SEC Form D, filed 2026-10-20' },
    cites: { ...add, capitalizationSource: 'Deadline (October 9, 2026), citing a SEC filing dated Mar 1, 2025' },
  };
  const shows = Object.keys(commercial).map((slug) => show({ slug, title: slug }));
  const got = capSlugs(L.buildIssue({ commercial, shows, snapshot: {}, window: W })).sort();
  assert.deepEqual(got, ['cites', 'octLateAdd']);
  assert.equal(L.capitalizationPublishedDate('filed Jan 22, 2025 and Sept. 3, 2026'), '2025-01-22');
  assert.equal(L.capitalizationPublishedDate('no date here 2024'), null);
  assert.equal(L.capitalizationPublishedDate('Variety (Oct. 3rd, 2026), show opens April 18, 2027', '2026-10-31'), '2026-10-03');
  assert.deepEqual(L.buildIssue({ commercial, shows, snapshot: {}, window: W }).undatedCapitalization, ['undated']);
});

test('BRO-9171 track record: named span, musicals/plays and new/revival rows, small rows left out', () => {
  const commercial = {}; const shows = [];
  for (let i = 0; i < 30; i++) {
    const slug = 's' + i;
    commercial[slug] = { designation: i % 3 === 0 ? 'Recouped' : 'Flop' };
    shows.push(show({ slug, title: slug, status: 'closed', closingDate: '2020-01-01', openingDate: `${2012 + (i % 5)}-03-01`, type: i < 20 ? 'musical' : 'play', isRevival: i >= 25 }));
  }
  commercial.old = { designation: 'Recouped' }; shows.push(show({ slug: 'old', title: 'old', status: 'closed', closingDate: '2001-01-01', openingDate: '1999-01-01' }));
  commercial.np = { designation: 'Recouped', nonprofitOrg: 'MTC' }; shows.push(show({ slug: 'np', title: 'np', status: 'closed', closingDate: '2020-01-01', openingDate: '2015-01-01' }));
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: W });
  const rows = Object.fromEntries(issue.track.rows.map((r) => [r.key, [r.recouped, r.total, r.pct]]));
  assert.deepEqual(rows, { newMusical: [7, 20, 35], all: [10, 30, 33] }); // 5 new plays and 5 play revivals: under the floor
  assert.deepEqual([issue.track.since, issue.track.through], [2010, 2016]);
  const html = renderHtml(issue);
  assert.match(html, /opened between 2010 and 2016 and have since closed/);
  assert.match(html, /10 of 30/);
  assert.doesNotMatch(html, /final money label|One number/i);
});

test('capitalization date: primary (first) source wins, strict month names, real dates, more formats', () => {
  const p = L.capitalizationPublishedDate;
  assert.equal(p('The New York Times (Jun 8, 2026): $8M. The Hollywood Reporter (Aug 11, 2026) repeated it.'), '2026-06-08');
  assert.equal(p('opens April 18, 2027; Variety (Oct 2, 2026)', '2026-10-31'), '2026-10-02');
  assert.equal(p('Mayor 3, 2026; Marched 5, 2026; Octagon 4, 2026'), null);
  assert.equal(p('Sep 31, 2026'), null);
  assert.equal(p('Deadline Oct 3 2026'), '2026-10-03');
  assert.equal(p('The Stage, 3 October 2026'), '2026-10-03');
});

test('capitalization: snapshot guard, late-ingest grace, catch-up gets no grace', () => {
  const commercial = {
    had: { capitalization: 1e7, capitalizationSource: 'Variety (Oct 5, 2026)', firstAdded: '2026-09-01' },
    late: { capitalization: 1e7, capitalizationSource: 'Variety (Sep 28, 2026)', firstAdded: '2026-10-02' },
    early: { capitalization: 1e7, capitalizationSource: 'Variety (Sep 2, 2026)', firstAdded: '2026-10-02' },
  };
  const shows = Object.keys(commercial).map((slug) => show({ slug, title: slug }));
  const got = (snapshot, w) => capSlugs(L.buildIssue({ commercial, shows, snapshot, window: w })).sort();
  assert.deepEqual(got({ had: { cap: 1e7 } }, W), ['late']);
  assert.deepEqual(got(null, { ...W, catchup: true }), ['had']);
});

// ---- BRO-9015: sections that make the email worth sending ----
const NOV = L.resolveWindow({ today: '2026-12-07' });
const { weekTotal, priorYearWeekKey } = require('../../scripts/lib/grosses-aggregate.js');

// Weekly grosses fixture: Sunday keys, `years` prior years of the same week, then November 2026.
function grossesFixture({ years = 12, nov = 50e6, lastYear = 48e6 } = {}) {
  const weeks = {};
  for (let y = 2026 - years; y <= 2025; y++) {
    const d = new Date(Date.UTC(y, 10, 29)); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 3) % 7) + 3); // closest Sunday to Nov 29
    const key = d.toISOString().slice(0, 10);
    weeks[key] = { hamilton: { gross: y === 2025 ? lastYear : 30e6 + y } };
  }
  weeks['2026-11-22'] = { hamilton: { gross: 3e6 }, 'off-show': { gross: 9e6 }, newbie: { gross: 1e6, capacity: 88.4 } };
  weeks['2026-11-29'] = { hamilton: { gross: nov - 2e6 }, newbie: { gross: 2e6, capacity: 97.2 } };
  return weeks;
}

test('grosses-aggregate: weekTotal sums grosses; one-year lookback is the Sunday 52 weeks back', () => {
  const weeks = { '2025-11-30': { a: { gross: 2 }, b: { gross: 3 }, c: {} }, '2026-11-29': { a: { gross: 1 } } };
  assert.equal(weekTotal(weeks, '2025-11-30'), 5);
  assert.equal(weekTotal(weeks, '2026-11-08'), null);
  const keys = Object.keys(weeks).sort();
  assert.equal(priorYearWeekKey(keys, '2026-11-29'), '2025-11-30');
  assert.equal(priorYearWeekKey(['2025-10-05'], '2026-11-29'), null); // nothing within 10 days
  assert.equal(priorYearWeekKey(['2024-12-01', '2023-11-26'], '2026-11-29', { yearsBack: 2, maxDays: 4 }), '2024-12-01');
});

test('box office: weeks ending in the window, YoY, record only after enough comparable years, Broadway titles only', () => {
  const shows = [show({ slug: 'hamilton', title: 'Hamilton' }), show({ slug: 'newbie', title: 'Newbie', openingDate: '2026-11-20' }), show({ slug: 'off-show', title: 'Off', category: 'off-broadway' })];
  const gw = grossesFixture(); gw['2025-11-23'] = { hamilton: { gross: 10e6 } }; // second prior-year week so the monthly YoY exists
  const issue = L.buildIssue({ commercial: { newbie: { designation: 'TBD' } }, shows, snapshot: null, window: NOV, grossesWeeks: gw });
  const b = issue.boxOffice;
  assert.equal(b.weeks, 2);
  assert.equal(b.topWeek.key, '2026-11-29');
  assert.equal(b.topWeek.yoyPct, 4.2); // 50M vs 48M
  assert.equal(b.topWeek.record, true);
  assert.deepEqual(b.topGrossers.map((g) => g.slug), ['hamilton', 'newbie']); // off-Broadway row excluded
  assert.doesNotMatch(L.buildSubject(issue), /record box office/); // BRO-9171: box office is one YoY line now
  // Too few comparable years: no record claim. Beaten by an earlier year: no record claim.
  assert.equal(L.boxOffice(grossesFixture({ years: 5 }), NOV, () => 'x').topWeek.record, false);
  assert.equal(L.boxOffice(grossesFixture({ lastYear: 60e6 }), NOV, () => 'x').topWeek.record, false);
  assert.equal(L.boxOffice({}, NOV, () => 'x'), null);
  const html = renderHtml(issue);
  assert.match(html, /Broadway grossed \$[\d.]+M across the weeks ending November \d+ to November \d+, (up|down) \d+\.\d% on the same weeks last year\./);
  assert.doesNotMatch(html, /Top grossers|at 97% capacity|beats every week/); // no records, no per-show grosses
});

test('no openings section: opened shows are not listed (BRO-9171), cited-capitalization guard still holds', () => {
  const commercial = {
    sold: { capitalization: 8e6, capitalizationSource: 'SEC Form D (Oct 2, 2025)', capitalizationBasis: 'sold' },
    placeholder: { capitalization: 7e6, capitalizationSource: 'Not publicly disclosed in verified sources checked.' },
  };
  const shows = Object.keys(commercial).map((slug) => show({ slug, title: slug, openingDate: '2026-11-10' }));
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: NOV });
  assert.equal(issue.sections.openings, undefined);
  assert.equal(L.hasCitedCapitalization(commercial.placeholder), false);
  assert.equal(L.hasCitedCapitalization({ ...commercial.sold, capitalizationSource: 'No public capitalization disclosed' }), false);
  assert.doesNotMatch(renderHtml(issue), />Opened</);
});

test('TBD closing: listed as no recoupment announced; a recouped show still labeled TBD is skipped', () => {
  const commercial = { tbd: { designation: 'TBD', capitalization: 8e6, capitalizationSource: 'SEC Form D (Aug 20, 2025)', capitalizationBasis: 'maximum' }, paid: { designation: 'TBD', recouped: true } };
  const shows = [show({ slug: 'tbd', title: 'Two Strangers', status: 'closed', closingDate: '2026-11-29', openingDate: '2025-11-20' }), show({ slug: 'paid', title: 'Paid', status: 'closed', closingDate: '2026-11-15' })];
  const weeks = { '2026-11-29': { tbd: { gross: 767534 } } };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: NOV, grossesWeeks: weeks });
  assert.deepEqual(issue.sections.closings.map((c) => c.slug), ['tbd']);
  const subject = L.buildSubject(issue);
  assert.match(subject, /1 new closing/);
  assert.doesNotMatch(subject, /final label/);
  const html = renderHtml(issue);
  assert.match(html, /No recoupment announced/);
  assert.match(html, /Capitalization <b[^>]*>up to \$8M<\/b>/);
  assert.match(html, /Opened Nov 20, 2025, closed Nov 29, 2026/);
  assert.doesNotMatch(html, /Last week on file grossed/); // no final-week grosses
});

test('new figures: a revised capitalization and a reported running cost share one row with the estimate move they caused', () => {
  // Operation Mincemeat, Nov 2026: "up to $14.5M" became $12M actual; running cost $560K became $700K.
  const commercial = { mm: {
    capitalization: 12e6, capitalizationBasis: 'reported', capitalizationSource: 'Broadway Journal (Nov 23, 2026): $12 million capitalization.',
    weeklyRunningCost: 7e5, costMethodology: 'trade-reported', weeklyRunningCostSource: 'Broadway Journal (Nov 23, 2026): roughly $700,000 in weekly expenses.',
    modelRecoupmentPct: [-79, -3, 68], firstAdded: '2026-04-20',
  } };
  const snapshot = { mm: { pct: 26, cap: 14.5e6, capUpTo: true, nut: 5.6e5, method: 'trade-reported' } };
  const issue = L.buildIssue({ commercial, shows: [show({ slug: 'mm', title: 'Operation Mincemeat' })], snapshot, window: NOV });
  const [f] = issue.sections.figures;
  assert.deepEqual([f.cap.value, f.cap.revised, f.nut.value, f.move.to], [12e6, true, 7e5, -3]);
  assert.deepEqual(f.outlets, ['Broadway Journal']);
  assert.equal(issue.sections.moves.length, 0); // folded into the row, not listed twice
  const fhtml = renderHtml(issue);
  // Owner (Dec 15): only the figure we know now, never what it was.
  assert.match(fhtml, /Capitalization <b[^>]*>\$12M<\/b></);
  assert.match(fhtml, /Weekly cost about <b[^>]*>\$700K<\/b></);
  assert.doesNotMatch(fhtml, /\(was /);
  assert.match(fhtml, /Source: Broadway Journal/);
  assert.doesNotMatch(fhtml, /-3%|of capitalization/); // the model's point estimate is never printed
  // An unchanged figure is not news again, and a Reddit estimate is not a reported cost.
  const same = L.buildIssue({ commercial, shows: [show({ slug: 'mm', title: 'M' })], snapshot: { mm: { ...snapshot.mm, cap: 12e6, nut: 7e5 } }, window: NOV });
  assert.equal(same.sections.figures.length, 0);
  const reddit = { mm: { ...commercial.mm, costMethodology: 'reddit-standard', capitalizationSource: 'x (Jan 2, 2025)' } };
  assert.equal(L.buildIssue({ commercial: reddit, shows: [show({ slug: 'mm', title: 'M' })], snapshot: null, window: NOV }).sections.figures.length, 0);
});

test('estimate moves: a cost relabel with the same figures is held back; many grosses-only moves at once are a model change', () => {
  // The Great Gatsby, Nov 2026: $900K relabeled producer-confirmed -> reddit-standard moved 56% -> 4% on steady grosses.
  const gatsby = { capitalization: 25e6, weeklyRunningCost: 9e5, costMethodology: 'reddit-standard', modelRecoupmentPct: [-40, 4, 51] };
  const snap = { gatsby: { pct: 56, cap: 25e6, nut: 9e5, method: 'producer-confirmed' } };
  const one = L.buildIssue({ commercial: { gatsby }, shows: [show({ slug: 'gatsby', title: 'The Great Gatsby' })], snapshot: snap, window: NOV });
  assert.equal(one.sections.moves.length, 0);
  assert.deepEqual(one.unexplainedMoves, ['gatsby']);
  // Same label: a real box office move is reported, with its reason.
  const real = L.buildIssue({ commercial: { gatsby }, shows: [show({ slug: 'gatsby', title: 'G' })], snapshot: { gatsby: { ...snap.gatsby, method: 'reddit-standard' } }, window: NOV });
  assert.deepEqual(real.sections.moves.map((m) => [m.slug, m.reason]), [['gatsby', 'box office']]);
  const commercial = {}; const shows = []; const snapshot = {};
  for (let i = 0; i < 7; i++) { commercial[`s${i}`] = { modelRecoupmentPct: [0, 60, 90] }; snapshot[`s${i}`] = { pct: 20 }; shows.push(show({ slug: `s${i}`, title: `S${i}` })); }
  const many = L.buildIssue({ commercial, shows, snapshot, window: NOV });
  assert.equal(many.sections.moves.length, 0);
  assert.equal(many.unexplainedMoves.length, 7);
});

test('baseline as-of: New York midnight on the window start, right on both DST change days', () => {
  assert.equal(L.nyMidnightUtc('2026-11-01'), '2026-11-01T04:00:00Z'); // still EDT at midnight
  assert.equal(L.nyMidnightUtc('2026-12-01'), '2026-12-01T05:00:00Z');
  assert.equal(L.nyMidnightUtc('2026-03-08'), '2026-03-08T05:00:00Z'); // still EST at midnight
  assert.equal(L.nyMidnightUtc('2026-07-01'), '2026-07-01T04:00:00Z');
});

test('money-monthly workflow: baseline comes from data history, never the 7-day Actions cache (BRO-9015)', () => {
  const fs = require('node:fs');
  const wf = fs.readFileSync(new URL('../../.github/workflows/money-monthly-draft.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(wf, /actions\/cache/, 'an Actions-cache baseline is evicted after 7 idle days, so a monthly job never sees it');
  assert.match(wf, /steps\.baseline\.outputs\.args/);
  assert.match(wf, /nyMidnightUtc/);
  const gen = fs.readFileSync(new URL('../../scripts/money-monthly/generate.mjs', import.meta.url), 'utf8');
  assert.match(gen, /--baseline=FILE|arg\('baseline'\)/);
  assert.doesNotMatch(gen, /write-snapshot/);
});

test('quiet copy names every section the email can carry', () => {
  const html = renderHtml(L.buildIssue({ commercial: {}, shows: [], snapshot: null, window: NOV }));
  assert.match(html, /no new recoupments, closings, filings or reported costs/);
  assert.match(html, /no box office weeks on file/);
});

test('record: a prior year whose holiday week sits a week off the same date still counts (Thanksgiving moves)', () => {
  // 2018: the fixture's closest Sunday to Nov 29 is Dec 2; Thanksgiving week ended Nov 25 and was bigger than this year.
  const weeks = grossesFixture();
  weeks['2018-11-25'] = { hamilton: { gross: 60e6 } };
  assert.equal(L.boxOffice(weeks, NOV, () => 'x').topWeek.record, false);
  assert.equal(L.boxOffice(grossesFixture(), NOV, () => 'x').topWeek.record, true);
});

test('box office: a month ending on Sunday names the week not published yet; YoY never reuses one prior week', () => {
  const MAY = L.resolveWindow({ today: '2026-06-01' }); // May 31, 2026 is a Sunday
  const b = L.boxOffice({ '2026-05-24': { hamilton: { gross: 3e6 } } }, MAY, () => 'Hamilton');
  assert.equal(b.pendingWeek, '2026-05-31');
  assert.equal(L.boxOffice(grossesFixture(), NOV, () => 'x').pendingWeek, null); // Nov 29 is on file
  const issue = L.buildIssue({ commercial: {}, shows: [show({ slug: 'hamilton', title: 'Hamilton' })], snapshot: null, window: MAY, grossesWeeks: { '2026-05-24': { hamilton: { gross: 3e6 } } } });
  assert.equal(issue.boxOffice.pendingWeek, '2026-05-31');
  // One surviving prior-year week near two current weeks: no monthly YoY rather than a doubled denominator.
  const w2 = { '2025-11-26': { hamilton: { gross: 1e6 } }, '2026-11-22': { hamilton: { gross: 2e6 } }, '2026-11-29': { hamilton: { gross: 2e6 } } };
  assert.equal(L.boxOffice(w2, NOV, () => 'x').yoyPct, null);
});

test('flat year on year reads "level with", never "down 0.0%"', () => {
  const gw = grossesFixture(); gw['2025-11-23'] = { hamilton: { gross: 10e6 } };
  const issue = L.buildIssue({ commercial: {}, shows: [show({ slug: 'hamilton', title: 'Hamilton' })], snapshot: null, window: NOV, grossesWeeks: gw });
  issue.yoy.pct = 0;
  const html = renderHtml(issue);
  assert.match(html, /level with the same weeks last year/);
  assert.doesNotMatch(html, /down 0\.0%/);
});

test('capitalization date is never read out of a URL (CLAUDE.md rule 3)', () => {
  assert.equal(L.capitalizationPublishedDate('Broadway Journal: up to $9M. https://example.com/2026-11-15/story'), null);
  assert.equal(L.capitalizationPublishedDate('Broadway Journal (Nov 23, 2026): $12M. https://example.com/2025-01-02/x'), '2026-11-23');
});

test('BRO-9171: estimates print the site range or nothing, never the model point estimate', () => {
  const issue = L.buildIssue({ commercial: {}, shows: [], snapshot: null, window: W });
  issue.quiet = false;
  issue.sections.estimates = [
    { slug: 'z', title: 'Z', url: 'https://broadwayscorecard.com/show/z', pct: -3, quality: 'medium', cap: null },
    { slug: 'y', title: 'Y', url: 'https://broadwayscorecard.com/show/y', pct: 11, quality: 'medium', cap: null, site: { range: '~0–30%', bar: 15 } },
  ];
  issue.totals.estimates = 2;
  issue.sections.figures = [{ slug: 'x', title: 'X', url: 'https://broadwayscorecard.com/show/x', cap: null, nut: null, outlets: [], move: { from: 26, to: -3 } }];
  const html = renderHtml(issue);
  assert.match(html, />No estimate yet</);
  assert.match(html, /~0–30%/);
  assert.doesNotMatch(html, /-3%|11%|26%|of capitalization/);
});

test('BRO-9171 redesign: season scoreboard, investor return at medium/high only, running estimates at medium/high only', () => {
  const mk = (slug, o) => show({ slug, title: slug, openingDate: '2026-09-15', ...o });
  const commercial = {
    won: { designation: 'Recouped', recouped: true, capitalization: 9e6 },
    lost: { designation: 'Flop', capitalization: 8e6, modelDataQuality: 'high', modelInvestorMultiple: [0.1, 0.3, 0.5] },
    lostLow: { designation: 'Flop', capitalization: 8e6, modelDataQuality: 'low', modelInvestorMultiple: [0.1, 0.3, 0.5] },
    runHi: { designation: 'TBD', capitalization: 10e6, modelDataQuality: 'medium', modelRecoupmentPct: [20, 35, 50] },
    runLow: { designation: 'TBD', capitalization: 10e6, modelDataQuality: 'low', modelRecoupmentPct: [20, 70, 90] },
  };
  const shows = [mk('won'), mk('lost', { status: 'closed', closingDate: '2026-11-08' }), mk('lostLow', { status: 'closed', closingDate: '2026-11-09' }), mk('runHi'), mk('runLow')];
  const site = { won: null, lost: { eb: { v: '~20–40%', w: 30 }, st: [{ v: '$8.0M', l: 'Capitalization' }], ln: [{ t: 'Likely: Flop · from our model' }], ds: { l: 'Flop' } }, runHi: { eb: { v: '~30–50%', w: 40 }, st: [{ v: '$10.0M', l: 'Capitalization' }, { v: '~$600K', l: 'Weekly Cost' }] } };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: NOV, profitOf: (s) => site[s.slug] || null });
  assert.equal(issue.scoreboard.season, '2026-27');
  assert.equal(issue.scoreboard.recouped.length, 1);
  assert.equal(issue.scoreboard.lost.length, 2);
  assert.equal(issue.scoreboard.running, 2);
  // Owner (Dec 15): every running show is listed; one with no site range says so, never a model number.
  assert.deepEqual(issue.sections.estimates.map((e) => e.slug), ['runHi', 'runLow']);
  const html = renderHtml(issue);
  assert.match(html, /~30–50%/); // the site's range, not the model's 35%
  assert.match(html, /Weekly cost <b[^>]*>~\$600K<\/b>/);
  assert.doesNotMatch(html, /35%|cents on the dollar/);
  // Every show row uses the shared 2:3 poster tile (BRO-9344): an image with the title as alt, or the empty tile.
  const runRow = html.slice(html.indexOf('>runHi</a>') - 900, html.indexOf('>runHi</a>'));
  // Square tiles (owner Dec 16): the square thumbnail, or the square no-image box, both 56px.
  assert.match(runRow, /<img src="[^"]+" alt="runHi" width="56" height="56"|data-no-image="[^"]*"[^>]*width="56"/);
  assert.doesNotMatch(html, /object-fit/);
  assert.doesNotMatch(html, /—/);
});

test('owner Dec 15: last season at this point, tour stops left out, no-estimate shows on one line', () => {
  const W = { start: '2026-12-01', end: '2026-12-15', label: 'December', monthKey: '2026-12', catchup: false };
  const commercial = {
    nowRun: { designation: 'TBD', capitalization: 9e6 },
    nowTwo: { designation: 'TBD', capitalization: 4e6 },
    lastEarly: { designation: 'Recouped', recouped: true, recoupedDate: '2025-11', capitalization: 5e6 },
    lastLate: { designation: 'Recouped', recouped: true, recoupedDate: '2026-03', capitalization: 5e6 },
    lastAfter: { designation: 'Flop', capitalization: 5e6 },
    tour: { designation: 'Tour Stop' },
    blank: { designation: 'TBD' },
  };
  const shows = [
    show({ slug: 'nowRun', title: 'Now Run', openingDate: '2026-10-01' }),
    show({ slug: 'nowTwo', title: 'Now Two', openingDate: '2026-10-02' }),
    show({ slug: 'lastEarly', title: 'Last Early', openingDate: '2025-09-01', status: 'closed', closingDate: '2026-05-01' }),
    show({ slug: 'lastLate', title: 'Last Late', openingDate: '2025-10-01', status: 'closed', closingDate: '2026-05-01' }),
    show({ slug: 'lastAfter', title: 'Last After', openingDate: '2026-02-01', status: 'closed', closingDate: '2026-04-01' }),
    show({ slug: 'tour', title: 'Tour', openingDate: '2026-11-01' }),
    show({ slug: 'blank', title: 'Blank Show', openingDate: '2026-11-15' }),
  ];
  const site = { nowRun: { eb: { v: '~10–30%', w: 20 }, st: [{ v: '$9.0M', l: 'Capitalization' }] }, nowTwo: { eb: { v: '~0–20%', w: 10 } } };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: W, profitOf: (s) => site[s.slug] || null });
  assert.equal(issue.scoreboard.total, 3); // the tour stop is not counted
  assert.equal(issue.sameScoreboard.asOf, '2025-12-15');
  assert.equal(issue.sameScoreboard.total, 2); // lastAfter opened after Dec 15, 2025
  assert.equal(issue.sameScoreboard.recouped.length, 1); // lastLate recouped after that date
  assert.equal(issue.sameScoreboard.running, 1);
  assert.equal(issue.prevScoreboard.total, 3);
  assert.ok(!issue.sections.estimates.some((e) => e.slug === 'tour'));
  const tourClosed = L.buildIssue({ commercial: { tour: { designation: 'Tour Stop' } }, shows: [show({ slug: 'tour', title: 'Tour', openingDate: '2026-11-01', status: 'closed', closingDate: '2026-12-05' })], snapshot: null, window: W });
  assert.equal(tourClosed.sections.closings.length, 0); // a tour stop's closing is not investor news
  const html = renderHtml(issue);
  assert.match(html, /2025-26<br>by Dec 15/);
  assert.match(html, /No estimate yet for one more show: <a [^>]*>Blank Show<\/a>\./);
  assert.match(html, /Capitalization <b[^>]*>\$9M<\/b>/);
  assert.equal((html.match(/>Blank Show<\/a>/g) || []).length, 1); // only in the names line, no row of its own
});

test('recoupedAsOf: day, month, year and missing dates; Feb 29 window', () => {
  assert.equal(L.recoupedAsOf('2025-12-10', '2025-12-15'), true);
  assert.equal(L.recoupedAsOf('2025-12-20', '2025-12-15'), false);
  assert.equal(L.recoupedAsOf('2025-12', '2025-12-15'), false); // the month is not over
  assert.equal(L.recoupedAsOf('2025-12', '2025-12-31'), true);
  assert.equal(L.recoupedAsOf('2025-11', '2025-12-15'), true);
  assert.equal(L.recoupedAsOf('2026', '2025-12-15'), false);
  assert.equal(L.recoupedAsOf(undefined, '2025-12-15', true), true);
  assert.equal(L.recoupedAsOf(undefined, '2025-12-15', false), false);
  const W = { start: '2028-02-01', end: '2028-02-29', label: 'February', monthKey: '2028-02', catchup: false };
  const mk = (slug, openingDate) => show({ slug, title: slug, openingDate });
  const commercial = { a: { designation: 'TBD' }, b: { designation: 'TBD' }, c: { designation: 'TBD' }, d: { designation: 'TBD' }, e: { designation: 'TBD' }, f: { designation: 'TBD' } };
  const issue = L.buildIssue({ commercial, shows: [mk('a', '2027-07-01'), mk('b', '2027-08-01'), mk('c', '2027-09-01'), mk('d', '2026-07-01'), mk('e', '2026-08-01'), mk('f', '2026-09-01')], snapshot: null, window: W });
  assert.equal(issue.sameScoreboard.asOf, '2027-02-28');
});

test('owner Dec 15: each show row says what is next (tours, West End moves), closed ones left out', () => {
  const bway = show({ slug: 'big', id: 'big', title: 'Big' });
  const all = [bway,
    { slug: 'big-tour', market: 'tour', type: 'tour', tourOf: 'big', status: 'open', openingDate: '2026-09-12' },
    { slug: 'big-tour-2', market: 'tour', type: 'tour', tourOf: 'big', status: 'upcoming', previewsStartDate: '2027-06-01' },
    { slug: 'big-we', market: 'west-end', transferOf: 'big', status: 'closed', openingDate: '2025-01-01' },
    { slug: 'other-tour', market: 'tour', tourOf: 'other', status: 'open', openingDate: '2026-01-01' }];
  const n = L.nextLivesOf(bway, all, '2026-12-15');
  assert.deepEqual(n.map((x) => [x.where, x.started]), [['National tour', true], ['National tour', false]]);
  const html = renderHtml({ ...L.buildIssue({ commercial: { big: { designation: 'TBD', capitalization: 5e6 } }, shows: all, snapshot: null, window: { start: '2026-12-01', end: '2026-12-15', label: 'December', monthKey: '2026-12', catchup: false }, profitOf: () => ({ eb: { v: '~10–20%', w: 15 } }) }) });
  assert.match(html, /Also running: national tour since Sep 2026/);
  assert.match(html, /Next: national tour from Jun 2027/);
  assert.doesNotMatch(html, /West End/);
  const ann = renderHtml({ ...L.buildIssue({ commercial: { big: { designation: 'TBD', capitalization: 5e6 } }, shows: [bway], snapshot: null, window: { start: '2026-12-01', end: '2026-12-15', label: 'December', monthKey: '2026-12', catchup: false }, profitOf: () => ({ eb: { v: '~10–20%', w: 15 } }), announcedTours: [{ parentId: 'big', firstDate: null, tourYear: 2027 }] }) });
  assert.match(ann, /Next: national tour \(announced for 2027\)/);
});

test('BRO-9315: a money unsubscribe also reaches General readers (topic opt-out only)', async () => {
  const { planAudienceSync } = (await import('node:module')).createRequire(import.meta.url)('../../scripts/money-monthly/audience.js');
  const plan = planAudienceSync({
    signups: [{ email: 'gone@real.org', unsubscribed_at: '2026-12-01' }, { email: 'both@real.org', unsubscribed_at: '2026-12-01' }],
    general: [{ id: 'g1', email: 'both@real.org', unsubscribed: false }],
    existing: [{ id: 'c1', email: 'gone@real.org', unsubscribed: false }, { id: 'g1', email: 'both@real.org', unsubscribed: false }],
  });
  assert.deepEqual(plan.toUnsubscribe.map((c) => c.id).sort(), ['c1', 'g1']);
});

test('seasons ago and limited runs: the grouping behind why gross moved', () => {
  const ss = '2026-05-25';
  assert.equal(L.seasonsAgo(show({ openingDate: '2026-05-25' }), ss), 0, 'opening on the season start counts in that season');
  assert.equal(L.seasonsAgo(show({ openingDate: '2026-05-24' }), ss), 1);
  assert.equal(L.seasonsAgo(show({ openingDate: '2025-05-26' }), ss), 1);
  assert.equal(L.seasonsAgo(show({ openingDate: '2025-05-25' }), ss), 2);
  assert.equal(L.seasonsAgo(show({ openingDate: '2024-05-27' }), ss), 2);
  assert.equal(L.seasonsAgo(show({ openingDate: '2024-05-26' }), ss), 3);
  assert.equal(L.seasonsAgo(show({ openingDate: '2003-10-30' }), ss), 3);
  assert.equal(L.seasonsAgo(show({}), ss), null);
  // Owner (Dec 17): Galileo, an original musical closing early, is open-ended, never a limited run.
  assert.equal(L.isLimitedRun(show({ previewsStartDate: '2026-11-10', openingDate: '2026-12-06', closingDate: '2027-01-10' })), false);
  assert.equal(L.isLimitedRun(show({ type: 'play', previewsStartDate: '2026-09-29', closingDate: '2027-01-17' })), true);
  assert.equal(L.isLimitedRun(show({ type: 'play', limitedRun: false, previewsStartDate: '2026-09-29', closingDate: '2027-01-17' })), false, 'the record wins: an extended limited run');
  assert.equal(L.isLimitedRun(show({ limitedRun: true, previewsStartDate: '2025-09-26', closingDate: '2026-08-16' })), true);
});

test('long runners split: fourth season or later, and third season, each against the same age last season (owner, Dec 17)', () => {
  const wk = (gross) => ({ gross, attendance: 10, seatsOffered: 20, performances: 8 });
  const weeks = { '2025-10-05': { old: wk(100), c23: wk(50) }, '2026-10-04': { old: wk(90), c23: wk(60), c24: wk(70) } };
  const shows = [show({ slug: 'old', title: 'Old', openingDate: '2010-01-01' }), show({ slug: 'c23', title: 'C23', openingDate: '2023-09-01' }), show({ slug: 'c24', title: 'C24', openingDate: '2024-09-01' })];
  const y = L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }).why;
  assert.deepEqual(y.groups.map((g) => [g.key, g.then, g.now]), [['older', 100, 150], ['third', 50, 70]]);
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }));
  assert.match(html, />Shows in their third season<div[^>]*><b[^>]*>\S+ last season, \S+ now\.<\/b> This season: 1 show that opened in 2024-25 \(<a[^>]*>C24<\/a>\)\. Last season: 1 show that opened in 2023-24 \(<a[^>]*>C23<\/a>\)\./);
  assert.match(html, /The 1 show that was in this group last season grossed <b[^>]*>\S+ less \(&minus;10%\)<\/b>\. 1 show that opened in 2023-24 moved up into this group \(<a[^>]*>C23<\/a>\)/);
});

test('each row gives its show count and how many are not named (owner, Dec 17)', () => {
  const wk = (gross) => ({ gross, attendance: 10, seatsOffered: 20, performances: 8 });
  const weeks = { '2025-10-05': { a: wk(100) }, '2026-10-04': { a: wk(50), b: wk(400), c: wk(300), d: wk(200), e: wk(100) } };
  const shows = [show({ slug: 'a', title: 'A', openingDate: '2025-09-01' }), ...['b', 'c', 'd', 'e'].map((x) => show({ slug: x, title: x.toUpperCase(), openingDate: '2026-09-01' }))];
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }));
  assert.match(html, /This season: 4 shows \(<a[^>]*>B<\/a>, <a[^>]*>C<\/a> and 2 more\)\./);
  // Three or fewer: every name, never "and 1 more" (owner, Dec 17).
  const three = { ...weeks, '2026-10-04': { a: wk(50), b: wk(400), c: wk(300), d: wk(200) } };
  const h3 = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: three }));
  assert.match(h3, /This season: 3 shows \(<a[^>]*>B<\/a>, <a[^>]*>C<\/a>, <a[^>]*>D<\/a>\)\./);
  assert.doesNotMatch(h3, /and 1 more/);
  assert.match(html, /Last season: 1 show \(<a[^>]*>A<\/a>\)\./);
});

test('why gross moved: new shows against last season\'s new shows, open-ended and limited apart', () => {
  const wk = (gross) => ({ gross, attendance: 10, seatsOffered: 20, performances: 8 });
  const weeks = { '2025-10-05': { o1: wk(200), l1: wk(150) }, '2026-10-04': { o1: wk(90), o2: wk(300), l2: wk(100) } };
  const shows = [
    show({ slug: 'o1', title: 'O1', openingDate: '2025-09-01' }),
    show({ slug: 'l1', title: 'L1', type: 'play', limitedRun: true, status: 'closed', openingDate: '2025-09-20', closingDate: '2025-12-01' }),
    show({ slug: 'o2', title: 'O2', openingDate: '2026-09-01' }),
    show({ slug: 'l2', title: 'L2', type: 'play', limitedRun: true, openingDate: '2026-09-25', closingDate: '2027-01-10' }),
  ];
  const y = L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }).why;
  // Owner (Dec 17): "Why is there no comp for this?": o1 is a second-season show now (no 2024-25 show to
  // compare, so 0 then); this season's new shows against last season's new shows, open-ended and limited apart.
  assert.deepEqual(y.groups.map((g) => [g.key, g.then, g.now]), [['second', 0, 90], ['newOpen', 200, 300], ['newLimited', 150, 100]]);
  assert.equal(y.groups.reduce((t, g) => t + g.delta, 0), y.gross.now - y.gross.then);
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }));
  assert.doesNotMatch(html, /already running at this point/, 'no explainer text (owner, Dec 16 and 17)');
  // A show dated this season with grosses last season (a bad date, a transfer) lands in Other, never dropped.
  const odd = { ...weeks, '2025-10-05': { ...weeks['2025-10-05'], o2: wk(40) } };
  const z = L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: odd }).why;
  assert.deepEqual(z.groups.find((g) => g.key === 'other') && [z.groups.find((g) => g.key === 'other').then], [40]);
  assert.equal(z.groups.reduce((t, g) => t + g.delta, 0), z.gross.now - z.gross.then);
  assert.equal(L.isLimitedRun(show({ type: 'play', previewsStartDate: 'soon', closingDate: '2027-01-17' })), false, 'a bad date is never a limited run');
});

test('analyst findings: past seasons for the same weeks, musicals against plays, premium tickets, the biggest show', () => {
  const wk = (gross, attendance) => ({ gross, attendance, seatsOffered: attendance + 10, performances: 8 });
  const weeks = {
    '2024-06-02': { m: wk(700, 10) }, '2023-06-04': { m: wk(600, 10) }, '2022-06-05': { m: wk(500, 10) },
    '2025-06-01': { m: wk(1000, 5), p: wk(100, 10) }, '2026-05-31': { m: wk(800, 5), p: wk(250, 10) },
  };
  const shows = [show({ slug: 'm', title: 'M', openingDate: '2010-01-01' }), show({ slug: 'p', title: 'P', type: 'play', openingDate: '2010-01-01' })];
  const y = L.seasonToDate(weeks, { start: '2026-05-26', end: '2026-06-01' }, (sl) => shows.find((x) => x.slug === sl));
  const i = y.insights;
  assert.deepEqual(i.history.map((h) => [h.season, h.gross]), [['2025-26', 1100], ['2024-25', 700], ['2023-24', 600], ['2022-23', 500]]);
  assert.deepEqual([i.kinds.musicals.then, i.kinds.musicals.now, i.kinds.plays.then, i.kinds.plays.now], [1000, 800, 100, 250]);
  assert.deepEqual([i.premium.then.count, i.premium.now.count], [0, 0], 'premium needs $1M or more');
  assert.equal(i.swing.title, 'M');
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: { start: '2026-05-26', end: '2026-06-01', label: 'June' }, grossesWeeks: weeks }));
  // Owner (Dec 17): "Jesus this is still so unclear": plain sentences, one fact each.
  assert.match(html, /<b>Less from musicals, more from plays\.<\/b> <span[^>]*>Musicals grossed \S+ less \(1 running in an average week, the same as last season\)\. Plays grossed \S+ more/);
  assert.match(html, /<b>Same crowds, cheaper tickets\.<\/b> <span[^>]*>The same number of tickets sold\. The average ticket fell from/, 'tickets flat (15 both seasons), average ticket down');
  // Owner (Dec 17): "I don't understand this sentence": one fact per sentence.
  // The season's standing is one plain line under the heading, never a bullet.
  assert.match(html, /<div[^>]*>In the first week of each season, last season grossed \$1K, more than any season since records began in 2022\. This season grossed \$1K over the same stretch: 5% less, but \d+% more than 2024-25\.<\/div>/);
  assert.doesNotMatch(html, /these weeks|<b>Last season was a record/);
});

test('analyst findings: a missing week drops that season, a tie is never a record, a swing bigger than the change says so', () => {
  const wk = (gross, attendance) => ({ gross, attendance, seatsOffered: attendance + 10, performances: 8 });
  // 2 weeks this season. 2023-24 lacks its week 1 (only a later week exists), so it must not count.
  const weeks = {
    '2024-06-02': { m: wk(700, 10) }, '2024-06-09': { m: wk(700, 10) },
    '2023-06-11': { m: wk(9000, 10) }, '2023-06-18': { m: wk(9000, 10) },
    '2022-06-05': { m: wk(500, 10) }, '2022-06-12': { m: wk(500, 10) },
    '2025-06-01': { m: wk(600, 5), p: wk(100, 10) }, '2025-06-08': { m: wk(600, 5), p: wk(100, 10) },
    '2026-05-31': { m: wk(500, 5), p: wk(150, 10) }, '2026-06-07': { m: wk(500, 5), p: wk(150, 10) },
  };
  const shows = [show({ slug: 'm', title: 'M', openingDate: '2010-01-01' }), show({ slug: 'p', title: 'P', type: 'play', openingDate: '2010-01-01' })];
  const y = L.seasonToDate(weeks, { start: '2026-05-26', end: '2026-06-08' }, (sl) => shows.find((x) => x.slug === sl));
  assert.deepEqual(y.insights.history.map((h) => h.season), ['2025-26', '2024-25', '2022-23'], '2023-24 has a gap at week 1');
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: { start: '2026-05-26', end: '2026-06-08', label: 'June' }, grossesWeeks: weeks }));
  // This season $1,300 ties last season's $1,400? no: 1300 vs 1400. M fell 200 against a 100 net fall.
  assert.match(html, /<b>M alone fell \S+\.<\/b> <span[^>]*>That is more than the whole drop\./);
  assert.doesNotMatch(html, /A record start/);
});

test('the $200+ shows lead, with what the rest of Broadway did without them (owner, Dec 17)', () => {
  const wk = (gross, attendance) => ({ gross, attendance, seatsOffered: attendance + 100, performances: 8 });
  // Last season a $250 play grossed $5M; this season it is gone and the rest grew $1M.
  const weeks = { '2025-10-05': { star: wk(5e6, 2e4), m: wk(10e6, 1e5) }, '2026-10-04': { m: wk(11e6, 1.1e5) } };
  const shows = [show({ slug: 'star', title: 'Star', type: 'play', status: 'closed', openingDate: '2015-01-01', closingDate: '2026-01-01' }), show({ slug: 'm', title: 'M', openingDate: '2010-01-01' })];
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }));
  const first = html.match(/&bull;<\/td><td[^>]*><b>([^<]*)<\/b> <span[^>]*>([^<]*)</);
  assert.equal(first[1], 'Fewer shows charging $200+.', 'the $200+ count is the first finding');
  assert.match(first[2], /^Last season 1 show averaged \$200\+ a ticket, grossing \$5M; 1 has since closed\. This season none do\. The rest of Broadway is up \$1M\.$/);
});

test('roundToTotal: rounded rows add up to the rounded total', () => {
  const v = [-75.6e6, -104.8e6, 95.4e6, 7.3e6, 15.6e6];
  const r = L.roundToTotal(v, -63e6, 1e6);
  assert.equal(r.reduce((a, b) => a + b, 0), -63e6);
  assert.deepEqual(r, [-76e6, -105e6, 95e6, 7e6, 16e6]);
  assert.equal(L.roundToTotal([1e6, 1e6, 1e6], 2e6, 1e6).reduce((a, b) => a + b, 0), 2e6);
  assert.deepEqual(L.roundToTotal([5, 7], 12, 0), [5, 7]);
});

test('BRO-9171 box office: explains the move (tickets, price, shows in both years, arrivals, departures)', () => {
  const wk = (gross, attendance) => ({ gross, attendance, seatsOffered: attendance + 100, performances: 8 });
  const weeks = {
    '2025-10-05': { stay: wk(1000, 10), gone: wk(500, 5) },
    '2026-10-04': { stay: wk(800, 10), fresh: wk(600, 6) },
  };
  const shows = [show({ slug: 'stay', title: 'Stay', openingDate: '2015-07-13' }), show({ slug: 'gone', title: 'Gone', status: 'closed', openingDate: '2024-10-01', closingDate: '2026-01-01' }), show({ slug: 'fresh', title: 'Fresh', openingDate: '2026-04-01' })];
  const issue = L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks });
  const y = issue.why;
  assert.deepEqual([y.gross.pct, y.tickets.pct, Math.round(y.price.now), Math.round(y.price.then)], [-6.7, 6.7, 88, 100]);
  assert.deepEqual([y.stayed.count, y.stayed.pct, y.arrivals.gross, y.departures.gross], [1, -20, 600, 500]);
  assert.deepEqual(y.stayed.down.map((m) => m.title), ['Stay']);
  const html = renderHtml(issue);
  // Owner (Dec 16): "This section is very confusing": plain row names, counts underneath.
  assert.match(html, /Why gross is down \$\S+ from last season/);
  // Owner (Dec 17): every row is one kind of show against the same kind last season, adding up to the
  // total. stay is a long runner both seasons; gone (2024-25) was last season's second-season show;
  // fresh (2025-26) is this season's.
  assert.deepEqual(y.groups.map((g) => [g.key, g.then, g.now, g.delta]), [['older', 1000, 800, -200], ['second', 500, 600, 100]]);
  assert.equal(y.groups.reduce((t, g) => t + g.delta, 0), y.gross.now - y.gross.then, 'rows add up to the change');
  assert.match(html, />By how long shows have been running</);
  assert.match(html, />Long runners \(fourth season or later\)<div[^>]*><b[^>]*>\S+ last season, \S+ now\.<\/b> The 1 show that was in this group last season grossed <b[^>]*>\S+ less \(&minus;20%\)<\/b>\./);
  // Owner (Dec 17): "were there really only two shows in the second season?": every row gives its count.
  assert.match(html, />Shows in their second season<div[^>]*><b[^>]*>[^<]*<\/b> This season: 1 show that opened in 2025-26 \(<a[^>]*>Fresh<\/a>\)\. Last season: 1 show that opened in 2024-25 \(<a[^>]*>Gone<\/a>\)\./);
  // Owner (Dec 17): "You are a Broadway analyst ... BE BETTER": findings with numbers above the rows.
  assert.match(html, /<b>Bigger crowds, cheaper tickets\.<\/b> <span[^>]*>Tickets sold \+6\.7%\. The average ticket fell from \$100 to \$88\.<\/span>/);
  assert.match(html, /<b>Stay alone fell \$[^<]*\.<\/b> <span[^>]*>That is more than the whole drop\. It played every week of both seasons\. Its average ticket fell from \$100 to \$\d+, and it sold (?:about as many|\d+% (?:fewer|more)) tickets\.<\/span>/);
  assert.doesNotMatch(html, /still running|Mostly /);
  assert.doesNotMatch(html, />New shows<|>Shows that closed<|Shows running in both/);
  assert.doesNotMatch(html, /opened since then added|Where the change came from/);
  assert.match(html, /Average ticket price<\/div><div[^>]*>\$88<\/div><div[^>]*>&minus;12\.5% from \$100 last season/);
  // Owner (Dec 16): the block is the season to date, from the week after Memorial Day, against last season.
  assert.match(html, /This season so far \(2026-27\)/);
  assert.doesNotMatch(html, /The last \d+ weeks together/);
  assert.deepEqual([L.memorialDay(2025), L.memorialDay(2026), L.memorialDay(2027)], ['2025-05-26', '2026-05-25', '2027-05-31']);
  assert.equal(L.grossesSeasonStart('2026-05-20'), '2025-05-26', 'before Memorial Day is still last season');
  const pre = L.seasonToDate({ ...weeks, '2026-05-24': { stay: wk(9999, 99) }, '2025-05-25': { stay: wk(9999, 99) } }, W, (slug) => shows.find((x) => x.slug === slug));
  assert.equal(pre.gross.now, 1400, 'the week before week 1 never counts');
  // No matched prior-year week: no explanation, never a made-up comparison.
  assert.equal(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: { '2026-10-04': weeks['2026-10-04'] } }).why, null);
});

test('reviewer notes (Dec 14): long subjects fall back to counts; season table has one row per outcome', () => {
  const issue = {
    window: { label: 'November', catchup: false }, quiet: false, boxOffice: null,
    totals: { recoupments: 0, closings: 1, figures: 1 },
    sections: { recoupments: [], closings: [{ title: 'Two Strangers (Carry a Cake Across New York)', final: false }], figures: [{ title: 'Operation Mincemeat' }] },
  };
  const subject = L.buildSubject(issue);
  assert.ok(subject.length <= L.SUBJECT_MAX, subject);
  assert.equal(subject, 'Profitability Scorecard, Nov: 1 new closing and new figures for 1 show');
  // Owner (Dec 18): the exact subject he asked for on the Nov-Dec issue.
  assert.equal(L.buildSubject({ window: { label: 'November and December', catchup: true }, quiet: false, totals: { recoupments: 3, closings: 1, figures: 1 }, sections: {} }), 'Profitability Scorecard, Nov\u2013Dec: 3 new recoupments and 1 new closing');
  const { seasonTiles } = require('../../scripts/money-monthly/render.js');
  // Owner (Dec 15): this season beside last season, so every outcome is a row in both columns.
  const rows = seasonTiles({ total: 12, recouped: [{}, {}], lost: [], running: 10, runningClosing: 9, closedPending: 0 });
  assert.deepEqual(rows, [[12, 'Commercial shows opened'], [2, 'Recouped'], [0, 'Closed, not recouped'], [0, 'Closed, result not in yet'], [9, 'Running, closing date set'], [1, 'Running, no closing date']]);
  // Owner (Dec 18): "The numbers don't add up for this season". Rows that miss a show refuse to render.
  assert.throws(() => seasonTiles({ total: 12, recouped: [{}], lost: [], running: 10, closedPending: 0 }), /add to 11, not the 12/);
});

test('BRO-9171 box office review fixes: a break is not a closing, missing attendance never inflates the price', () => {
  const wk = (gross, attendance, seats) => ({ gross, attendance, seatsOffered: seats, performances: 8 });
  const weeks = {
    '2025-10-05': { stay: wk(1000, 10, 20), dark: wk(400, 4, 8) },
    '2026-10-04': { stay: wk(1000, 10, 20), noatt: { gross: 900, performances: 8 } },
  };
  const shows = [show({ slug: 'stay', title: 'Stay' }), show({ slug: 'dark', title: 'Dark' }), show({ slug: 'noatt', title: 'No Att' })];
  const y = L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }).why;
  assert.equal(y.departures.count, 0, 'open show with no closing date is not "closed since last year"');
  assert.equal(y.arrivals.count, 0, 'a show with no start date is not "new since last year"');
  assert.equal(y.apart, 2);
  assert.equal(Math.round(y.price.now), 100, 'the gross with no attendance is left out of the average ticket');
  assert.equal(y.full.now, 50);
  // Shows with no dates sit in their own row; a break is never shown as a closing.
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }));
  assert.match(html, />Other shows</);
  assert.doesNotMatch(html, /\(closed /);
  assert.equal(y.groups.reduce((t, g) => t + g.delta, 0), y.gross.now - y.gross.then, 'the groups add up to the change');
});

test('BRO-9171 review fixes: absolute thumbnails pass through; revival tag counts; a closed show is never "none closed"', () => {
  const abs = 'https://cdn.example.com/x/main.jpg';
  const shows = [show({ slug: 'a', title: 'A', openingDate: '2026-09-20', images: { thumbnail: abs } }), show({ slug: 'b', title: 'B', openingDate: '2026-09-21', status: 'closed' }), show({ slug: 'c', title: 'C', openingDate: '2026-09-22' })];
  const commercial = { a: { designation: 'TBD' }, b: { designation: 'TBD' }, c: { designation: 'TBD' } };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: W });
  const html = renderHtml(issue);
  assert.equal(L.thumbOf(shows[0]), abs, 'absolute thumbnail not prefixed with the site');
  assert.equal(L.thumbOf({ images: { thumbnail: '/images/x.webp' } }), 'https://broadwayscorecard.com/images/x.webp');
  assert.ok(issue.scoreboard, 'three openings this season make a scoreboard');
  assert.equal(issue.scoreboard.closedPending, 1);
  assert.doesNotMatch(html, /Recouped or closed yet/);
  assert.match(html, /Closed, result not in yet/);
});

test('BRO-9171 review fix: a tagged revival counts as a revival in the track record', () => {
  const shows = []; const commercial = {};
  for (let i = 0; i < 24; i++) {
    const slug = `s${i}`;
    shows.push(show({ slug, title: slug, status: 'closed', openingDate: '2023-03-01', type: 'play', tags: i < 12 ? ['revival'] : [] }));
    commercial[slug] = { designation: i % 2 ? 'Windfall' : 'Flop' };
  }
  const bySlug = new Map(shows.map((x) => [x.slug, x]));
  const t = L.trackRecord(commercial, bySlug);
  assert.ok(t, 'enough shows for a table');
  const rev = t.rows.find((r) => /revival/i.test(r.label));
  assert.ok(rev && rev.total === 12, `revivals counted from the tag: ${JSON.stringify(t.rows)}`);
});

test('BRO-9171 review fixes (Gemini): off-Broadway never named, zero attendance never prices a ticket, one-year track span reads right', () => {
  const wk = (gross, attendance, seats) => ({ gross, attendance, seatsOffered: seats, performances: 8 });
  const weeks = {
    '2025-10-05': { stay: wk(1000, 10, 20), ob: wk(300, 3, 6) },
    '2026-10-04': { stay: wk(1000, 10, 20), zero: wk(900, 0, 20), tourish: wk(700, 7, 14) },
  };
  const shows = [
    show({ slug: 'stay', title: 'Stay' }),
    show({ slug: 'ob', title: 'Off B', category: 'off-broadway', status: 'closed', closingDate: '2026-01-01' }),
    show({ slug: 'zero', title: 'Zero' }),
    show({ slug: 'tourish', title: 'Tour', type: 'tour', openingDate: '2026-04-01' }),
  ];
  const y = L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }).why;
  assert.equal(y.departures.count, 0, 'an off-Broadway show is never "closed since last year"');
  assert.equal(y.arrivals.count, 0, 'a tour is never "new since last year"');
  assert.equal(Math.round(y.price.now), 100, 'a week with zero attendance is left out of the average ticket');
  const { trackSection } = require('../../scripts/money-monthly/render.js');
  const one = trackSection({ since: 2024, through: 2024, rows: [{ key: 'all', label: 'All shows', recouped: 1, total: 4, pct: 25 }] });
  assert.match(one, /opened in 2024 and have since closed/);
  assert.doesNotMatch(one, /between 2024 and have/);
  const two = trackSection({ since: 2010, through: 2026, rows: [] });
  assert.match(two, /opened between 2010 and 2026 and have/);
});

// Owner notes (Dec 15): the reworked sections, each against the real functions.
test('Dec 15 rework: catch-up issues are titled by their months, with years across a year end', () => {
  assert.equal(L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }).label, 'November and December');
  assert.equal(L.resolveWindow({ today: '2026-12-15', since: '2026-12-01' }).label, 'December');
  assert.equal(L.resolveWindow({ today: '2027-01-20', since: '2026-11-01' }).label, 'November 2026 to January 2027');
});

test('Dec 15 rework: the latest week compares with the calendar week before and the same week a year ago', () => {
  const wk = (gross, attendance) => ({ s1: { gross, attendance, seatsOffered: attendance * 2, performances: 8 } });
  const weeks = { '2025-12-07': wk(900, 9), '2026-11-22': wk(700, 7), '2026-12-06': wk(1000, 10) };
  const w = L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' });
  const lw = L.latestWeek(weeks, w);
  assert.equal(lw.now.key, '2026-12-06');
  assert.equal(lw.weekBefore, null, 'a two-week gap is not "the week before"');
  assert.equal(lw.yearBefore.key, '2025-12-07');
  const lw2 = L.latestWeek({ ...weeks, '2026-11-29': wk(800, 8) }, w);
  assert.deepEqual([lw2.weekBefore.key, lw2.weekBefore.gross, lw2.now.full], ['2026-11-29', 800, 50]);
  assert.equal(L.latestWeek(null, w), null);
});

test('Dec 15 rework: four-way track record keeps musicals and plays, new and revival, apart', () => {
  const commercial = {}; const shows = [];
  const add = (prefix, n, won, type, isRevival) => { for (let i = 0; i < n; i++) { const slug = `${prefix}${i}`; commercial[slug] = { designation: i < won ? 'Recouped' : 'Flop' }; shows.push(show({ slug, title: slug, status: 'closed', openingDate: '2015-03-01', type, isRevival })); } };
  add('nm', 10, 1, 'musical', false); add('mr', 11, 2, 'musical', true); add('np', 12, 3, 'play', false); add('pr', 13, 4, 'play', true);
  const t = L.trackRecord(commercial, new Map(shows.map((x) => [x.slug, x])));
  assert.deepEqual(t.rows.map((r) => [r.label, r.recouped, r.total]), [['New musicals', 1, 10], ['Musical revivals', 2, 11], ['New plays', 3, 12], ['Play revivals', 4, 13], ['All shows', 10, 46]]);
});

test('Dec 15 rework: last season beside this one, At Risk and Closing Watch rows, no null or NaN', () => {
  const mk = (slug, openingDate, o = {}) => show({ slug, title: slug.toUpperCase(), openingDate, ...o });
  const shows = [mk('a', '2026-09-01'), mk('b', '2026-10-01'), mk('c', '2026-11-01'), mk('p1', '2025-09-01', { status: 'closed' }), mk('p2', '2026-02-01'), mk('p3', '2026-05-20')];
  const commercial = { a: { designation: 'TBD' }, b: { designation: 'TBD', recouped: true }, c: { designation: 'TBD' }, p1: { designation: 'Flop' }, p2: { designation: 'Recouped' }, p3: { designation: 'TBD' } };
  const watch = { atRisk: [{ slug: 'a', avgWeeklyGross: 600000, breakEven: 800000, modelHoldLabel: 'Too early to estimate' }], closing: [{ slug: 'c', avgWeeklyGross: 700000, breakEven: null, breakEvenRatio: null }] };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), watch });
  assert.deepEqual([issue.scoreboard.season, issue.scoreboard.total, issue.scoreboard.recouped.length], ['2026-27', 3, 1]);
  assert.deepEqual([issue.prevScoreboard.season, issue.prevScoreboard.total, issue.prevScoreboard.lost.length, issue.prevScoreboard.recouped.length], ['2025-26', 3, 1, 1]);
  const html = renderHtml(issue);
  assert.match(html, /2025-26<br>whole season/);
  assert.match(html, /Averaging \$600K a week, 75% of its estimated \$800K weekly break-even/);
  assert.match(html, />Too early to estimate</);
  assert.match(html, /Averaging \$700K a week</);
  assert.doesNotMatch(html, /null|NaN|undefined/);
  assert.doesNotMatch(html, /\(was /);
});

test('owner Dec 15: an announced closing moves a struggling show out of At Risk (Stranger Things, Galileo), rows show the date', () => {
  // The same split as /biz: getHealthSectionLabels decides, the email only reads it.
  const struggling = [{ slug: 'st', avgWeeklyGross: 900000, breakEven: 1300000 }, { slug: 'risk', avgWeeklyGross: 500000, breakEven: 700000 }];
  const sectionOf = new Map([['st', 'Closing Before Recouping'], ['risk', 'At Risk'], ['cw', 'Closing Watch']]);
  const watch = L.watchFromSections({ struggling, closingWatch: [{ slug: 'cw', avgWeeklyGross: 700000, breakEven: 750000 }], sectionOf });
  assert.deepEqual([watch.atRisk.map((x) => x.slug), watch.closingUnrecouped.map((x) => x.slug), watch.closing.map((x) => x.slug)], [['risk'], ['st'], ['cw']]);
  const shows = [show({ slug: 'st', title: 'Stranger Things', openingDate: '2025-04-22', closingDate: '2027-01-03' }), show({ slug: 'risk', title: 'Risky', openingDate: '2026-03-01' }), show({ slug: 'cw', title: 'Watched', openingDate: '2025-10-01' }), show({ slug: 'gone', title: 'Old', openingDate: '2025-10-01', closingDate: '2026-11-30' })];
  const commercial = { st: { designation: 'TBD' }, risk: { designation: 'TBD' }, cw: { designation: 'TBD' }, gone: { designation: 'TBD' } };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), watch });
  const html = renderHtml(issue);
  const sectionText = (title) => html.split(`>${title}</a></h2>`)[1].split('<h2')[0];
  assert.match(sectionText('Closing Before Recouping'), /Stranger Things/);
  assert.doesNotMatch(sectionText('At Risk'), /Stranger Things/);
  assert.match(html, /Closes Jan 3, 2027/);
  assert.equal(L.upcomingClose(shows[3], '2026-12-15'), null, 'a past closing date is not "Closes"');
  // Owner (Dec 16): a show carded above is not repeated in the running list, which reads "Every other running show".
  const issue2 = L.buildIssue({ commercial: { ...commercial, other: { designation: 'TBD' } }, shows: [...shows, show({ slug: 'other', title: 'Another One', openingDate: '2026-02-01' })], snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), watch });
  const running = renderHtml(issue2).split('>Every other running show</a></h2>')[1].split('<h2')[0];
  assert.match(running, /Another One/);
  assert.doesNotMatch(running, /Stranger Things|Risky|Watched/);
  assert.doesNotMatch(renderHtml(issue2), /how much is paid back/);
});

test('owner Dec 15/18: wordmark top and bottom, bold "not recouped", no definitions box, closing note', () => {
  const shows = [show({ slug: 'r', title: 'Running', openingDate: '2026-03-01' }), show({ slug: 'o', title: 'Other', openingDate: '2026-03-01' })];
  const issue = L.buildIssue({ commercial: { r: { designation: 'TBD' }, o: { designation: 'TBD' } }, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }),
    watch: { atRisk: [], closingUnrecouped: [], closing: [{ slug: 'r', avgWeeklyGross: 700000, breakEven: 800000 }] } });
  const html = renderHtml(issue);
  assert.equal((html.match(/>Broadway<\/span><span[^>]*>Scorecard<\/span>/g) || []).length, 2);
  assert.match(html, /<b[^>]*>not recouped<\/b>/);
  // Owner (Dec 18): the definitions box was cut ("We can cut that"); his personal note takes its place.
  assert.equal((html.match(/Break-even<\/span>:/g) || []).length, 0);
  assert.match(html, /making sense of making cents-on-the-dollar on Broadway,<br>Tom</);
  assert.doesNotMatch(html, /Break-even is what a show must gross/);
});

test('owner notes Dec 15, kept as checks: links everywhere, centered buttons, newsletter headings, big title', () => {
  const shows = [show({ slug: 'r', title: 'Running', openingDate: '2026-03-01' }), show({ slug: 'o', title: 'Other', openingDate: '2026-03-01' }), show({ slug: 'rec', title: 'Paid', openingDate: '2026-01-01' })];
  const commercial = { r: { designation: 'TBD' }, o: { designation: 'TBD' }, rec: { designation: 'TBD', recouped: true, recoupedDate: '2026-11', firstAdded: '2026-11-20T00:00:00Z' } };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }),
    watch: { atRisk: [{ slug: 'r', avgWeeklyGross: 500000, breakEven: 700000 }], closingUnrecouped: [], closing: [] } });
  const html = renderHtml(issue);
  const headings = html.match(/<h2[^>]*>.*?<\/h2>/g) || [];
  assert.ok(headings.length >= 3, 'sections render');
  for (const h of headings) assert.match(h, /<a href="https:\/\/broadwayscorecard\.com\//, `heading links to the page: ${h}`);
  // Every section card ends with the newsletter's "See ... →" link.
  assert.equal((html.match(/See the (Profitability|Box Office) Scorecard &rarr;/g) || []).length, headings.length);
  // Owner (Dec 18): "Remove the button from the top". One button, at the end, in a centered cell.
  const buttons = html.split('>Open the Profitability Scorecard</a>').length - 1;
  assert.equal(buttons, 1);
  assert.ok(html.indexOf('>Open the Profitability Scorecard</a>') > html.length * 0.5, 'the button is at the end');
  assert.equal((html.match(/<td align="center"[^>]*><a href="https:\/\/broadwayscorecard\.com\/biz[^"]*" style="display:inline-block/g) || []).length, 1);
  // The title is big, gold and a link; no old gold uppercase section labels.
  assert.match(html, /<a href="https:\/\/broadwayscorecard\.com\/biz[^"]*" style="text-decoration:none;font-size:26px;font-weight:800[^"]*">Profitability Scorecard<\/a>/);
  assert.doesNotMatch(html, /text-transform:uppercase;color:#d4a574;padding-bottom:8px/);
});

test('owner Dec 15: a figure row does not name its source twice', () => {
  const { figureRow } = require('../../scripts/money-monthly/render.js');
  const html = figureRow({ title: 'Mince', url: 'https://x/show/m', slug: 'm', outlets: ['Broadway Journal', 'Variety'], site: { cap: '$12.0M', reported: { value: '0%', cite: 'Broadway Journal, Nov 2026' } } });
  assert.equal((html.match(/Broadway Journal/g) || []).length, 1);
  assert.match(html, /Source: Variety/);
});

test('ship-check Dec 16: closed rows never say Closes, a twice-extended run says Extended to, no-estimate names keep the date', () => {
  assert.equal(L.upcomingClose({ status: 'closed', closingDate: '2026-12-15' }, '2026-12-15'), null);
  assert.equal(L.upcomingClose({ status: 'open', closingDate: '2026-12-20' }, '2026-12-15'), '2026-12-20');
  assert.equal(L.extendedTwice({ closingExtensionCount: 2 }), true);
  assert.equal(L.extendedTwice({ closingExtensions: [{}] }), false);
  const W = { start: '2026-12-01', end: '2026-12-15', label: 'December', monthKey: '2026-12', catchup: false };
  const shows = [show({ slug: 'ext', title: 'Extended Show', openingDate: '2026-03-01', closingDate: '2027-02-01', closingExtensionCount: 2 }), show({ slug: 'bare', title: 'Bare', openingDate: '2026-11-01', closingDate: '2027-01-04' })];
  const issue = L.buildIssue({ commercial: { ext: { designation: 'TBD', capitalization: 5e6 }, bare: { designation: 'TBD' } }, shows, snapshot: null, window: W, profitOf: (s) => (s.slug === 'ext' ? { eb: { v: '~0–10%', w: 5 } } : null) });
  const html = renderHtml(issue);
  assert.match(html, /Extended to Feb 1, 2027/);
  assert.doesNotMatch(html, /Closes Feb 1, 2027/);
  assert.match(html, />Bare<\/a> \(closes Jan 4\)/);
});

test('ship-check Dec 16: the week after Thanksgiving is labelled against Thanksgiving week, other weeks against the week before', () => {
  const row = (g) => ({ hamilton: { gross: g, attendance: 10000, seatsOffered: 11000, performances: 8 } });
  const weeks = { '2025-11-23': row(4e6), '2025-11-30': row(5e6), '2025-12-07': row(4e6), '2026-11-22': row(4e6), '2026-11-29': row(5e6), '2026-12-06': row(4e6) };
  const shows = [show({ slug: 'hamilton', title: 'Hamilton', openingDate: '2015-08-06' })];
  const html = (end) => renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: { start: '2026-11-01', end, label: 'November', monthKey: '2026-11', catchup: true }, grossesWeeks: weeks }));
  const after = html('2026-12-07');
  assert.match(after, /Latest week: ending December 6/);
  assert.match(after, /vs Thanksgiving<br>week/);
  const tgWeek = html('2026-11-30');
  assert.match(tgWeek, /Latest week: ending November 29/);
  assert.match(tgWeek, /vs week<br>before/);
});

test('owner Dec 16: a show with a capitalization but no estimate gets its own row, not the names line', () => {
  const W = { start: '2026-12-01', end: '2026-12-15', label: 'December', monthKey: '2026-12', catchup: false };
  const shows = [show({ slug: 'dolly', title: 'Dolly', openingDate: '2026-12-10' }), show({ slug: 'bare', title: 'Bare', openingDate: '2026-11-01' }), show({ slug: 'hush', title: 'Hush', openingDate: '2026-11-02' })];
  const html = renderHtml(L.buildIssue({ commercial: { dolly: { designation: 'TBD', capitalization: 30e6 }, bare: { designation: 'TBD' }, hush: { designation: 'TBD' } }, shows, snapshot: null, window: W, profitOf: (s) => (s.slug === 'dolly' ? { st: [{ v: '$30.0M', l: 'Capitalization' }] } : s.slug === 'hush' ? { st: [{ v: 'Undisclosed', l: 'Capitalization' }] } : null) }));
  assert.match(html, /No estimate yet for 2 more shows: <a [^>]*>Bare<\/a>, <a [^>]*>Hush<\/a>\./); // undisclosed is not a figure
  assert.match(html, />Dolly<\/a><\/td>[\s\S]*?Capitalization <b[^>]*>\$30M/);
});

test('owner Dec 16: season table carries capital raised and paid back, estimates fill gaps, seasons start after Memorial Day', () => {
  const shows = [
    show({ slug: 'a', title: 'A', openingDate: '2026-10-01' }), show({ slug: 'b', title: 'B', openingDate: '2026-11-01' }), show({ slug: 'c', title: 'C', openingDate: '2026-11-20' }),
    show({ slug: 'p', title: 'P', openingDate: '2025-10-01' }), show({ slug: 'q', title: 'Q', openingDate: '2025-11-01' }), show({ slug: 'r', title: 'R', openingDate: '2026-02-01' }),
    // Opened May 28, 2026: after Memorial Day (May 25), so this season, never last season.
    show({ slug: 'm', title: 'M', openingDate: '2026-05-28' }),
  ];
  const commercial = Object.fromEntries(shows.map((s) => [s.slug, { designation: 'TBD' }]));
  const caps = { a: 10e6, b: 5e6, c: null, p: 8e6, q: 4e6, r: 6e6, m: 2e6 };
  const capitalOf = (s) => (caps[s.slug] ? { cap: caps[s.slug], estimated: false, share: { low: 0.1, mid: 0.5, high: 0.9 } } : { cap: 3e6, estimated: true, share: null });
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), capitalOf });
  assert.deepEqual([issue.scoreboard.total, issue.prevScoreboard.total], [4, 3], 'the May 28 opener is this season');
  assert.equal(issue.scoreboard.capital.raised, 20e6);
  assert.equal(issue.scoreboard.capital.estimated, 1);
  assert.equal(issue.scoreboard.capital.returned, 8.5e6, 'an estimated cap with no paid-back share adds capital, not money back');
  const html = renderHtml(issue);
  assert.match(html, />Capital raised<\/td>[\s\S]*?~\$20M/);
  assert.match(html, />Paid back so far<\/td>[\s\S]*?~\$9M[\s\S]*?n\/a/, 'a past date has no paid-back figure');
  // Owner (Dec 18): "Why no amount paid back so far for last season, when 1 show had recouped?!" With the
  // model run as of that date, the column has a figure: 25% of P's $8M and Q's $4M is $3M.
  const asOf = [];
  const dated = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), capitalOf, returnedAsOf: (s, c, d) => { asOf.push(d); return 0.25; } });
  assert.equal(dated.sameScoreboard.capital.returned, 3e6);
  assert.deepEqual([...new Set(asOf)], ['2025-12-15'], 'sized as of the same day a year ago');
  assert.match(renderHtml(dated), />Paid back so far<\/td>[\s\S]*?~\$9M<\/td>[^]*?~\$3M<\/td>/);
  // A show recouped by then counts in full; one the model cannot size leaves the column n/a.
  const won = { ...commercial, p: { designation: 'Recouped', recouped: true, recoupedDate: '2025-11' } };
  const part = L.buildIssue({ commercial: won, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), capitalOf, returnedAsOf: () => null });
  assert.equal(part.sameScoreboard.capital.returned, 8e6);
  assert.match(renderHtml(part), />Paid back so far<\/td>[\s\S]*?n\/a/);
  // Owner (Dec 16): no caveat footnote or season-definition text around the table.
  assert.doesNotMatch(html, /our estimate where|like for like|Memorial Day/);
  // A show nothing can estimate would understate its season: no capital rows at all.
  const gap = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), capitalOf: (s) => (s.slug === 'c' ? null : capitalOf(s)) });
  assert.doesNotMatch(renderHtml(gap), /Capital raised/);
  assert.deepEqual([L.seasonOf('2026-05-25').label, L.seasonOf('2026-05-24').label], ['2026-27', '2025-26']);
});

test('usd: big totals are whole millions with commas (owner Dec 16)', () => {
  assert.equal(L.usd(1043.7e6), '$1,044M');
  assert.equal(L.usd(980.6e6), '$981M');
  assert.equal(L.usd(85.1e6), '$85.1M');
  assert.equal(L.usd(20e6), '$20M');
});

test('owner Dec 16: likely outcome for shows closing soon follows the figure the row shows', () => {
  // Stranger Things: an outside estimate of 70-85% returned, our model's middle 16%: the row shows our ~5% range, so Flop.
  const e = { designation: 'TBD', estimatedRecoupmentPct: [70, 85], modelRecoupmentPct: [-5.9, 16, 40.1], capitalization: 35e6 };
  assert.equal(L.expectedOutcome(e, { range: '~5%' }), 'Flop');
  assert.equal(L.expectedOutcome({ designation: 'TBD', modelRecoupmentPct: [30, 45, 60], capitalization: 20e6 }, { range: '~30–60%' }), 'Fizzle');
  assert.equal(L.expectedOutcome({ designation: 'TBD', modelRecoupmentPct: [9, 11, 33], capitalization: 7e6 }, { hold: 'No estimate yet' }), null, 'no figure shown, no outcome');
  assert.equal(L.expectedOutcome({ designation: 'TBD', recouped: true }, {}), null);
  assert.equal(L.closesSoon('2027-01-10', '2026-12-16'), true);
  assert.equal(L.closesSoon('2028-01-16', '2026-12-16'), false, 'a closing a year out is not "closing soon"');
});

test('owner Dec 16: a reported paid-back figure sets the likely outcome, never our own estimate beside it', () => {
  const e = { designation: 'TBD', modelRecoupmentPct: [-15, -11, -8], capitalization: 20e6, estimatedRecoupmentPct: [15, 25] };
  assert.equal(L.expectedOutcome(e, { reported: { value: '60%' } }), 'Fizzle');
  assert.equal(L.expectedOutcome(e, { reported: { value: '0%' } }), 'Flop');
  assert.equal(L.expectedOutcome({ ...e, recouped: true }, { reported: { value: '0%' } }), null);
});

test('season capital: an undisclosed special is left out, a disclosed one counts (Dec 16 audit)', () => {
  const sp = { isOwnEstimate: () => false, returnedCapitalShare: () => 0 };
  const estimator = () => ({ value: 5562500 });
  const capitalOf = L.makeCapitalOf(sp, estimator);
  assert.equal(capitalOf({ type: 'special', status: 'open' }, {}).excluded, true);
  assert.equal(capitalOf({ type: 'special', status: 'open' }, { capitalization: 3000000 }).cap, 3000000);
  const play = capitalOf({ type: 'play', status: 'open' }, {});
  assert.equal(play.cap, 5562500);
  assert.equal(play.estimated, true);
  assert.equal(capitalOf({ type: 'play', status: 'open' }, { nonprofitOrg: 'MTC' }), null);
});

test('season projection: opened so far + scheduled (a dated opening, or previews only), one per title, plus late arrivals', () => {
  const W2 = L.resolveWindow({ today: '2026-12-16', since: '2026-11-01' });
  const commercial = {};
  const shows = [];
  const add = (slug, s, cap = 10e6) => { commercial[slug] = { capitalization: cap }; shows.push(show({ slug, title: s.title || slug, status: s.status || 'open', ...s })); };
  // This season, opened: 3 shows at $10M, $20M, $30M.
  add('o1', { openingDate: '2026-07-01' }, 10e6); add('o2', { openingDate: '2026-09-01' }, 20e6); add('o3', { openingDate: '2026-11-01' }, 30e6);
  // Last season (opened between Memorial Day 2025 and the day before Memorial Day 2026).
  for (let i = 0; i < 4; i++) add(`p${i}`, { openingDate: `2025-0${6 + i}-05`, status: 'closed' });
  // Scheduled: a dated opening, a previews-only show, a duplicate listing, and one opening after the season.
  add('s1', { openingDate: '2027-03-01', status: 'upcoming' }, 15e6);
  add('s2', { previewsStartDate: '2027-02-10', status: 'upcoming' }, 5e6);
  add('s2dup', { title: 'S2', previewsStartDate: '2027-02-10', status: 'upcoming' }, 5e6);
  add('late', { openingDate: '2027-09-01', status: 'upcoming' }, 99e6);
  // A second listing of a show that already opened, and a closed show with a stale future date.
  add('o1twin', { title: 'O1', openingDate: '2027-04-01', status: 'upcoming' }, 50e6);
  shows.find((x) => x.slug === 'o1').title = 'o1';
  add('gone', { openingDate: '2027-04-01', status: 'closed' }, 50e6);
  const capitalOf = (s, c) => ({ cap: c.capitalization, estimated: false, share: null });
  const pr = L.buildIssue({ commercial, shows, snapshot: null, window: W2, capitalOf }).projection;
  assert.deepEqual(pr.shows, [5, 7]);
  // $60M opened + $20M scheduled, high end adds 2 x the median opened ($20M).
  assert.deepEqual(pr.capital, [80e6, 120e6]);
});

test('late arrivals shrink as the season runs out', () => {
  assert.equal(L.lateArrivals('2026-12-16', '2027-05-30'), 2);
  assert.equal(L.lateArrivals('2027-02-15', '2027-05-30'), 1);
  assert.equal(L.lateArrivals('2027-04-01', '2027-05-30'), 0);
});

test('gross vs break-even: the % matches the figures as shown (Stranger Things, Dec 16)', () => {
  const { grossVsBreakEven } = require('../../scripts/money-monthly/render.js');
  assert.equal(grossVsBreakEven({ avgWeeklyGross: 983000, breakEven: 1135000 }), 'Averaging $983K a week, 86% of its estimated $1.14M weekly break-even');
  assert.equal(grossVsBreakEven({ avgWeeklyGross: 825000, breakEven: 1000000 }), 'Averaging $825K a week, 83% of its estimated $1M weekly break-even');
  assert.equal(grossVsBreakEven({ avgWeeklyGross: 647000, breakEven: 855000 }), 'Averaging $647K a week, 76% of its estimated $855K weekly break-even');
});

// BRO-9171 Dec 18 full audit (Tom: "Every time I look there's an error"): one red case per class found.
test('Dec 18 audit: a private industry-source weekly cost shows as a range even while the record holds the figure', () => {
  const profitOf = () => ({ st: [{ l: 'Weekly Cost', v: '$512K' }, { l: 'Capitalization', v: 'undisclosed' }], nt: ['Recoupment estimate: Too early to estimate'] });
  const rec = { weeklyRunningCost: 512345, weeklyRunningCostSource: 'Industry source: weekly operating budget' };
  assert.equal(L.siteView(profitOf, { slug: 'x' }, rec).weekly, '$490K–$540K');
  assert.equal(L.siteView(profitOf, { slug: 'x' }, { weeklyRunningCost: 512345, weeklyRunningCostSource: 'Variety, Oct 2026' }).weekly, '$512K', 'a published cost keeps its figure');
  assert.deepEqual(L.privateCostRange({ weeklyRunningCost: null, weeklyRunningCostRange: { low: 510000, high: 570000 } }), { low: 510000, high: 570000 });
  const shows = [show({ slug: 'w', title: 'Wonderful', openingDate: '2026-11-20', closingDate: '2027-01-03' })];
  const html = renderHtml(L.buildIssue({ commercial: { w: { designation: 'TBD', ...rec } }, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), profitOf }));
  assert.match(html, /\$490K–\$540K/);
  assert.doesNotMatch(html, /\$512K|512,345/);
});

test('Dec 18 audit: the $200+ finding leads with a show that left the group and names the few that remain', () => {
  const wk = (gross, attendance) => ({ gross, attendance, seatsOffered: attendance + 100, performances: 8 });
  const weeks = { '2025-10-05': { star: wk(5e6, 2e4), keep: wk(9e6, 3e4), m: wk(10e6, 1e5) }, '2026-10-04': { keep: wk(9e6, 3e4), m: wk(11e6, 1.1e5) } };
  const shows = [show({ slug: 'star', title: 'Star', type: 'play', status: 'closed', openingDate: '2015-01-01', closingDate: '2026-01-01' }), show({ slug: 'keep', title: 'Keep', openingDate: '2012-01-01' }), show({ slug: 'm', title: 'M', openingDate: '2010-01-01' })];
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }));
  const first = html.match(/&bull;<\/td><td[^>]*><b>([^<]*)<\/b> <span[^>]*>([^<]*)</);
  assert.match(first[2], /^Last season 2 shows averaged \$200\+ a ticket, grossing \$14M; 1 has since closed\. This season 1 does \(Keep\), grossing \$9M\./);
});

test('Dec 18 audit: a show in previews reads "In previews", never "~0%" paid back', () => {
  const profitOf = () => ({ eb: { v: '~0%', w: 0 }, st: [{ l: 'Capitalization', v: '$30M' }] });
  const shows = [show({ slug: 'd', title: 'Dolly', status: 'previews', openingDate: '2027-01-19' })];
  const html = renderHtml(L.buildIssue({ commercial: { d: { designation: 'TBD', capitalization: 30e6 } }, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), profitOf }));
  assert.match(html, /In previews<br>opens Jan 19, 2027/);
  assert.doesNotMatch(html, />~0%</);
});

test('Dec 18 audit: Closing Watch counts weeks under break-even in the last 8, not only the latest run', () => {
  const weeks = {};
  const days = ['2026-10-18', '2026-10-25', '2026-11-01', '2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29', '2026-12-06'];
  days.forEach((d, i) => { weeks[d] = { r: { gross: i === 5 ? 900000 : 700000, attendance: 5000, seatsOffered: 6000, performances: 8 } }; });
  const shows = [show({ slug: 'r', title: 'Running', openingDate: '2026-03-01' })];
  const issue = L.buildIssue({ commercial: { r: { designation: 'TBD' } }, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), grossesWeeks: weeks,
    watch: { atRisk: [], closingUnrecouped: [], closing: [{ slug: 'r', avgWeeklyGross: 700000, breakEven: 800000, weeksBelowBreakEven: 2 }] } });
  const html = renderHtml(issue);
  assert.match(html, /Under break-even in 7 of the last 8 weeks/);
  assert.doesNotMatch(html, /under break-even so/);
});

test('Dec 18: the Resend draft step only ever creates or updates an unsent draft (Tom sends it himself)', () => {
  const src = require('node:fs').readFileSync(new URL('../../scripts/money-monthly/resend-draft.mjs', import.meta.url), 'utf8').replace(/\/\/.*$/gm, '');
  assert.match(src, /upsertBroadcastDraft\(/);
  assert.doesNotMatch(src, /\/send\b|api\.resend\.com|fetch\(/, 'no direct Resend call and no /send');
  assert.match(src, /if \(!process\.argv\.includes\('--apply'\)\)/, 'dry run unless --apply');
  assert.match(src, /meta\.ownerRules\.sha256 !== sha/, 'only a file generate.mjs checked');
});

test('Dec 18 review: no break-even printed for a show whose cost is private; no streak text when recent weeks were all above', () => {
  const shows = [show({ slug: 'r', title: 'Running', openingDate: '2026-03-01' })];
  const rec = { designation: 'TBD', weeklyRunningCost: 512345, weeklyRunningCostSource: 'Industry source: weekly operating budget' };
  const issue = L.buildIssue({ commercial: { r: rec }, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }),
    watch: { atRisk: [], closingUnrecouped: [], closing: [{ slug: 'r', avgWeeklyGross: 700000, breakEven: 820000, weeksBelowBreakEven: 2 }] } });
  const html = renderHtml(issue);
  assert.doesNotMatch(html, /\$820K|weekly break-even/);
  const weeks = {};
  ['2026-11-22', '2026-11-29', '2026-12-06'].forEach((d) => { weeks[d] = { r: { gross: 900000, attendance: 5000, seatsOffered: 6000, performances: 8 } }; });
  const html2 = renderHtml(L.buildIssue({ commercial: { r: { designation: 'TBD' } }, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), grossesWeeks: weeks,
    watch: { atRisk: [], closingUnrecouped: [], closing: [{ slug: 'r', avgWeeklyGross: 700000, breakEven: 800000, weeksBelowBreakEven: 2 }] } }));
  assert.doesNotMatch(html2, /under break-even in|in a row under/i);
});

test('Dec 18 review: the swing finding states a ticket change only when every week reported attendance', () => {
  const wk = (gross, attendance) => ({ gross, attendance, seatsOffered: (attendance || 0) + 100, performances: 8 });
  const weeks = { '2025-10-05': { stay: wk(2e6, 1e4), m: wk(1e6, 1e4) }, '2026-10-04': { stay: { gross: 1e6, performances: 8 }, m: wk(1.1e6, 1.1e4) } };
  const shows = [show({ slug: 'stay', title: 'Stay', openingDate: '2010-01-01' }), show({ slug: 'm', title: 'M', openingDate: '2010-01-01' })];
  const html = renderHtml(L.buildIssue({ commercial: {}, shows, snapshot: null, window: W, grossesWeeks: weeks }));
  assert.doesNotMatch(html, /Stay alone[^<]*<\/b> <span[^>]*>[^<]*tickets/);
});

test('BRO-9513 owner rule no-repeats: a show with a new-filing card and a watch-list entry is carded once, and the guard accepts the draft', () => {
  const OR = require('../../scripts/money-monthly/owner-rules.js');
  const shows = [show({ slug: 'x', title: 'Xylophone', openingDate: '2026-02-01' }), show({ slug: 'z', title: 'Zebra', openingDate: '2026-02-01' })];
  const commercial = { x: { designation: 'TBD' }, z: { designation: 'TBD' } };
  const watch = { atRisk: [{ slug: 'x', avgWeeklyGross: 500000, breakEven: 800000 }, { slug: 'z', avgWeeklyGross: 500000, breakEven: 800000 }], closingUnrecouped: [], closing: [{ slug: 'x', avgWeeklyGross: 700000, breakEven: 800000 }] };
  const issue = L.buildIssue({ commercial, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), watch });
  issue.sections.figures = [{ slug: 'x', title: 'Xylophone', url: 'https://broadwayscorecard.com/show/x', cap: null, nut: null, outlets: [], move: { from: 26, to: 30 } }];
  const html = renderHtml(issue);
  const sectionText = (title) => html.split(`>${title}</a></h2>`)[1].split('<h2')[0];
  assert.doesNotMatch(sectionText('At Risk'), /Xylophone/);
  assert.match(sectionText('At Risk'), /Zebra/);
  assert.equal(html.includes('>Closing Watch</a></h2>'), false, 'x was the only Closing Watch show and is carded under New filings');
  const rule = OR.RULES.find((r) => r.id === 'no-repeats');
  assert.ok(rule, 'owner rule no-repeats exists');
  assert.deepEqual(rule.check(html), []);
});

test('BRO-9513 cousin: a show that closed or recouped in the window is not carded again under New filings', () => {
  const OR = require('../../scripts/money-monthly/owner-rules.js');
  const shows = [show({ slug: 'c', title: 'Closer', openingDate: '2026-02-01' })];
  const issue = L.buildIssue({ commercial: { c: { designation: 'TBD' } }, shows, snapshot: null, window: L.resolveWindow({ today: '2026-12-15', since: '2026-11-01' }), watch: null });
  issue.sections.closings = [{ slug: 'c', title: 'Closer', url: 'https://broadwayscorecard.com/show/c', final: true }];
  issue.sections.figures = [{ slug: 'c', title: 'Closer', url: 'https://broadwayscorecard.com/show/c', cap: null, nut: null, outlets: [], move: { from: 26, to: 30 } }];
  const html = renderHtml(issue);
  assert.equal(html.includes('New filings and reported figures'), false);
  assert.deepEqual(OR.RULES.find((r) => r.id === 'no-repeats').check(html), []);
});

test('BRO-9513 cousin (lib): buildIssue drops a figure row for a show that closed in the window, and the totals follow', () => {
  const commercial = { mm: {
    designation: 'Flop', capitalization: 12e6, capitalizationBasis: 'reported', capitalizationSource: 'Broadway Journal (Nov 23, 2026): $12 million capitalization.',
    weeklyRunningCost: 7e5, costMethodology: 'trade-reported', weeklyRunningCostSource: 'Broadway Journal (Nov 23, 2026): roughly $700,000 in weekly expenses.',
    modelRecoupmentPct: [-79, -3, 68], firstAdded: '2026-04-20',
  } };
  const snapshot = { mm: { pct: 26, cap: 14.5e6, capUpTo: true, nut: 5.6e5, method: 'trade-reported' } };
  const open = L.buildIssue({ commercial, shows: [show({ slug: 'mm', title: 'Operation Mincemeat' })], snapshot, window: NOV });
  assert.equal(open.sections.figures.length, 1, 'a running show keeps its filing card');
  const closed = L.buildIssue({ commercial, shows: [show({ slug: 'mm', title: 'Operation Mincemeat', status: 'closed', closingDate: '2026-11-15' })], snapshot, window: NOV });
  assert.equal(closed.sections.closings.length, 1);
  assert.equal(closed.sections.figures.length, 0, 'the closed show is carded under Closed only');
  assert.equal(closed.totals.figures, 0);
});
