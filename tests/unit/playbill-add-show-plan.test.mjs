// BRO-5678: a missing-show request the regional roundup path refuses falls back to the
// show's Playbill /production/ page and emits an add-show plan action.
// Fixtures mirror the markup of real Playbill production pages (fetched 2026-12-09:
// Primary Trust 2023, La Cage aux Folles 2026), trimmed to the parts the parser reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildAddShowActionFromPlaybill, houseFromPlaybillVenue, statusFor } = require('../../scripts/lib/playbill-add-show-plan.js');
const { playbillFallback } = require('../../scripts/add-requested-show.js');

const fact = (label, mon, day, yr) =>
  `<div class="bsp-list-promo-title">${label}</div><div><span class="info-circular-pre-text">${mon}</span>` +
  `<span class="info-circular-text">${day}</span><span class="info-circular-post-text">${yr}</span></div>`;

function page({ title, market = 'Off-Broadway', venue, year, credits, facts }) {
  return `<html><head><title>${title} (${market}, ${venue}, ${year}) | Playbill</title>
<script>var junk = "Playwright:";</script></head><body>
<div>${title}</div><div>${market}</div><div>${venue}</div><div>111 W. 46th St., New York, NY</div>
<div>SYNOPSIS:</div><p>Some synopsis text that must not be copied.</p>
${credits}
<a>Buy</a><a>Tickets</a>
${facts}
<div>Awards</div><div>Playwright:</div><div>Someone Else Entirely</div>
</body></html>`;
}

const PLAY = page({
  title: 'Primary Trust',
  venue: 'Roundabout Theatre Company - Laura Pels Theatre',
  year: 2023,
  credits: '<div>Directed by Knud Adams</div><div>Cast Includes William Jackson Harper, April Matthis, Eric Berryman, Jay O. Sanders</div><div>Playwright:</div><div>Eboni Booth</div>',
  facts: fact('First Preview', 'May', '4', '2023') + fact('Opening Date', 'May', '25', '2023') + fact('Closing Date', 'Jul', '2', '2023'),
});
const PLAY_URL = 'https://playbill.com/production/primary-trust-off-broadway-roundabout-theatre-company-laura-pels-theatre-2023';

const MUSICAL = page({
  title: 'La Cage aux Folles',
  venue: 'New York City Center',
  year: 2026,
  credits: "<div>Directed by Robert O&#039;Hara</div><div>Cast includes Wayne Brady, Billy Porter</div><div>Book:</div><div>Harvey Fierstein</div><div>Music:</div><div>Jerry Herman</div><div>Lyrics:</div><div>Jerry Herman</div>",
  facts: fact('First Preview', 'Jun', '17', '2026') + fact('Opening Date', 'Jun', '24', '2026'),
});
const MUSICAL_URL = 'https://playbill.com/production/la-cage-aux-folles-off-broadway-new-york-city-center-2026';

const base = { shows: [], today: '2026-12-09', isRetired: () => false };

test('a closed Off-Broadway play becomes a full add-show action from the page alone', () => {
  const r = buildAddShowActionFromPlaybill({ ...base, requestTitle: 'Primary Trust', url: PLAY_URL, html: PLAY });
  assert.equal(r.ok, true, r.reason);
  const s = r.action.show;
  assert.equal(r.action.type, 'add-show');
  assert.equal(s.id, 'primary-trust-off-broadway-2023');
  assert.equal(s.slug, s.id);
  assert.equal(s.venue, 'Laura Pels Theatre');
  assert.equal(s.category, 'off-broadway');
  assert.equal(s.market, 'broadway');
  assert.equal(s.type, 'play');
  assert.equal(s.status, 'closed');
  assert.deepEqual([s.previewsStartDate, s.openingDate, s.closingDate], ['2023-05-04', '2023-05-25', '2023-07-02']);
  assert.deepEqual(s.tags, ['historical']);
  assert.equal(s.discoverySource, 'manual-user-request');
  assert.deepEqual(s.evidenceUrls, [PLAY_URL]);
  assert.deepEqual(s.cast.map((c) => c.name), ['William Jackson Harper', 'April Matthis', 'Eric Berryman', 'Jay O. Sanders']);
  // Credits come from the production block only: the awards section's "Playwright:" is ignored.
  assert.deepEqual(s.creativeTeam, [{ name: 'Knud Adams', role: 'Director' }, { name: 'Eboni Booth', role: 'Playwright' }]);
  assert.equal(s.synopsis, undefined, "Playbill's synopsis text is never copied");
});

