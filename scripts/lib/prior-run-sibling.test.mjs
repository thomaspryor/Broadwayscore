import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const {
  isReturnOfProduction,
  buildMultiProdDirectorGuard,
  findPriorRunSiblings,
  inheritPriorRunReviews,
  collectCarriedFiles,
  collectHousedSiblingFiles,
  urlNamesPriorRunVenue,
  urlDatedInPriorRun,
} = require('./prior-run-sibling');

// Real shapes from shows.json (BRO-4759): the Feb 2026 NYU Skirball run has NO
// creativeTeam, the Oct 2026 St. Ann's entry lists Daniel Fish and declares the
// Skirball run on priorRuns.
const SKIRBALL = {
  id: 'kramerfauci-off-broadway-2026', title: 'Kramer/Fauci', category: 'off-broadway',
  venue: 'NYU Skirball Center for the Performing Arts',
  openingDate: '2026-02-11', closingDate: '2026-02-21', creativeTeam: [],
};
const ST_ANNS = {
  id: 'kramerfauci-st-anns-off-broadway-2026', title: 'Kramer/Fauci', category: 'off-broadway',
  venue: "St. Ann's Warehouse", openingDate: '2026-10-04', closingDate: '2026-10-24',
  creativeTeam: [{ name: 'Daniel Fish', role: 'Director' }],
  priorRuns: [{ openingDate: '2026-02-11', closingDate: '2026-02-21', venue: 'NYU Skirball Center for the Performing Arts' }],
};

test('a show that declares the earlier entry on priorRuns is a return of it', () => {
  assert.equal(isReturnOfProduction(ST_ANNS, SKIRBALL), true);
});

test('the link is directional and needs a declared priorRuns', () => {
  assert.equal(isReturnOfProduction(SKIRBALL, ST_ANNS), false);
  assert.equal(isReturnOfProduction({ ...ST_ANNS, priorRuns: undefined }, SKIRBALL), false);
  assert.equal(isReturnOfProduction({ ...ST_ANNS, priorRuns: [] }, SKIRBALL), false);
});

test('same venue with openings a few weeks apart still matches (preview vs official date)', () => {
  const drift = { ...SKIRBALL, openingDate: '2026-02-28' };
  assert.equal(isReturnOfProduction(ST_ANNS, drift), true);
});

test('a priorRuns entry for a different venue and date does not link an unrelated earlier entry', () => {
  const other = { ...SKIRBALL, venue: 'The Public Theater', openingDate: '2024-05-01', closingDate: '2024-06-01' };
  assert.equal(isReturnOfProduction(ST_ANNS, other), false);
});

test('different category is never a return (rebuild does not compare across markets)', () => {
  assert.equal(isReturnOfProduction(ST_ANNS, { ...SKIRBALL, category: 'broadway' }), false);
});

test('an earlier entry that opened AFTER the declaring show is not its prior run', () => {
  assert.equal(isReturnOfProduction(ST_ANNS, { ...SKIRBALL, openingDate: '2026-10-05' }), false);
});

test('director guard: no guard on the earlier entry of a declared return (the Kramer/Fauci bug)', () => {
  const guard = buildMultiProdDirectorGuard([SKIRBALL, ST_ANNS]);
  assert.equal(guard[SKIRBALL.id], undefined);
});

test('director guard still protects a genuinely different later production', () => {
  const revival = {
    id: 'kramerfauci-revival-off-broadway-2031', title: 'Kramer/Fauci', category: 'off-broadway',
    venue: 'Other Theatre', openingDate: '2031-03-01',
    creativeTeam: [{ name: 'Someone Else', role: 'Director' }],
  };
  const guard = buildMultiProdDirectorGuard([SKIRBALL, revival]);
  assert.deepEqual([...guard[SKIRBALL.id]], [['someone else', { newerId: revival.id, newerStart: '2031-03-01' }]]);
});

test('director guard: a priorRuns pointing at some OTHER earlier run does not exempt this entry', () => {
  const unrelatedLater = {
    ...ST_ANNS,
    priorRuns: [{ openingDate: '2019-01-01', closingDate: '2019-02-01', venue: 'Somewhere Else' }],
  };
  const guard = buildMultiProdDirectorGuard([SKIRBALL, unrelatedLater]);
  assert.deepEqual([...guard[SKIRBALL.id]], [['daniel fish', { newerId: ST_ANNS.id, newerStart: (ST_ANNS.previewsStartDate || ST_ANNS.openingDate).slice(0, 10) }]]);
});

test('director guard: same director on both entries needs no guard either way', () => {
  const withDirector = { ...SKIRBALL, creativeTeam: [{ name: 'Daniel Fish', role: 'Director' }] };
  const noLink = { ...ST_ANNS, priorRuns: undefined };
  assert.equal(buildMultiProdDirectorGuard([withDirector, noLink])[SKIRBALL.id], undefined);
});

// BRO-5373: Dear England's 2023 transfer had no openingDate on file and was
// sorted last, so its director was treated as a newer production's.
test('director guard orders an entry with no openingDate by its other dates', () => {
  const transfer = { id: 'dear-england-west-end-2023', title: 'Dear England', category: 'west-end',
    venue: 'Prince Edward Theatre', openingDate: null, previewsStartDate: '2023-10-09', closingDate: '2024-01-13',
    creativeTeam: [{ name: 'Rupert Goold', role: 'Director' }] };
  const returnRun = { id: 'dear-england-west-end-2025', title: 'Dear England', category: 'west-end',
    venue: 'Olivier Theatre', openingDate: '2025-03-18', creativeTeam: [] };
  const guard = buildMultiProdDirectorGuard([transfer, returnRun]);
  assert.equal(guard[returnRun.id], undefined);
  assert.deepEqual([...guard[transfer.id] || []], []);
});

