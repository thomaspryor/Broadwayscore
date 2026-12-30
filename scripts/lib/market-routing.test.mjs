import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildSiblingIndex, classifyMarketRouting, collectSameTitleSignals } = require('./market-routing.js');

// Regional pre-Broadway run + its Broadway transfer, same normalized title,
// opened in the SAME calendar year (2025) — the exact configuration found
// 2026-08-14 collecting Broadway reviews onto the regional show page.
const regional = {
  id: 'two-strangers-carry-a-cake-across-new-york-at-art-regional-2025',
  title: 'Two Strangers (Carry A Cake Across New York)',
  category: 'regional',
  venue: "A.R.T.'s Loeb Drama Center, Cambridge, MA",
  openingDate: '2025-06-02',
  closingDate: null,
  status: 'closed',
  transferredTo: 'two-strangers-bway-2025',
};
const bway = {
  id: 'two-strangers-bway-2025',
  title: 'Two Strangers (Carry a Cake Across New York)',
  category: 'broadway',
  venue: 'Longacre Theatre',
  openingDate: '2025-11-20',
  closingDate: null,
  status: 'open',
  transferOf: regional.id,
};
const shows = [regional, bway];

test('sibling index carries endYear so the BRO-4404 closed-sibling reroute cap applies (R&J 2013 play vs a 2017 opera review)', () => {
  const { pickRerouteTarget } = require('./review-guards.js');
  const rj2013 = { id: 'romeo-and-juliet-2013', title: 'Romeo and Juliet', category: 'broadway', openingDate: '2013-09-19', closingDate: '2013-12-08' };
  const rj2026 = { id: 'romeo-and-juliet-2026', title: 'Romeo and Juliet', category: 'broadway', openingDate: '2026-03-01', closingDate: null };
  const idx = buildSiblingIndex([rj2013, rj2026]);
  const sib = idx.get(rj2026.id).siblings.find((s) => s.id === rj2013.id);
  assert.equal(sib.endYear, 2013);
  // 2017 is nearer 2013 than 2026, but the 2013 run closed 4 years earlier.
  const decision = pickRerouteTarget(2026, idx.get(rj2026.id).siblings, 2017);
  assert.notEqual(decision.targetShowId, rj2013.id);
});

test('Tier-1 date reroute: a Broadway-opening-night review filed under the regional sibling reroutes to Broadway', () => {
  const siblingIndex = buildSiblingIndex(shows);
  const decision = classifyMarketRouting({
    showId: regional.id,
    url: 'https://www.nytimes.com/2025/11/20/theater/two-strangers-carry-cake-review.html',
    outletId: 'nytimes',
    publishDate: 'November 20, 2025',
    category: 'regional',
    siblingIndex,
  });
  assert.equal(decision.action, 'reroute');
  assert.equal(decision.targetShowId, bway.id);
});

test('Tier-1 date reroute: a post-opening Broadway-run review filed under Broadway stays there (no reverse false positive)', () => {
  const siblingIndex = buildSiblingIndex(shows);
  const decision = classifyMarketRouting({
    showId: bway.id,
    url: 'https://www.thewrap.com/two-strangers-broadway-review/',
    outletId: 'thewrap',
    publishDate: 'November 20, 2025',
    category: 'broadway',
    siblingIndex,
  });
  assert.equal(decision.action, 'accept');
});

test('venue-substring signal: generic venue word ("center") does not false-match an outlet whose own name/domain contains it', () => {
  // "A.R.T.'s Loeb Drama Center" previously contributed the bare token
  // "center" (>=5 chars, not in the whole-venue GENERIC_VENUE_SLUGS set),
  // which substring-matched "thefrontrowcenter.com" — the OUTLET's own name
  // ("Front Row Center"), not a mention of the venue. That false signal fed
  // the same-title-sibling cascade and moved a confirmed Broadway review
  // (venue field: "Longacre Theatre") onto the regional show. Fixed by
  // filtering venue tokens through production-match-gate.js's VENUE_STOPWORDS
  // (center/centre/hall/house/studio/arts/stage/...) in addition to the
  // whole-slug GENERIC_VENUE_SLUGS check.
  const signals = collectSameTitleSignals(
    { openingDate: new Date(regional.openingDate), closingDate: null, venue: regional.venue },
    { url: 'https://thefrontrowcenter.com/2025/12/two-strangers-carry-a-cake-across-new-york/', publishDate: '2025-12-06' },
  );
  assert.ok(!signals.includes('venue-substring'), `expected no venue-substring false match, got: ${signals.join(', ')}`);
});