test('music/lyrics/book credits make it a musical; a future opening reads as open/previews by date', () => {
  const r = buildAddShowActionFromPlaybill({ ...base, requestTitle: 'La Cage aux Folles', url: MUSICAL_URL, html: MUSICAL });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.action.show.type, 'musical');
  assert.equal(r.action.show.status, 'open');
  assert.equal(r.action.show.closingDate, undefined);
  assert.deepEqual(r.action.show.tags, []);
  assert.ok(r.action.show.creativeTeam.some((c) => c.name === "Robert O'Hara" && c.role === 'Director'));
  assert.ok(r.action.show.creativeTeam.some((c) => c.name === 'Jerry Herman' && c.role === 'Music'));
});

test('refuses instead of guessing', () => {
  const ok = { ...base, requestTitle: 'Primary Trust', url: PLAY_URL };
  assert.match(buildAddShowActionFromPlaybill({ ...ok, requestTitle: 'Hamilton', html: PLAY }).reason, /does not match/);
  assert.match(buildAddShowActionFromPlaybill({ ...ok, url: 'https://playbill.com/article/x', html: PLAY }).reason, /not a Playbill \/production\//);
  assert.match(buildAddShowActionFromPlaybill({ ...ok, html: PLAY.replace('(Off-Broadway,', '(London,') }).reason, /not Broadway or Off-Broadway/);
  assert.match(buildAddShowActionFromPlaybill({ ...ok, html: PLAY.replace(/<div>Playwright:<\/div><div>Eboni Booth<\/div>/, '') }).reason, /play vs musical/);
  assert.match(buildAddShowActionFromPlaybill({ ...ok, html: PLAY.replace(/<div class="bsp-list-promo-title">[\s\S]*?2023<\/span><\/div>/g, '') }).reason, /neither an opening date nor a first preview/);
  assert.match(buildAddShowActionFromPlaybill({ ...ok, html: '<title>Playbill</title>' }).reason, /not a Playbill production page/);
});

test('the executor gate runs first: an existing id is refused, a retired id is refused', () => {
  const existing = [{ id: 'primary-trust-off-broadway-2023', slug: 'primary-trust-off-broadway-2023', title: 'Primary Trust', venue: 'Laura Pels Theatre', category: 'off-broadway', market: 'broadway', status: 'closed', type: 'play', openingDate: '2023-05-25' }];
  const dup = buildAddShowActionFromPlaybill({ ...base, shows: existing, requestTitle: 'Primary Trust', url: PLAY_URL, html: PLAY });
  assert.equal(dup.ok, false);
  assert.match(dup.reason, /already exists/);
  const retired = buildAddShowActionFromPlaybill({ ...base, isRetired: () => true, requestTitle: 'Primary Trust', url: PLAY_URL, html: PLAY });
  assert.match(retired.reason, /retired-show registry/);
});

test('helpers', () => {
  assert.equal(houseFromPlaybillVenue('Roundabout Theatre Company - Laura Pels Theatre'), 'Laura Pels Theatre');
  assert.equal(houseFromPlaybillVenue('New York City Center'), 'New York City Center');
  assert.equal(statusFor({ firstPreview: '2027-01-01' }, '2026-12-09'), 'upcoming');
  assert.equal(statusFor({ firstPreview: '2026-12-01', openingDate: '2026-12-20' }, '2026-12-09'), 'previews');
});

test('playbillFallback emits the plan action (exit 3), says already-live (exit 0), or finds nothing (exit 4), or fails (exit 1)', async () => {
  const logs = [];
  const written = {};
  const summary = [];
  const deps = { isRetired: () => false,
    findPlaybillUrl: async (q) => (q.category === 'off-broadway' ? { url: PLAY_URL } : { url: null }),
    fetchPage: async () => ({ format: 'html', content: PLAY }),
    writeFile: (f, b) => { written[f] = b; },
    appendSummary: (md) => summary.push(md),
  };
  const code = await playbillFallback({ title: 'Primary Trust', venueHint: '', shows: [], planOut: '/tmp/x.json', today: '2026-12-09', log: (m) => logs.push(m), deps });
  assert.equal(code, 3);
  const actions = JSON.parse(written['/tmp/x.json']);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].show.id, 'primary-trust-off-broadway-2023');
  assert.ok(logs.some((l) => /new-fix-plan\.js --id=bro-N .*--actions=\/tmp\/x\.json/.test(l)));
  assert.match(summary.join(''), /Add-show plan ready/);

  const existing = [{ id: 'primary-trust-off-broadway-2023', slug: 'primary-trust-off-broadway-2023', title: 'Primary Trust', venue: 'Laura Pels Theatre', category: 'off-broadway', market: 'broadway', status: 'closed', type: 'play' }];
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: existing, planOut: '/tmp/y.json', today: '2026-12-09', log: () => {}, deps }), 0);

  const none = { ...deps, findPlaybillUrl: async () => ({ url: null }) };
  assert.equal(await playbillFallback({ title: 'Nope', shows: [], planOut: '/tmp/z.json', log: () => {}, deps: none }), 4);
  const notHtml = { ...deps, fetchPage: async () => ({ format: 'markdown', content: 'x' }) };
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: [], planOut: '/tmp/w.json', log: () => {}, deps: notHtml }), 1);
  // A failed or empty download gives up cleanly (exit 1) and writes no plan.
  const noWrite = () => { throw new Error('must not write a plan'); };
  const throws = { ...deps, writeFile: noWrite, fetchPage: async () => { throw new Error('simulated fetch failure'); } };
  const failLogs = [];
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: [], planOut: '/tmp/v.json', log: (m) => failLogs.push(m), deps: throws }), 1);
  assert.ok(failLogs.some((m) => /Playbill fetch failed: simulated fetch failure/.test(m)));
  const empty = { ...deps, writeFile: noWrite, fetchPage: async () => null };
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: [], planOut: '/tmp/u.json', log: () => {}, deps: empty }), 1);
});