test('director guard maps a director to the earliest newer production that lists them', () => {
  const mid = { id: 'kf-2028', title: 'Kramer/Fauci', category: 'off-broadway', venue: 'A', openingDate: '2028-05-01',
    creativeTeam: [{ name: 'Pat Same', role: 'Director' }] };
  const late = { id: 'kf-2030', title: 'Kramer/Fauci', category: 'off-broadway', venue: 'B', openingDate: '2030-05-01',
    creativeTeam: [{ name: 'Pat Same', role: 'Director' }] };
  const guard = buildMultiProdDirectorGuard([late, SKIRBALL, mid]);
  assert.deepEqual(guard[SKIRBALL.id].get('pat same'), { newerId: 'kf-2028', newerStart: '2028-05-01' });
});

test('findPriorRunSiblings returns the earlier entry and ignores other titles', () => {
  const unrelated = { ...SKIRBALL, id: 'other-2026', title: 'Something Else' };
  const found = findPriorRunSiblings(ST_ANNS, [SKIRBALL, unrelated, ST_ANNS]);
  assert.deepEqual(found.map(f => f.sibling.id), [SKIRBALL.id]);
});

const review = (over) => ({
  showId: SKIRBALL.id, outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Juan A. Ramírez',
  url: 'https://www.nytimes.com/2026/02/12/theater/larry-kramer-anthony-fauci-daniel-fish-aids.html',
  publishDate: '2026-02-12', assignedScore: 69, ...over,
});

test('inherits in-window reviews of the earlier entry onto the returning entry', () => {
  const reviews = [review({}), review({ outletId: 'theatlantic', criticName: 'Talya Zax', url: 'https://theatlantic.com/x', publishDate: '2026-02-21' })];
  const { inherited, links } = inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]);
  assert.equal(inherited.length, 2);
  assert.ok(inherited.every(r => r.showId === ST_ANNS.id && r.inheritedFromShowId === SKIRBALL.id));
  assert.deepEqual(links, [{ newerId: ST_ANNS.id, olderId: SKIRBALL.id, count: 2 }]);
});

test('does not mutate the input reviews', () => {
  const reviews = [review({})];
  inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]);
  assert.equal(reviews[0].showId, SKIRBALL.id);
  assert.equal(reviews[0].inheritedFromShowId, undefined);
});

test('a review dated outside the prior-run window stays; an undated one of the closed earlier run carries (BRO-4874)', () => {
  const reviews = [
    review({ publishDate: '2026-10-05', url: 'https://x.test/late', outletId: 'late', criticName: 'Late' }),
    review({ publishDate: undefined, url: 'https://x.test/undated', outletId: 'undated', criticName: 'Undated' }),
  ];
  // Skirball closed 2026-02-21, before the St. Ann's return began, so its undated review belongs to that run.
  assert.deepEqual(inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]).inherited.map(r => r.outletId), ['undated']);
});

test('does not duplicate a review the returning entry already has (same URL)', () => {
  const reviews = [review({}), review({ showId: ST_ANNS.id, publishDate: '2026-10-05', criticName: 'Other Critic' })];
  assert.equal(inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]).inherited.length, 0);
});

test('does not duplicate the same outlet + critic already on the returning entry', () => {
  const reviews = [
    review({ criticName: 'Mark Rifkin', outletId: 'twiny', url: 'https://twi-ny.com/feb', publishDate: '2026-02-20' }),
    review({ showId: ST_ANNS.id, criticName: 'Mark Rifkin', outletId: 'twiny', url: 'https://twi-ny.com/sep', publishDate: '2026-09-24' }),
  ];
  assert.equal(inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]).inherited.length, 0);
});

test('a different critic at the same outlet is inherited (NYT Feb + NYT Oct both count)', () => {
  const reviews = [
    review({}),
    review({ showId: ST_ANNS.id, criticName: 'Helen Shaw', url: 'https://www.nytimes.com/2026/10/05/theater/kramer-fauci.html', publishDate: '2026-10-05' }),
  ];
  const { inherited } = inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]);
  assert.equal(inherited.length, 1);
  assert.equal(inherited[0].criticName, 'Juan A. Ramírez');
});

test('idempotent: feeding the output back in inherits nothing more', () => {
  const reviews = [review({})];
  const first = inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]);
  const again = inheritPriorRunReviews([...reviews, ...first.inherited], [SKIRBALL, ST_ANNS]);
  assert.equal(again.inherited.length, 0);
});

test('already-inherited reviews are never re-inherited down a chain', () => {
  const third = {
    ...ST_ANNS, id: 'kramerfauci-third-off-broadway-2027', openingDate: '2027-03-01', venue: 'Third Theatre',
    priorRuns: [{ openingDate: '2026-10-04', closingDate: '2026-10-24', venue: "St. Ann's Warehouse" }],
  };
  const inheritedOnStAnns = { ...review({}), showId: ST_ANNS.id, inheritedFromShowId: SKIRBALL.id, publishDate: '2026-10-10' };
  assert.equal(inheritPriorRunReviews([inheritedOnStAnns], [SKIRBALL, ST_ANNS, third]).inherited.length, 0);
});

test('canonicalizeUrl option is used for the duplicate check', () => {
  const reviews = [
    review({ url: 'https://x.test/a?utm=1' }),
    review({ showId: ST_ANNS.id, url: 'https://x.test/a', criticName: 'Other', outletId: 'other', publishDate: '2026-10-05' }),
  ];
  const canonicalizeUrl = u => String(u).split('?')[0];
  assert.equal(inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS], { canonicalizeUrl }).inherited.length, 0);
});

// collectCarriedFiles feeds the gap audit, which reads review-text FOLDERS.
const files = {
  [SKIRBALL.id]: [
    { _file: 'nyt.json', url: 'https://nyt.test/feb', publishDate: '2026-02-12' },
    { _file: 'late.json', url: 'https://x.test/late', publishDate: '2026-10-05' },
    { _file: 'undated.json', url: 'https://x.test/undated' },
    { _file: 'tm.json', url: 'https://tm.test/feb', publishDate: 'February 17th, 2026' },
    { _file: 'flagged.json', url: 'https://x.test/flagged', publishDate: '2026-02-13', wrongShow: true },
  ],
};
const deps = { loadFiles: (id) => files[id] || [], isCovered: (d) => !d.wrongShow };