test('venue-substring signal: a real venue mention still matches (regression guard on the fix above)', () => {
  const signals = collectSameTitleSignals(
    { openingDate: new Date(bway.openingDate), closingDate: null, venue: bway.venue },
    { url: 'https://www.playbill.com/article/two-strangers-longacre-theatre-review', publishDate: '2025-11-20' },
  );
  assert.ok(signals.includes('venue-substring'), `expected venue-substring to fire for a genuine "longacre" mention, got: ${signals.join(', ')}`);
});

// BRO-4674: same-title West End reruns. Fixtures copy the shows.json rows.
const arcadiaOldVic = {
  id: 'arcadia-west-end-2026', title: 'Arcadia', category: 'west-end', venue: 'The Old Vic',
  previewsStartDate: '2026-01-24', openingDate: '2026-02-04', closingDate: '2026-03-21',
};
const arcadiaDukeOfYorks = {
  id: 'arcadia-duke-of-yorks-west-end-2026', title: 'Arcadia', category: 'west-end',
  venue: "Duke of York's Theatre",
  previewsStartDate: '2026-06-20', openingDate: '2026-07-01', closingDate: '2026-09-12',
};

test('BRO-4674: an Arcadia review dated after the Old Vic run reroutes to the Duke of York\'s run', () => {
  const idx = buildSiblingIndex([arcadiaOldVic, arcadiaDukeOfYorks]);
  const r = classifyMarketRouting({
    showId: arcadiaOldVic.id, category: 'west-end', siblingIndex: idx,
    url: 'https://www.timeout.com/london/theatre/arcadia-review-2', publishDate: '2026-07-02',
  });
  assert.equal(r.action, 'reroute');
  assert.equal(r.targetShowId, arcadiaDukeOfYorks.id);
});

test('BRO-4674: the same review filed under the Duke of York\'s run stays put', () => {
  const idx = buildSiblingIndex([arcadiaOldVic, arcadiaDukeOfYorks]);
  const r = classifyMarketRouting({
    showId: arcadiaDukeOfYorks.id, category: 'west-end', siblingIndex: idx,
    url: 'https://www.timeout.com/london/theatre/arcadia-review-2', publishDate: '2026-07-02',
  });
  assert.equal(r.action, 'accept');
  assert.equal(r.flag, undefined);
});

// A run with previews but no recorded press night must still claim its own
// in-window reviews. Before the fix its window was undated, so an older
// sibling's +/-1 url-year signal made every review on it ambiguous.
const interAliaNT = {
  id: 'inter-alia-west-end-2025', title: 'Inter Alia', category: 'west-end', venue: 'Lyttelton Theatre',
  previewsStartDate: '2025-07-10', openingDate: null, closingDate: '2025-09-13',
};
const interAliaWyndhams = {
  id: 'inter-alia-west-end-2026', title: 'Inter Alia', category: 'west-end', venue: "Wyndham's Theatre",
  previewsStartDate: '2026-03-19', openingDate: '2026-04-07', closingDate: '2026-06-20',
};

test('BRO-4674: a previews-only run keeps its own in-window review (not ambiguous)', () => {
  const idx = buildSiblingIndex([interAliaNT, interAliaWyndhams]);
  const r = classifyMarketRouting({
    showId: interAliaNT.id, category: 'west-end', siblingIndex: idx,
    url: 'https://www.nytimes.com/2025/07/24/theater/inter-alia-national-theatre-london-review.html',
    publishDate: '2025-07-24',
  });
  assert.equal(r.action, 'accept');
  assert.notEqual(r.reason, 'ambiguous-production');
  assert.equal(r.flag, undefined);
});

test('BRO-4674: the previews fallback applies to the current run only, so a previews-only sibling cannot pre-empt Guard H', () => {
  const rjPinter = {
    id: 'romeo-and-juliet-west-end-2026', title: 'Romeo and Juliet', category: 'west-end',
    venue: 'Harold Pinter Theatre', previewsStartDate: '2026-03-16', openingDate: '2026-03-31', closingDate: '2026-06-20',
  };
  const rjDukeOfYorks = {
    id: 'romeo-and-juliet-west-end-2024', title: 'Romeo and Juliet', category: 'west-end',
    venue: "Duke of York's Theatre", previewsStartDate: '2024-05-11', openingDate: null, closingDate: '2024-08-03',
  };
  const idx = buildSiblingIndex([rjPinter, rjDukeOfYorks]);
  const r = classifyMarketRouting({
    showId: rjPinter.id, category: 'west-end', siblingIndex: idx, outletId: 'nypost',
    url: 'https://nypost.com/2024/10/24/entertainment/romeo-juliet-review-kit-connor-shines-in-hollow-broadway-show/',
    publishDate: 'October 24, 2024',
  });
  assert.equal(r.action, 'reject');
  assert.match(r.reason, /^cross-market/);
  const sib = idx.get(rjPinter.id).siblings.find(s => s.id === rjDukeOfYorks.id);
  assert.equal(collectSameTitleSignals(sib, { url: 'https://example.com/2024/05/x', publishDate: '2024-06-01' }).length, 0);
});