// Review fixes (ship-check 2026-12-09).
test('a play with an incidental "Music:" credit stays a play', () => {
  const html = PLAY.replace('<div>Playwright:</div>', '<div>Music:</div><div>Some Composer</div><div>Playwright:</div>');
  const r = buildAddShowActionFromPlaybill({ ...base, requestTitle: 'Primary Trust', url: PLAY_URL, html });
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.action.show.type, 'play');
});

test('an old opening with no closing date is refused, not published as open', () => {
  const html = PLAY.replace(/<div class="bsp-list-promo-title">Closing Date[\s\S]*?2023<\/span><\/div>/, '');
  const r = buildAddShowActionFromPlaybill({ ...base, requestTitle: 'Primary Trust', url: PLAY_URL, html });
  assert.equal(r.ok, false);
  assert.match(r.reason, /still running is unknown/);
  assert.equal(statusFor({ openingDate: '2023-05-25' }, '2026-12-09'), null);
});

test('dates out of order and near-miss titles are refused', () => {
  const swapped = PLAY.replace("fact('Closing Date'", '').replace('>Jul<', '>Jan<');
  const r1 = buildAddShowActionFromPlaybill({ ...base, requestTitle: 'Primary Trust', url: PLAY_URL, html: swapped });
  assert.match(r1.reason, /out of order/);
  const r2 = buildAddShowActionFromPlaybill({ ...base, requestTitle: 'Primary Trist', url: PLAY_URL, html: PLAY });
  assert.match(r2.reason, /does not match/);
});

test('playbillFallback: a same-title different production is not reported as live', async () => {
  const deps = { isRetired: () => false,
    findPlaybillUrl: async () => ({ url: PLAY_URL }),
    fetchPage: async () => ({ format: 'html', content: PLAY }),
    writeFile: () => {}, appendSummary: () => {},
  };
  const other = [{ id: 'primary-trust', slug: 'primary-trust-off-broadway-2023', title: 'Primary Trust', venue: 'Somewhere', category: 'regional', market: 'broadway', status: 'closed', type: 'play' }];
  const logs = [];
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: other, planOut: '/tmp/q.json', today: '2026-12-09', log: (m) => logs.push(m), deps }), 4);
  assert.ok(!logs.some((l) => /Already live/.test(l)));
});