test('collectCarriedFiles carries in-window includable files, tagged with their own entry', () => {
  const got = collectCarriedFiles(ST_ANNS, [SKIRBALL, ST_ANNS], deps);
  assert.deepEqual(got.map(d => d._file).sort(), ['nyt.json', 'tm.json', 'undated.json']);
  assert.ok(got.every(d => d._ctxShow.id === SKIRBALL.id && d._carriedFromShowId === SKIRBALL.id));
});

test('collectCarriedFiles judges includability against the entry that holds the file', () => {
  const seen = [];
  collectCarriedFiles(ST_ANNS, [SKIRBALL, ST_ANNS], { loadFiles: deps.loadFiles, isCovered: (d, s) => { seen.push(s.id); return true; } });
  assert.ok(seen.length > 0 && seen.every(id => id === SKIRBALL.id));
});

test('collectCarriedFiles is empty without a link, or without a shows list', () => {
  assert.deepEqual(collectCarriedFiles(SKIRBALL, [SKIRBALL, ST_ANNS], deps), []);
  assert.deepEqual(collectCarriedFiles(ST_ANNS, undefined, deps), []);
});

test('an explicit priorRuns id link wins over mismatched dates and category', () => {
  const linked = { ...ST_ANNS, priorRuns: [{ id: SKIRBALL.id, openingDate: '2019-01-01', venue: 'Elsewhere' }] };
  assert.equal(isReturnOfProduction(linked, SKIRBALL), true);
  assert.equal(isReturnOfProduction(linked, { ...SKIRBALL, category: 'broadway' }), true);
});

test('showId, productionId and bare-string links are recognized (isCrossLinked vocabulary)', () => {
  for (const run of [{ showId: SKIRBALL.id }, { productionId: SKIRBALL.id }, SKIRBALL.id]) {
    assert.equal(isReturnOfProduction({ ...ST_ANNS, priorRuns: [run] }, SKIRBALL), true);
  }
});

test('a run explicitly linked to ANOTHER entry is never heuristically matched to this one', () => {
  const other = { ...ST_ANNS, priorRuns: [{ id: 'some-other-entry-2025', openingDate: '2026-02-11', venue: SKIRBALL.venue }] };
  assert.equal(isReturnOfProduction(other, SKIRBALL), false);
});

test('a dateless id link inherits using the earlier entry\'s own run as the window', () => {
  const idOnly = { ...ST_ANNS, priorRuns: [{ id: SKIRBALL.id }] };
  const reviews = [review({}), review({ url: 'https://x.test/late', outletId: 'late', criticName: 'Late', publishDate: '2026-10-05' })];
  const { inherited } = inheritPriorRunReviews(reviews, [SKIRBALL, idOnly]);
  assert.deepEqual(inherited.map(r => r.outletId), ['nytimes']);
});

test('a bare-string link carries reviews from the earlier entry\'s own dates', () => {
  const bare = { ...ST_ANNS, priorRuns: [SKIRBALL.id] };
  assert.equal(inheritPriorRunReviews([review({})], [SKIRBALL, bare]).inherited.length, 1);
});

test('an explicit id link holds across different titles; a date/venue match still needs the same title', () => {
  const retitled = { ...SKIRBALL, title: 'Kramer and Fauci: Workshop' };
  const linked = { ...ST_ANNS, priorRuns: [{ id: SKIRBALL.id, openingDate: '2026-02-11' }] };
  assert.deepEqual(findPriorRunSiblings(linked, [retitled, linked]).map(f => f.sibling.id), [SKIRBALL.id]);
  const unlinked = { ...ST_ANNS, title: 'Something Else Entirely' };
  assert.deepEqual(findPriorRunSiblings(unlinked, [SKIRBALL, unlinked]), []);
});

test('each earlier entry contributes only reviews inside ITS OWN run window', () => {
  const second = { ...SKIRBALL, id: 'kramerfauci-second-off-broadway-2026', venue: 'Other Hall', openingDate: '2026-05-01', closingDate: '2026-05-20' };
  const both = { ...ST_ANNS, priorRuns: [...ST_ANNS.priorRuns, { openingDate: '2026-05-01', closingDate: '2026-05-20', venue: 'Other Hall' }] };
  // A review in the FIRST entry's folder dated inside the SECOND run's window is not that entry's.
  const stray = review({ url: 'https://x.test/stray', outletId: 'stray', criticName: 'Stray', publishDate: '2026-05-10' });
  assert.equal(inheritPriorRunReviews([stray], [SKIRBALL, second, both]).inherited.length, 0);
});

test('chains do not propagate: a third run that names only the second gets nothing from the first', () => {
  const second = { ...ST_ANNS, id: 'kramerfauci-second-off-broadway-2026', openingDate: '2026-10-04' };
  const third = {
    ...ST_ANNS, id: 'kramerfauci-third-off-broadway-2027', openingDate: '2027-03-01', venue: 'Third Hall',
    priorRuns: [{ id: second.id, openingDate: '2026-10-04', closingDate: '2026-10-24' }],
  };
  const reviews = [review({}), { ...review({}), showId: second.id, inheritedFromShowId: SKIRBALL.id, publishDate: '2026-10-10' }];
  assert.equal(inheritPriorRunReviews(reviews, [SKIRBALL, second, third]).inherited.length, 0);
});

test('an unnamed and a named critic at the same outlet are different pairs and both carry', () => {
  const reviews = [
    review({ criticName: 'Jesse Green' }),
    review({ showId: ST_ANNS.id, criticName: undefined, url: 'https://www.nytimes.com/2026/10/05/theater/kramer-fauci.html', publishDate: '2026-10-05' }),
  ];
  assert.equal(inheritPriorRunReviews(reviews, [SKIRBALL, ST_ANNS]).inherited.length, 1);
});

test('inheritReviews:false on a priorRuns entry opts out of carrying reviews but keeps the link', () => {
  const optOut = { ...ST_ANNS, priorRuns: [{ ...ST_ANNS.priorRuns[0], inheritReviews: false }] };
  assert.equal(isReturnOfProduction(optOut, SKIRBALL), true); // director-guard exemption stays
  assert.equal(buildMultiProdDirectorGuard([SKIRBALL, optOut])[SKIRBALL.id], undefined);
  assert.equal(inheritPriorRunReviews([review({})], [SKIRBALL, optOut]).inherited.length, 0);
  assert.deepEqual(collectCarriedFiles(optOut, [SKIRBALL, optOut], deps), []);
});