// BRO-8555: Sheffield's Crucible Theatre is named in every "the-crucible-..." review URL,
// so the sibling-venue-in-url rule rerouted undated Broadway and National Theatre reviews of
// The Crucible to the Sheffield run. A venue phrase inside the show's own title is not evidence.
test('sibling-venue-in-url: a venue word that is part of the title ("Crucible") does not reroute', () => {
  const crucibleShows = [
    { id: 'the-crucible-2016', title: 'The Crucible', category: 'broadway', venue: 'Walter Kerr Theatre', openingDate: '2016-03-31', closingDate: '2016-07-17' },
    { id: 'the-crucible-west-end-2022', title: 'The Crucible', category: 'west-end', venue: 'Olivier Theatre', openingDate: '2022-09-28', closingDate: '2022-11-05' },
    { id: 'the-crucible-crucible-regional-2024', title: 'The Crucible', category: 'regional', venue: 'Crucible Theatre, Sheffield', openingDate: '2024-03-08', closingDate: null },
  ];
  const siblingIndex = buildSiblingIndex(crucibleShows);
  const cases = [
    ['the-crucible-2016', 'broadway', 'washpost', 'https://www.washingtonpost.com/entertainment/theater_dance/the-crucible-as-youve-never-seen-it/2016/03/31/76977328-f4f2-11e5-9804-537defcc3cf6_story.html'],
    ['the-crucible-2016', 'broadway', 'ap', 'https://abcnews.go.com/Entertainment/wireStory/review-ben-whishaw-bewitchingly-good-crucible-38070171'],
    ['the-crucible-west-end-2022', 'west-end', 'telegraph', 'https://www.telegraph.co.uk/theatre/what-to-see/crucible-national-theatre-review-gripping-revival-arthur-millers/'],
  ];
  for (const [showId, category, outletId, url] of cases) {
    const d = classifyMarketRouting({ showId, url, outletId, publishDate: null, category, siblingIndex });
    assert.ok(!(d.action === 'reroute' && d.targetShowId === 'the-crucible-crucible-regional-2024'), `${showId} ${url} rerouted to Sheffield: ${JSON.stringify(d)}`);
  }
});

test('BRO-8555: a review of a declared inherited prior run is not rerouted by the date or same-title votes', () => {
  // Illinoise: the St. James run declares the Park Avenue Armory run (venue-only priorRuns entry).
  const armory = { id: 'illinoise-off-broadway-2024', title: 'Illinoise', category: 'off-broadway', venue: 'Park Avenue Armory', openingDate: '2024-03-07', closingDate: '2024-03-23' };
  const stJames = { id: 'illinoise-2024', title: 'Illinoise', category: 'broadway', venue: 'St. James Theatre', openingDate: '2024-04-24', closingDate: '2024-08-10',
    priorRuns: [{ venue: 'Park Avenue Armory', openingDate: '2024-03-03', closingDate: '2024-03-26' }] };
  const args = { showId: stJames.id, url: 'https://www.washingtonpost.com/theater-dance/2024/03/08/illinoise-park-avenue-armory-review/', outletId: 'washpost', publishDate: '2024-03-08', category: 'broadway' };
  const declared = classifyMarketRouting({ ...args, siblingIndex: buildSiblingIndex([armory, stJames]) });
  assert.equal(declared.action, 'accept', JSON.stringify(declared));
  assert.equal(declared.flag, undefined, JSON.stringify(declared));
  // Without the declaration the Armory-dated review still reroutes to the Armory run.
  const undeclared = classifyMarketRouting({ ...args, siblingIndex: buildSiblingIndex([armory, { ...stJames, priorRuns: undefined }]) });
  assert.equal(undeclared.action, 'reroute');
  assert.equal(undeclared.targetShowId, armory.id);
});

