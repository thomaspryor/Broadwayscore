// BRO-9900: the first pass kept missing OpeningNight.Online reviews (Kate, Allie and the '86 Mets, Inter Alia, Rowling In
// It). It had no feed entry, so it was SERP-only and the opening-window runs skipped it. Replays all three.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const ow = require('../../scripts/lib/outlet-opening-window.js');
const poller = require('../../scripts/outlet-listing-poller.js');
const helpers = require('../../scripts/lib/outlet-listing-helpers.js');
const { decideFiling } = require('../../scripts/lib/outlet-item-filing.js');

// Real WP API rows (title.rendered, date, link) and the shows as shows.json carries them.
const CASES = [
  { show: { id: 'kate-allie-and-the-86-mets-off-broadway-2026', title: "Kate, Allie and the '86 Mets", category: 'off-broadway', openingDate: '2026-11-09', venue: 'Asylum NYC' },
    post: { link: 'https://openingnight.online/kate-allie-and-the-86-mets-at-asylumnyc/', date: '2026-11-10T09:46:58', title: { rendered: 'KATE, ALLIE AND THE &#8217;86 METS at AsylumNYC' } } },
  { show: { id: 'inter-alia-2026', title: 'Inter Alia', category: 'broadway', openingDate: '2026-12-01', venue: 'Music Box Theatre' },
    post: { link: 'https://openingnight.online/inter-alia-on-broadway-at-the-music-box-theatre/', date: '2026-12-02T10:45:54', title: { rendered: 'Inter Alia on Broadway at the Music Box Theatre' } } },
  { show: { id: 'rowling-in-it-villain-in-progress-off-broadway-2026', title: 'Rowling In It: Villain in Progress', category: 'off-broadway', openingDate: '2026-12-18', venue: 'SoHo Playhouse' },
    post: { link: 'https://openingnight.online/rowling-in-it-villain-in-progress/', date: '2026-12-22T13:32:17', title: { rendered: 'Rowling In It: Villain In Progress' } } },
];

for (const { show, post } of CASES) {
  test(`the window run on the day of the post reads openingnight and sends ${show.id} to the page check`, async () => {
    const s = { ...show, status: 'open', cast: [], creativeTeam: [] };
    const now = Date.parse(`${post.date.slice(0, 10)}T21:00:00Z`);
    const windowShows = ow.selectWindowShows([s], now);
    const lateShows = ow.selectLateWindowShows([s], now);
    // No openingnight reviews on file: the run must read it anyway.
    const run = ow.windowRunOutlets({ windowShows, lateShows, allShows: [s], allReviews: [], outletStrategyConfig: poller.OUTLET_STRATEGY_CONFIG, wpApiConfig: poller.WP_API_CONFIG, skipOutlets: poller.SKIP_OUTLETS, now });
    assert.ok(run.outlets.includes('openingnight'), run.outlets.join(','));
    const cfg = poller.WP_API_CONFIG.openingnight;
    const [item] = helpers.parseWpApiPosts([post], new Date(0));
    let asked = [];
    const { matchedShows } = await decideFiling(item, {
      outletId: 'openingnight', outletCfg: cfg, win: true, activeShows: windowShows, lateShows, liveShows: [s], allShows: [s], now, log: () => {},
      confirm: async (_u, candidates) => { asked = candidates.map((c) => c.show.id); return candidates.map((c) => c.show); },
    });
    assert.deepEqual(asked, [s.id]);
    assert.deepEqual(matchedShows.map((m) => m.id), [s.id]);
  });
}

// Kate, Allie: no cast or creative team on file, so only the house confirms the page, and OpeningNight writes it as one word.
test('a page naming the house with its words joined confirms a show with no credits on file', () => {
  const s = { ...CASES[0].show, status: 'closed', closingDate: '2026-11-10', cast: [], creativeTeam: [] };
  const text = " Off Broadway | KATE, ALLIE AND THE ’86 METS at AsylumNYC ";
  assert.equal(helpers.pageConfirmsShow(text, s, { otherShows: [s] }), true);
  assert.equal(helpers.pageConfirmsShow(" KATE, ALLIE AND THE ’86 METS at The Pit ", s, { otherShows: [s] }), false);
});

test('a joined house: either theatre spelling confirms, a short join does not, and a shared house named on the page still voids', () => {
  const s = (venue, extra = {}) => ({ id: 'kate', title: 'Kate', venue, status: 'open', openingDate: '2026-11-09', cast: [], creativeTeam: [], ...extra });
  assert.equal(helpers.pageConfirmsShow(' Kate at PublicTheater ', s('Public Theater'), {}), true);
  assert.equal(helpers.pageConfirmsShow(' Kate at TheTank ', s('The Tank'), {}), false);
  const rival = s('SoHoPlayhouse', { id: 'other', title: 'Rowling' });
  assert.equal(helpers.pageConfirmsShow(' Kate at SoHoPlayhouse, also Rowling ', s('SoHo Playhouse'), { otherShows: [rival] }), false);
});