test('carried files vouch for their own URL only (never the rest of their host)', () => {
  const got = collectCarriedFiles(ST_ANNS, [SKIRBALL, ST_ANNS], deps);
  assert.ok(got.length > 0 && got.every(d => d._exactMatchOnly === true));
});

// BRO-5333: real shapes. The 2026 Adelphi return opts out of the 2025 run's
// reviews and the 2025 run has its own entry, so its window no longer exempts
// a 2025-dated review from the pre-opening guard. A run with no entry of its
// own stays exempt; a run that carries reviews stays exempt.
const { preWindowExemptPriorRuns } = require('./prior-run-sibling');
const SPIES_2025 = {
  id: 'the-comedy-about-spies-west-end-2025', title: 'The Comedy About Spies', category: 'west-end',
  venue: 'Noël Coward Theatre', previewsStartDate: '2025-04-14', openingDate: '2025-05-06', closingDate: '2025-09-05',
};
const SPIES_RUN = { openingDate: '2025-04-14', closingDate: '2025-08-03', venue: 'Noël Coward Theatre', inheritReviews: false };
const SPIES_2026 = {
  id: 'the-comedy-about-spies-west-end-2026', title: 'The Comedy About Spies', category: 'west-end',
  venue: 'Adelphi Theatre', previewsStartDate: '2026-08-01', openingDate: '2026-08-06', closingDate: '2026-09-26',
  priorRuns: [SPIES_RUN],
};

test('BRO-5333: an opted-out prior run with its own entry no longer exempts the pre-opening guard', () => {
  assert.deepEqual(preWindowExemptPriorRuns(SPIES_2026, [SPIES_2025, SPIES_2026]), []);
});

test('BRO-5333: an opted-out run with no entry of its own stays exempt', () => {
  assert.deepEqual(preWindowExemptPriorRuns(SPIES_2026, [SPIES_2026]), [SPIES_RUN]);
});

test('BRO-5333: a carried run, or no priorRuns at all, is unchanged', () => {
  const carried = { ...SPIES_2026, priorRuns: [{ ...SPIES_RUN, inheritReviews: undefined }] };
  assert.deepEqual(preWindowExemptPriorRuns(carried, [SPIES_2025, carried]), carried.priorRuns);
  assert.equal(preWindowExemptPriorRuns(SPIES_2025, [SPIES_2025]), undefined);
  assert.equal(preWindowExemptPriorRuns(null, []), undefined);
});

// BRO-5705: files a sibling holds but does not carry are "housed", so the gap audit skips them.
const OPTED_OUT = { ...ST_ANNS, priorRuns: [{ ...ST_ANNS.priorRuns[0], inheritReviews: false }] };

test('collectHousedSiblingFiles returns in-window covered files of an opted-out sibling', () => {
  assert.deepEqual(collectCarriedFiles(OPTED_OUT, [SKIRBALL, OPTED_OUT], deps), []);
  const got = collectHousedSiblingFiles(OPTED_OUT, [SKIRBALL, OPTED_OUT], deps);
  assert.deepEqual(got.map(d => d._file).sort(), ['nyt.json', 'tm.json', 'undated.json']); // SKIRBALL closed before OPTED_OUT opened
  assert.ok(got.every(d => d._housedOnShowId === SKIRBALL.id));
});

test('collectHousedSiblingFiles is empty when the sibling is carried (no double-report) or unlinked', () => {
  assert.deepEqual(collectHousedSiblingFiles(ST_ANNS, [SKIRBALL, ST_ANNS], deps), []);
  assert.deepEqual(collectHousedSiblingFiles(SKIRBALL, [SKIRBALL, ST_ANNS], deps), []);
  assert.deepEqual(collectHousedSiblingFiles(OPTED_OUT, undefined, deps), []);
});

test('urlNamesPriorRunVenue: slug naming the earlier house and not this one', () => {
  const nc = { venue: 'Noël Coward Theatre', priorRuns: [{ venue: 'Bridge Theatre', openingDate: '2025-12-11' }] };
  assert.equal(urlNamesPriorRunVenue('https://x.uk/article/review-into-the-woods-at-bridge-theatre', nc), true);
  assert.equal(urlNamesPriorRunVenue('https://x.uk/review-into-the-woods-noel-coward-theatre', nc), false);
  assert.equal(urlNamesPriorRunVenue('https://x.uk/review-into-the-woods-bridge-theatre-then-noel-coward-theatre', nc), false);
  assert.equal(urlNamesPriorRunVenue('https://x.uk/the-bridge-review', nc), false);
  assert.equal(urlNamesPriorRunVenue('https://bridge-theatre.uk/review-into-the-woods', nc), false);
  assert.equal(urlNamesPriorRunVenue('https://x.uk/at-bridge-theatre', { venue: 'Y', priorRuns: [] }), false);
  assert.equal(urlNamesPriorRunVenue('https://x.uk/into-the-woods-transfers-from-bridge-theatre', nc), false);
  assert.equal(urlNamesPriorRunVenue('https://x.uk/review-bridge-theatre-no%C3%ABl-coward', nc), false);
  assert.equal(urlNamesPriorRunVenue('https://x.uk/review-bridge-theatre-noel-coward', nc), false);
});

test('collectHousedSiblingFiles skips undated files of a sibling still running when this run starts', () => {
  const open = { ...SKIRBALL, closingDate: undefined };
  const got = collectHousedSiblingFiles(OPTED_OUT, [open, OPTED_OUT], deps);
  assert.ok(!got.some(d => d._file === 'undated.json'));
});