test('BRO-8555: a venue-only priorRun does not exempt an unrelated earlier production at the same venue', () => {
  const old2020 = { id: 'illinoise-off-broadway-2020', title: 'Illinoise', category: 'off-broadway', venue: 'Park Avenue Armory', openingDate: '2020-03-07', closingDate: '2020-03-23' };
  const armory = { id: 'illinoise-off-broadway-2024', title: 'Illinoise', category: 'off-broadway', venue: 'Park Avenue Armory', openingDate: '2024-03-07', closingDate: '2024-03-23' };
  const stJames = { id: 'illinoise-2024', title: 'Illinoise', category: 'broadway', venue: 'St. James Theatre', openingDate: '2024-04-24', closingDate: '2024-08-10',
    priorRuns: [{ venue: 'Park Avenue Armory', openingDate: '2024-03-03', closingDate: '2024-03-26' }] };
  const r = classifyMarketRouting({ showId: stJames.id, url: 'https://www.washingtonpost.com/theater-dance/2020/03/08/illinoise-park-avenue-armory-review/', outletId: 'washpost', publishDate: '2020-03-08', category: 'broadway', siblingIndex: buildSiblingIndex([old2020, armory, stJames]) });
  assert.equal(r.action, 'reroute', JSON.stringify(r));
  assert.equal(r.targetShowId, old2020.id);
});


// BRO-9345: venue words found in the outlet's own hostname, or in the playwright's name, are not a venue.
test('BRO-9345: the hostname and "shakespeare" are not venue evidence', () => {
  const venue = (v, url) => collectSameTitleSignals({ venue: v }, { url }).includes('venue-substring');
  assert.ok(!venue('Young Vic', 'https://ayoungishperspective.co.uk/2023/03/06/review-oklahoma/'));
  assert.ok(!venue('Court Theatre, Chicago, IL', 'https://www.chicagotribune.com/2023/04/20/review-the-thanksgiving-play-is-an-unforgiving-broadway-satire/'));
  assert.ok(!venue("Shakespeare's Globe", 'https://www.independent.co.uk/reviews/midsummer-nights-dream-review-nicholas-hytner-shakespeare-a8955031.html'));
  assert.ok(venue('Young Vic', 'https://boycottingtrends.blogspot.com/2019/05/theatre-review-death-of-salesman-young.html'));
  assert.ok(venue("Shakespeare's Globe", 'https://www.thestage.co.uk/reviews/as-you-like-it-review-shakespeares-globe-london'));
  assert.ok(venue('Royal Shakespeare Theatre, Stratford-upon-Avon', 'https://www.the-tls.com/arts/theatre/twelfth-night-royal-shakespeare-theatre-review'));
  // The RSC's Barbican transfer is "rsc" too, so the alias says nothing about the house.
  assert.ok(!venue('Royal Shakespeare Theatre, Stratford-upon-Avon', 'https://www.thetimes.com/article/twelfth-night-review-rsc-samuel-west'));
});

test('BRO-9345: a run that has not started cannot take a review from the one playing', () => {
  const ny = { id: 'hr-off-broadway-2026', title: 'Heated Rivalry', category: 'off-broadway', venue: '6th Floor Theater', previewsStartDate: '2026-05-12', openingDate: '2026-05-26', closingDate: '2027-03-14' };
  const ldn = { id: 'hr-off-west-end-2026', title: 'Heated Rivalry', category: 'off-west-end', venue: 'Underbelly Boulevard', previewsStartDate: '2026-10-07', openingDate: '2026-10-14', closingDate: '2026-11-01' };
  const run = (shows, publishDate) => classifyMarketRouting({ showId: ny.id, url: 'https://frontmezzjunkies.com/heated-rivalry/', publishDate, category: 'off-broadway', siblingIndex: buildSiblingIndex(shows) });
  assert.equal(run([ny, ldn], '2026-09-09').action, 'accept');
  assert.equal(run([ny, ldn], '2026-10-15').targetShowId, ldn.id, 'once London is playing the date vote is back');
  assert.equal(run([{ ...ny, closingDate: '2026-08-01' }, ldn], '2026-09-20').targetShowId, ldn.id, 'New York closed: nothing else it could be');
  assert.equal(run([ny, { ...ldn, previewsStartDate: null }], '2026-09-09').targetShowId, ldn.id, 'first performance unknown: unchanged');
});