test('BRO-9400: --apply adds the Playbill row itself, keeps the plan, and falls back to the plan when refused or capped', async () => {
  const { AUTO_ADD_SOURCE, DAILY_AUTO_ADD_CAP, autoAddsOn } = require('../../scripts/add-requested-show.js');
  const written = {};
  const applied = [];
  const recorded = [];
  const base = { isRetired: () => false,
    findPlaybillUrl: async (q) => (q.category === 'off-broadway' ? { url: PLAY_URL } : { url: null }),
    fetchPage: async () => ({ format: 'html', content: PLAY }),
    writeFile: (f, b) => { written[f] = b; },
    appendSummary: () => {},
    recordAdded: (id) => recorded.push(id),
  };
  const ok = { ...base, applyAdd: (a) => { applied.push(a); return { ok: true, msg: `added ${a.show.id}` }; } };
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: [], planOut: '/tmp/a1.json', apply: true, today: '2026-12-09', log: () => {}, deps: ok }), 0);
  assert.ok(written['/tmp/a1.json'], 'the plan file is written before the add, for the card fallback');
  assert.equal(applied[0].show.discoverySource, AUTO_ADD_SOURCE);
  assert.ok(AUTO_ADD_SOURCE.startsWith('manual-user-request'), 'stays provisional for validate-show-venue');
  assert.deepEqual(recorded, ['primary-trust-off-broadway-2023']);

  const refused = { ...base, applyAdd: () => ({ ok: false, reason: 'add-show: duplicate' }) };
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: [], planOut: '/tmp/a2.json', apply: true, today: '2026-12-09', log: () => {}, deps: refused }), 3);
  const throws = { ...base, applyAdd: () => { throw new Error('lock busy'); } };
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: [], planOut: '/tmp/a3.json', apply: true, today: '2026-12-09', log: () => {}, deps: throws }), 3);

  const today = new Date().toISOString().slice(0, 10);
  const full = Array.from({ length: DAILY_AUTO_ADD_CAP }, (_, i) => ({ id: `x-${i}`, slug: `x-${i}`, title: `X ${i}`, discoverySource: AUTO_ADD_SOURCE, discoveredAt: `${today}T01:00:00Z` }));
  assert.equal(autoAddsOn(full, today), DAILY_AUTO_ADD_CAP);
  const never = { ...base, applyAdd: () => { throw new Error('must not apply past the cap'); } };
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: full, planOut: '/tmp/a4.json', apply: true, today, log: () => {}, deps: never }), 3);
  // Without --apply nothing is added (the old plan-only behaviour).
  const noApply = { ...base, applyAdd: () => { throw new Error('must not apply without --apply'); } };
  assert.equal(await playbillFallback({ title: 'Primary Trust', shows: [], planOut: '/tmp/a5.json', today: '2026-12-09', log: () => {}, deps: noApply }), 3);
});

test('BRO-9400: --market searches only that market and refuses a page for another one (exit 4)', async () => {
  const { parseArgs, EXIT_NOT_CONFIRMED } = require('../../scripts/add-requested-show.js');
  assert.equal(EXIT_NOT_CONFIRMED, 4);
  assert.equal(parseArgs(['--title=X', '--market=broadway']).market, 'broadway');
  assert.equal(parseArgs(['--title=X']).market, null);
  const asked = [];
  const deps = { isRetired: () => false,
    findPlaybillUrl: async (q) => { asked.push(q.category); return { url: PLAY_URL }; },
    fetchPage: async () => ({ format: 'html', content: PLAY }),
    writeFile: () => {}, appendSummary: () => {},
    applyAdd: () => { throw new Error('a wrong-market page must never be added'); },
  };
  const logs = [];
  // PLAY is an Off-Broadway production: a Broadway search must not take it.
  assert.equal(await playbillFallback({ title: 'Primary Trust', market: 'broadway', shows: [], planOut: '/tmp/m1.json', apply: true, today: '2026-12-09', log: (m) => logs.push(m), deps }), 4);
  assert.deepEqual(asked, ['broadway']);
  assert.ok(logs.some((l) => /not the broadway show/.test(l)));
  // The matching market goes through as before (plan only here: no apply).
  assert.equal(await playbillFallback({ title: 'Primary Trust', market: 'off-broadway', shows: [], planOut: '/tmp/m2.json', today: '2026-12-09', log: () => {}, deps }), 3);
});