test('urlDatedInPriorRun: path date inside the earlier run and before this run starts', () => {
  const nc = { openingDate: '2026-10-07', previewsStartDate: '2026-09-22', priorRuns: [{ venue: 'Bridge Theatre', openingDate: '2025-12-11', closingDate: '2026-05-30' }] };
  assert.equal(urlDatedInPriorRun('https://b.wordpress.com/2026/03/29/review-into-the-woods-london/', nc), true);
  assert.equal(urlDatedInPriorRun('https://x.com/2025/12/review/', nc), true);
  assert.equal(urlDatedInPriorRun('https://x.com/2026/10/08/review/', nc), false); // this run
  assert.equal(urlDatedInPriorRun('https://x.com/2026/09/30/review/', nc), false); // after run start (previews)
  assert.equal(urlDatedInPriorRun('https://x.com/review-into-the-woods/', nc), false); // undated fails open
  assert.equal(urlDatedInPriorRun('https://x.com/2026/03/29/r/', { ...nc, priorRuns: [] }), false);
});

// BRO-5489: two unrelated productions sharing a title in one market (Southwark
// musical Aug-Oct 2026, Rose Kingston play from Oct 13 2026). No priorRuns link.
const { collectSameTitleProductionFiles } = require('./prior-run-sibling');
const SOUTHWARK = { id: 'jane-eyre-off-west-end-2026', title: 'Jane Eyre', category: 'off-west-end',
  venue: 'Southwark Playhouse Elephant', previewsStartDate: '2026-08-28', openingDate: '2026-09-08', closingDate: '2026-10-24' };
const KINGSTON = { id: 'jane-eyre-rose-kingston-off-west-end-2026', title: 'Jane Eyre', category: 'off-west-end',
  venue: 'Rose Theatre Kingston', previewsStartDate: '2026-10-13', openingDate: '2026-10-15', closingDate: '2026-10-24' };
const sameTitleFiles = {
  [SOUTHWARK.id]: [
    { _file: 'aysp.json', url: 'https://ayoungishperspective.co.uk/2026/09/11/review-jane-eyre/', publishDate: '2026-09-11' },
    { _file: 'late.json', url: 'https://x.uk/kingston-review', publishDate: '2026-10-16' },
    { _file: 'undated.json', url: 'https://x.uk/undated' },
    { _file: 'flagged.json', url: 'https://x.uk/flagged', publishDate: '2026-09-10', wrongShow: true },
  ],
};
const sameTitleDeps = { loadFiles: id => sameTitleFiles[id] || [], isCovered: d => !d.wrongShow };

test('collectSameTitleProductionFiles: earlier same-title production holds its own dated reviews', () => {
  const got = collectSameTitleProductionFiles(KINGSTON, [SOUTHWARK, KINGSTON], sameTitleDeps);
  assert.deepEqual(got.map(d => d._file), ['aysp.json']);
  assert.equal(got[0]._housedOnShowId, SOUTHWARK.id);
});

test('collectSameTitleProductionFiles: never for the earlier show, another title, or no dates', () => {
  assert.deepEqual(collectSameTitleProductionFiles(SOUTHWARK, [SOUTHWARK, KINGSTON], sameTitleDeps), []);
  assert.deepEqual(collectSameTitleProductionFiles({ ...KINGSTON, title: 'Wuthering Heights' }, [SOUTHWARK, KINGSTON], sameTitleDeps), []);
  assert.deepEqual(collectSameTitleProductionFiles({ ...KINGSTON, previewsStartDate: undefined, openingDate: undefined }, [SOUTHWARK, KINGSTON], sameTitleDeps), []);
  assert.deepEqual(collectSameTitleProductionFiles(KINGSTON, undefined, sameTitleDeps), []);
});

test("collectSameTitleProductionFiles: a company possessive title is the same play (BRO-6716 Bedlam's Othello)", () => {
  const BEDLAM = { id: 'bedlams-othello-off-broadway-2026', title: "Bedlam's Othello", category: 'off-broadway',
    venue: 'West End Theatre', openingDate: '2026-05-03', closingDate: '2026-05-31' };
  const DC = { id: 'othello-regional-2026', title: 'Othello', category: 'regional', market: 'regional', city: 'washington-dc',
    venue: 'Sidney Harman Hall, Washington, DC', openingDate: '2026-05-29', closingDate: '2026-06-28' };
  const files = { [BEDLAM.id]: [{ _file: 'nysr.json', url: 'https://nystagereview.com/2026/05/07/othello-bedlams-four-actor-version-a-palpable-hit/', publishDate: '2026-05-07' }] };
  const deps = { loadFiles: id => files[id] || [], isCovered: () => true };
  const BWAY = { id: 'othello-2025', title: 'Othello', category: 'broadway', venue: 'Ethel Barrymore Theatre', openingDate: '2025-03-23', closingDate: '2025-06-08' };
  const got = collectSameTitleProductionFiles(DC, [BEDLAM, DC, BWAY], deps);
  assert.deepEqual(got.map(d => d._housedOnShowId), [BEDLAM.id]);
  // "Journey's End" is not a show called "End": the rest must be a title two productions carry.
  assert.deepEqual(collectSameTitleProductionFiles(DC, [BEDLAM, DC], deps), []);
  // A different play after the possessive is still a different title.
  assert.deepEqual(collectSameTitleProductionFiles(DC, [{ ...BEDLAM, title: "Bedlam's Hamlet" }, DC, BWAY], deps), []);
  // A contraction is not a company possessive: "Let's Love" is not "Love".
  assert.deepEqual(collectSameTitleProductionFiles({ ...DC, title: 'Love' }, [{ ...BEDLAM, title: "Let's Love" }, { ...DC, title: 'Love' }, { ...BWAY, title: 'Love' }], deps), []);
  // BRO-8982: how's / when's / why's / one's / everyone's are contractions too ("One's Company" is not "Company").
  for (const lead of ["How's", "When's", "Why's", "One's", "Everyone's", "One’s"]) {
    const rest = 'Company';
    assert.deepEqual(collectSameTitleProductionFiles({ ...DC, title: rest }, [{ ...BEDLAM, title: `${lead} ${rest}` }, { ...DC, title: rest }, { ...BWAY, title: rest }], deps), [], lead);
  }
  // A real company possessive with the same rest still strips (the control for the loop above).
  assert.deepEqual(collectSameTitleProductionFiles({ ...DC, title: 'Company' }, [{ ...BEDLAM, title: "Bedlam's Company" }, { ...DC, title: 'Company' }, { ...BWAY, title: 'Company' }], deps).map(d => d._housedOnShowId), [BEDLAM.id]);
});