test('BRO-9345: a title word, "washington" or "musical" in the URL is not another run\'s house', () => {
  const sig = require('./market-routing.js').collectSameTitleSignals;
  const at = (venue, url, title) => sig({ venue }, { url, title }).includes('venue-substring');
  assert.equal(at('Crucible Theatre', 'https://x.com/the-crucible-review/', 'The Crucible'), false);
  assert.equal(at('Sidney Harman Hall, Washington', 'https://x.com/othello-denzel-washington-review/', 'Othello'), false);
  assert.equal(at('San Diego Musical Theatre', 'https://x.com/tuck-everlasting-musical-review/', 'Tuck Everlasting'), false);
  assert.equal(at('Royal Shakespeare Theatre, Stratford-upon-Avon', 'https://x.com/arturo-ui-swan-stratford-upon-avon/', 'Arturo Ui'), true);
});

test('BRO-10335: a link naming the theatre it is filed under, dated during that run, is not moved by dates', () => {
  const mr = createRequire(import.meta.url)('./market-routing.js');
  const shows = [
    { id: 'guys-and-dolls-off-west-end-2023', title: 'Guys and Dolls', category: 'off-west-end', venue: 'Bridge Theatre', previewsStartDate: '2023-03-03', openingDate: '2023-03-14', closingDate: '2025-01-04' },
    { id: 'guys-and-dolls-regional-2024', title: 'Guys and Dolls', category: 'regional', city: 'chicago-il', venue: 'Drury Lane- Oakbrook, Oakbrook Terrace, IL', openingDate: '2024-04-19', closingDate: '2024-06-09' },
  ];
  const route = (url, publishDate) => mr.classifyMarketRouting({ showId: shows[0].id, url, publishDate, category: 'off-west-end', siblingIndex: mr.buildSiblingIndex(shows) }).action;
  assert.equal(route('https://loureviews.blog/2024/03/12/theatre-review-guys-and-dolls-bridge-theatre/', '2024-03-12'), 'accept');
  assert.equal(route('https://example.com/2024/04/20/guys-and-dolls-review/', '2024-04-20'), 'reroute', 'no theatre named: dates still decide');
  assert.equal(route('https://example.com/guys-and-dolls-bridge-theatre/', '2025-06-01'), 'accept');
  const crucible = { title: 'The Crucible', venue: 'Crucible Theatre, Sheffield', openingDate: new Date('2024-03-08'), closingDate: null };
  for (const slug of ['the-crucible-review-globe', 'crucible-review-globe', 'crucible-national-theatre-review']) {
    assert.equal(mr.namesOwnVenueDuringRun(crucible, `https://x.co/${slug}`, '2025-05-22'), false, 'the play, not the theatre');
  }
  // One house, two runs, and the first has no recorded closing date: the link cannot tell them apart, so dates still decide.
  const tosca = [
    { id: 'tosca-off-broadway-2017', title: 'Tosca', category: 'off-broadway', venue: 'Metropolitan Opera House', openingDate: '2017-12-31' },
    { id: 'tosca-off-broadway-2026', title: 'Tosca', category: 'off-broadway', venue: 'Metropolitan Opera House', openingDate: '2026-11-01' },
  ];
  assert.equal(mr.classifyMarketRouting({ showId: tosca[0].id, url: 'https://x.co/review-tosca-metropolitan-opera-house/', publishDate: '2026-11-02', category: 'off-broadway', siblingIndex: mr.buildSiblingIndex(tosca) }).targetShowId, tosca[1].id);
  // "Theatre Royal" in the link may be another Theatre Royal: that sibling keeps its vote.
  const royal = [
    { id: 'x-show-west-end-2022', title: 'X Show', category: 'west-end', venue: 'Theatre Royal, Bath', openingDate: '2022-01-01' },
    { id: 'x-show-west-end-2026', title: 'X Show', category: 'west-end', venue: 'Theatre Royal Drury Lane', openingDate: '2026-03-01' },
  ];
  assert.equal(mr.classifyMarketRouting({ showId: royal[0].id, url: 'https://x.co/x-show-theatre-royal-drury-lane/', publishDate: '2026-03-02', category: 'west-end', siblingIndex: mr.buildSiblingIndex(royal) }).targetShowId, royal[1].id);
  const bridge = { title: 'Guys and Dolls', venue: 'Bridge Theatre', openingDate: new Date('2023-03-14'), closingDate: new Date('2025-01-04') };
  assert.equal(mr.namesOwnVenueDuringRun(bridge, 'https://x.co/guys-and-dolls-bridge-theatre', '2025-06-01'), false, 'after the run');
  assert.equal(mr.namesOwnVenueDuringRun(bridge, 'https://x.co/guys-and-dolls-at-the-bridge', '2024-03-12'), false, 'a bare common word is not enough');
});