test('collectSameTitleProductionFiles: a review dated after the earlier run closed does not match', () => {
  const closedEarly = { ...SOUTHWARK, closingDate: '2026-09-10' };
  assert.deepEqual(collectSameTitleProductionFiles(KINGSTON, [closedEarly, KINGSTON], sameTitleDeps), []);
});

test('collectSameTitleProductionFiles: date boundaries and an earlier show with no start date', () => {
  const files = {
    [SOUTHWARK.id]: [
      { _file: 'onstart.json', url: 'https://x.uk/onstart', publishDate: '2026-10-13' },
      { _file: 'before.json', url: 'https://x.uk/before', publishDate: '2026-08-01' },
      { _file: 'ok.json', url: 'https://x.uk/ok', publishDate: '2026-10-12' },
    ],
  };
  const deps = { loadFiles: id => files[id] || [], isCovered: () => true };
  assert.deepEqual(collectSameTitleProductionFiles(KINGSTON, [SOUTHWARK, KINGSTON], deps).map(d => d._file), ['ok.json']);
  const noStart = { ...SOUTHWARK, previewsStartDate: undefined, openingDate: undefined };
  assert.deepEqual(collectSameTitleProductionFiles(KINGSTON, [noStart, KINGSTON], deps), []);
});

// BRO-6716: Lost in Del Valle (SoHo Playhouse Feb-May 2026) and its September return.
test('collectSameTitleProductionFiles: a later production that started after this one closed holds its own reviews', () => {
  const ORIG = { id: 'lost-in-del-valle-off-broadway-2026', title: 'Lost in Del Valle', category: 'off-broadway',
    previewsStartDate: '2026-02-23', openingDate: '2026-04-11', closingDate: '2026-05-03' };
  const RET = { id: 'lost-in-del-valle-return-off-broadway-2026', title: 'Lost in Del Valle', category: 'off-broadway',
    previewsStartDate: '2026-09-14', openingDate: '2026-09-23', closingDate: '2026-10-16' };
  const files = { [RET.id]: [
    { _file: 'nytg.json', url: 'https://x.com/nytg', publishDate: '2026-09-23' },
    { _file: 'early.json', url: 'https://x.com/early', publishDate: '2026-04-12' },
    { _file: 'undated.json', url: 'https://x.com/undated' },
  ] };
  const deps = { loadFiles: id => files[id] || [], isCovered: () => true };
  const got = collectSameTitleProductionFiles(ORIG, [ORIG, RET], deps);
  assert.deepEqual(got.map(d => d._file), ['nytg.json']);
  assert.equal(got[0]._housedOnShowId, RET.id);
  // This run still open, or no closing date: the later run might overlap, so nothing.
  assert.deepEqual(collectSameTitleProductionFiles({ ...ORIG, closingDate: undefined }, [ORIG, RET], deps), []);
  assert.deepEqual(collectSameTitleProductionFiles({ ...ORIG, closingDate: '2026-09-20' }, [ORIG, RET], deps), []);
});

test('collectSameTitleProductionFiles: later-run boundaries, category and three productions', () => {
  const ORIG = { id: 'x-off-broadway-2026', title: 'X', category: 'off-broadway',
    previewsStartDate: '2026-02-01', openingDate: '2026-02-10', closingDate: '2026-05-01' };
  const RET = { id: 'x-return-off-broadway-2026', title: 'X', category: 'off-broadway', previewsStartDate: '2026-09-01' };
  const files = {
    [RET.id]: [{ _file: 'in.json', url: 'https://x.com/in', publishDate: '2026-09-05' }],
    'x-tour-2026': [{ _file: 'tour.json', url: 'https://x.com/tour', publishDate: '2026-09-05' }],
    'x-off-broadway-2025': [{ _file: 'old.json', url: 'https://x.com/old', publishDate: '2025-06-02' }],
  };
  const deps = { loadFiles: id => files[id] || [], isCovered: () => true };
  // Open-ended later run: matches, tagged _laterRun.
  const got = collectSameTitleProductionFiles(ORIG, [ORIG, RET], deps);
  assert.deepEqual(got.map(d => [d._file, d._laterRun]), [['in.json', true]]);
  // Later run starting exactly on this run's closing date: nothing.
  assert.deepEqual(collectSameTitleProductionFiles(ORIG, [ORIG, { ...RET, previewsStartDate: '2026-05-01' }], deps), []);
  // Later run closed before the file date: excluded.
  assert.deepEqual(collectSameTitleProductionFiles(ORIG, [ORIG, { ...RET, closingDate: '2026-09-03' }], deps), []);
  // A tour of the same title: not this run's return, unless it links this run.
  const TOUR = { id: 'x-tour-2026', title: 'X', category: 'tour', previewsStartDate: '2026-09-01' };
  assert.deepEqual(collectSameTitleProductionFiles(ORIG, [ORIG, TOUR], deps), []);
  assert.deepEqual(collectSameTitleProductionFiles(ORIG, [ORIG, { ...TOUR, priorRuns: [{ id: ORIG.id }] }], deps).map(d => d._file), ['tour.json']);
  // Earlier, current and later together: both directions, earlier untagged.
  const OLD = { id: 'x-off-broadway-2025', title: 'X', category: 'off-broadway', previewsStartDate: '2025-06-01', closingDate: '2025-07-01' };
  const both = collectSameTitleProductionFiles(ORIG, [OLD, ORIG, RET], deps);
  assert.deepEqual(both.map(d => [d._file, !!d._laterRun]).sort(), [['in.json', true], ['old.json', false]]);
});

// BRO-6811 / owner decision BRO-6767 (2026-11-01): an opera's earlier staging is a separate
// past-run entry. A priorRuns link with no flag used to carry its reviews onto the revival.
test('BRO-6811: an opera link flagged inheritReviews:false does not carry; unflagged links still do (flag is written by add-show)', async () => {
  const lib = (await import('node:module')).createRequire(import.meta.url)('./prior-run-sibling.js');
  const old = { id: 'tosca-off-broadway-2017', title: 'Tosca', category: 'off-broadway', type: 'opera', openingDate: '2017-12-31', closingDate: '2018-05-01' };
  const mk = (extra, type = 'opera') => ({ id: 'tosca-off-broadway-2026', title: 'Tosca', category: 'off-broadway', type, openingDate: '2026-11-01',
    priorRuns: [{ id: old.id, openingDate: old.openingDate, closingDate: old.closingDate, ...extra }] });
  const reviews = [{ showId: old.id, outletId: 'nytimes', criticName: 'Anthony Tommasini', url: 'https://nytimes.com/a', publishDate: '2018-01-01' }];
  const carried = (show) => lib.inheritPriorRunReviews(reviews, [old, show]).inherited.length;
  assert.equal(carried(mk({})), 1, 'unflagged link keeps the long-standing default; add-show stamps the flag on opera links');
  assert.equal(carried(mk({ inheritReviews: false })), 0);
  assert.equal(carried(mk({ inheritReviews: true })), 1, 'explicit true still carries');
  assert.equal(carried(mk({}, 'play')), 1, 'non-opera transfers are unchanged');
  assert.equal(lib.linkCarriesReviews({ type: 'opera' }, { inheritReviews: false }), false);
  assert.equal(lib.linkCarriesReviews({ type: 'play' }, {}), true);
  assert.equal((lib.preWindowExemptPriorRuns(mk({ inheritReviews: false }), [old, mk({ inheritReviews: false })]) || []).length, 0);
});

test('BRO-6811: operaLinksMissingFlag lists unflagged opera links, id-less windows included', () => {
  const lib = createRequire(import.meta.url)('./prior-run-sibling.js');
  const shows = [
    { id: 'a', type: 'opera', priorRuns: [{ id: 'a-old' }, { id: 'a-older', inheritReviews: false }, { openingDate: '2000-01-01' }] },
    { id: 'b', type: 'play', priorRuns: [{ id: 'b-old' }] },
  ];
  assert.deepEqual(lib.operaLinksMissingFlag(shows), [{ showId: 'a', runId: 'a-old' }, { showId: 'a', runId: null }]);
});

// BRO-6716: a UK regional earlier production is in the London pool (getMarketPool('regional') is 'nyc').
test('collectSameTitleProductionFiles: UK regional earlier run (Leeds Fences) holds its reviews for the London run', () => {
  const { showMarketPool } = require('./prior-run-sibling');
  const LEEDS = { id: 'fences-leeds-regional-2026', title: 'Fences', category: 'regional', venue: 'Leeds Playhouse, Leeds',
    openingDate: '2026-09-17', closingDate: null };
  const LYRIC = { id: 'fences-off-west-end-2026', title: 'Fences', category: 'off-west-end', venue: 'Lyric Hammersmith',
    openingDate: '2026-10-09', closingDate: '2026-10-31' };
  const files = { [LEEDS.id]: [{ _file: 'guardian--catherine-love.json',
    url: 'https://www.theguardian.com/stage/2026/sep/17/fences-review-leeds-playhouse-august-wilson', publishDate: '2026-09-17' }] };
  const deps = { loadFiles: id => files[id] || [], isCovered: () => true };
  assert.equal(showMarketPool(LEEDS), 'london');
  assert.deepEqual(collectSameTitleProductionFiles(LYRIC, [LEEDS, LYRIC], deps).map(d => d._housedOnShowId), [LEEDS.id]);
  // A US regional of the same title stays out of the London pool, so it is never this run's
  // same-market sibling; its files dated before the Lyric run still count as another market's
  // own run (BRO-6716 cross-market rule), tagged _otherMarket so the row reads that way.
  const CHICAGO = { ...LEEDS, id: 'fences-regional-2026', venue: 'Theater Wit, Chicago, IL' };
  assert.equal(showMarketPool(CHICAGO), 'nyc');
  assert.equal(collectSameTitleProductionFiles(LYRIC, [LEEDS, LYRIC], deps)[0]._otherMarket, undefined);
  assert.equal(collectSameTitleProductionFiles(LYRIC, [CHICAGO, LYRIC], { ...deps, loadFiles: () => files[LEEDS.id] })[0]._otherMarket, true);
});

// BRO-5489: Othello (Bedlam)'s Nov 2026 encore never linked to its May 2026 entry because
// the titles read "Othello (Bedlam)" vs "Bedlam's Othello"; the May reviews sat as an
// unclosable review gap. Same words, any order, punctuation ignored, still needs date+venue.
const BEDLAM_MAY = {
  id: 'bedlams-othello-off-broadway-2026', title: "Bedlam's Othello", category: 'off-broadway',
  venue: 'West End Theatre', openingDate: '2026-05-03', closingDate: '2026-05-31',
};
const BEDLAM_NOV = {
  id: 'othello-bedlam-off-broadway-2026', title: 'Othello (Bedlam)', category: 'off-broadway',
  venue: 'West End Theatre', openingDate: '2026-11-07', closingDate: '2026-11-29',
  priorRuns: [{ openingDate: '2026-05-10', closingDate: '2026-05-31', venue: 'West End Theatre' }],
};
test('findPriorRunSiblings links a returning show whose title only reorders the same words (BRO-5489)', () => {
  const found = findPriorRunSiblings(BEDLAM_NOV, [BEDLAM_MAY, BEDLAM_NOV]);
  assert.deepEqual(found.map((f) => f.sibling.id), [BEDLAM_MAY.id]);
});
test('findPriorRunSiblings links punctuation-only title differences (My Son’s A Queer, BRO-5489)', () => {
  const older = { id: 'q-2023', title: "My Son's a Queer but What Can You Do", category: 'west-end', venue: 'Ambassadors Theatre', openingDate: '2023-01-25', closingDate: '2023-04-01' };
  const newer = { id: 'q-2026', title: 'My Son’s A Queer (But What Can You Do?)', category: 'west-end', venue: 'Apollo Theatre', openingDate: '2026-09-17',
    priorRuns: [{ openingDate: '2023-01-25', closingDate: '2023-04-01', venue: 'Ambassadors Theatre' }] };
  assert.deepEqual(findPriorRunSiblings(newer, [older, newer]).map((f) => f.sibling.id), ['q-2023']);
});
test('findPriorRunSiblings still ignores a different show at the same venue and date (BRO-5489 guard)', () => {
  const butterfly = { id: 'mb-2024', title: 'Madama Butterfly', category: 'off-broadway', venue: 'West End Theatre', openingDate: '2026-05-03', closingDate: '2026-05-31' };
  assert.deepEqual(findPriorRunSiblings(BEDLAM_NOV, [butterfly, BEDLAM_NOV]), []);
});
test('carry window reaches back to the earlier entry’s own opening when priorRuns starts later (BRO-5489)', () => {
  const [link] = findPriorRunSiblings(BEDLAM_NOV, [BEDLAM_MAY, BEDLAM_NOV]);
  assert.equal(link.window.openingDate, '2026-05-03');
  const reviews = [
    { showId: BEDLAM_MAY.id, url: 'https://x.test/a', outletId: 'theatermania', criticName: 'P H', publishDate: '2026-05-03' },
    { showId: BEDLAM_MAY.id, url: 'https://x.test/b', outletId: 'nytimes', criticName: 'H S', publishDate: '2026-05-06' },
    { showId: BEDLAM_MAY.id, url: 'https://x.test/c', outletId: 'late', criticName: 'L', publishDate: '2026-04-20' },
  ];
  const { inherited } = inheritPriorRunReviews(reviews, [BEDLAM_MAY, BEDLAM_NOV]);
  assert.deepEqual(inherited.map((r) => r.outletId).sort(), ['nytimes', 'theatermania']);
});
test('an explicit id link never widens its window (multi-run entry guard, BRO-5489)', () => {
  const multi = { id: 'multi-2019', title: 'Show', category: 'west-end', venue: 'V', openingDate: '2019-01-01', closingDate: '2023-12-31' };
  const newer = { id: 'multi-2026', title: 'Show', category: 'west-end', venue: 'V', openingDate: '2026-01-01',
    priorRuns: [{ id: 'multi-2019', openingDate: '2023-06-01', closingDate: '2023-12-31', venue: 'V' }] };
  const [link] = findPriorRunSiblings(newer, [multi, newer]);
  assert.equal(link.window.openingDate, '2023-06-01');
});

// BRO-6716: another market's same-title production holds only its own run's reviews.
test('collectSameTitleProductionFiles: an earlier run in another market holds its reviews dated before this run (RSC As You Like It vs Carlsbad)', () => {
  const NY = { ...KINGSTON, id: 'jane-eyre-off-broadway-2026', category: 'off-broadway', venue: 'The Public Theater' };
  const got = collectSameTitleProductionFiles(NY, [SOUTHWARK, NY], sameTitleDeps);
  assert.deepEqual(got.map(d => d._file), ['aysp.json']);
  assert.equal(got[0]._otherMarket, true);
  assert.equal(got[0]._laterRun, undefined);
  const RSC = { id: 'all-male-as-you-like-it-regional-2026', title: 'As You Like It', category: 'regional',
    venue: 'Royal Shakespeare Theatre, Stratford-upon-Avon', previewsStartDate: '2026-09-26', openingDate: '2026-10-06', closingDate: '2026-11-07' };
  const CARLSBAD = { id: 'as-you-like-it-regional-2026', title: 'As You Like It', category: 'regional',
    venue: 'New Village Arts, Carlsbad, CA', openingDate: '2026-10-24', closingDate: '2026-11-29' };
  const deps = { loadFiles: id => id === RSC.id ? [
    { _file: 'guardian.json', url: 'https://www.theguardian.com/stage/2026/oct/07/as-you-like-it-review-rsc', publishDate: '2026-10-07' },
    { _file: 'late.json', url: 'https://x.uk/late', publishDate: '2026-10-30' },
  ] : [], isCovered: () => true };
  assert.deepEqual(collectSameTitleProductionFiles(CARLSBAD, [RSC, CARLSBAD], deps).map(d => d._file), ['guardian.json']);
});

test('collectSameTitleProductionFiles: a concurrent run in another market holds reviews dated inside its own run (Triumph, Almeida vs Public)', () => {
  const PUBLIC = { id: 'triumph-off-broadway-2026', title: 'Triumph', category: 'off-broadway', venue: 'The Public Theater',
    previewsStartDate: '2026-10-08', openingDate: '2026-10-08', closingDate: '2026-10-18' };
  const ALMEIDA = { id: 'triumph-off-west-end-2026', title: 'Triumph', category: 'off-west-end', venue: 'Almeida Theatre',
    previewsStartDate: '2026-10-16', openingDate: '2026-10-18', closingDate: '2026-10-23' };
  const files = { [ALMEIDA.id]: [
    { _file: 'standard.json', url: 'https://www.standard.co.uk/culture/theatre/triumph-review-b1301404.html', publishDate: '2026-10-19' },
    { _file: 'before.json', url: 'https://x.uk/before', publishDate: '2026-10-10' },
    { _file: 'after.json', url: 'https://x.uk/after', publishDate: '2026-11-02' },
    { _file: 'flagged.json', url: 'https://x.uk/flagged', publishDate: '2026-10-19', wrongShow: true },
  ] };
  const deps = { loadFiles: id => files[id] || [], isCovered: d => !d.wrongShow };
  const got = collectSameTitleProductionFiles(PUBLIC, [PUBLIC, ALMEIDA], deps);
  assert.deepEqual(got.map(d => d._file), ['standard.json']);
  assert.equal(got[0]._otherMarket, true);
  // Same market and concurrent: never (two US regional Christmas Carols can overlap and get confused).
  const SAME = { ...ALMEIDA, id: 'triumph-two-off-broadway-2026', category: 'off-broadway', venue: 'HERE Arts Center' };
  files[SAME.id] = files[ALMEIDA.id];
  assert.deepEqual(collectSameTitleProductionFiles(PUBLIC, [PUBLIC, SAME], deps), []);
  // An open-ended concurrent run (no closing date) is unbounded: never.
  assert.deepEqual(collectSameTitleProductionFiles(PUBLIC, [PUBLIC, { ...ALMEIDA, closingDate: undefined }], deps), []);
});
