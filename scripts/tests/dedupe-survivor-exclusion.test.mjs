// LIVE-DATA-LANE: reads data/shows.json (read by the test); data/critic-registry.json (untracked core data); data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * dedupe-survivor-exclusion.test.mjs — BRO-5901.
 *
 * rebuild-all-reviews.js let the first copy of a review win dedup, then ran
 * more gates (tour/film contamination, skippedNoScore) on the winner. When the
 * winner died at one of those, the loser had already been skipped and nothing
 * re-promoted it, so the review vanished. Live case, paranormal-activity-2026
 * (2026-08-26): an unscored chicagotribune--chris-jones.json re-ingest shielded
 * the scored nydailynews--chris-jones.json (syndication secondary), then hit
 * skippedNoScore. Rebuild shipped zero Chris Jones reviews.
 *
 * Requires the REAL scripts/lib/dedup-survivor.js and review-guards.js
 * (CLAUDE.md rule 15) and runs the real rebuild on a fixture show dir.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const {
  createClaimLedger, orderAfterDependencies, primaryFilesFor, unknownOutletShadowTargets,
  syndicationShieldDecision, shadowShieldDecision, copyOriginals, originalIsGone, originalsToWaitFor, orderWithCopies,
} = require('../lib/dedup-survivor.js');
const { explainExclusion, hasIncludableSyndicationPrimary } = require('../lib/review-guards.js');

const SHOW = 'paranormal-activity-2026';
const body = (n) => Array.from({ length: n }, (_, i) =>
  `The haunted house at the August Wilson Theatre keeps finding new ways to unsettle its audience, and paragraph ${i} of this review of Paranormal Activity on Broadway describes how the stagecraft builds dread.`).join('\n\n');
const base = { showId: SHOW, criticName: 'Chris Jones', publishDate: '2026-08-25', source: 'web-search' };
const NYDN = {
  ...base, outlet: 'New York Daily News', outletId: 'nydailynews',
  url: 'https://www.nydailynews.com/2026/08/25/review-paranormal-activity-broadway/',
  fullText: body(18), assignedScore: 86, llmScore: { score: 86, confidence: 'high' },
};
const TRIB = {
  ...base, outlet: 'Chicago Tribune', outletId: 'chicagotribune',
  url: 'https://www.chicagotribune.com/2026/08/25/review-paranormal-activity-broadway/',
  fullText: body(21),
};

function mkTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro5901-'));
  const dir = path.join(root, 'review-texts', SHOW);
  fs.mkdirSync(dir, { recursive: true });
  for (const [n, d] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), JSON.stringify(d, null, 2));
  return { root, texts: path.join(root, 'review-texts'), dir };
}

// ---- ledger ---------------------------------------------------------------

test('ledger: an armed file that is not emitted gives every claim back', () => {
  const keys = new Set(['old']);
  const urls = new Map([['k', 'prev']]);
  const l = createClaimLedger();
  l.begin();
  l.addClaim(keys, 'new');
  l.addClaim(keys, 'old'); // already present: not this file's claim
  l.setClaim(urls, 'k', 'mine'); // swap-to-default style overwrite
  l.setClaim(urls, 'fresh', 'mine');
  l.arm();
  assert.equal(l.rollback(), 3);
  assert.deepEqual([...keys], ['old']);
  assert.deepEqual([...urls], [['k', 'prev']]);
});

test('ledger: a file dropped BY dedup (never armed) keeps its claims, as before', () => {
  const keys = new Set();
  const l = createClaimLedger();
  l.begin();
  l.addClaim(keys, 'a');
  assert.equal(l.rollback(), null);
  assert.ok(keys.has('a'));
});

test('ledger: an emitted file keeps its claims', () => {
  const keys = new Set();
  const l = createClaimLedger();
  l.begin(); l.addClaim(keys, 'a'); l.arm(); l.commit();
  assert.equal(l.rollback(), null);
  assert.ok(keys.has('a'));
});

// ---- ordering and shields ------------------------------------------------

test('order: a scored secondary sorted ahead of an unscored primary moves after it', () => {
  const meta = {
    'nydailynews--chris-jones.json': { criticName: 'Chris Jones', outletKey: 'nydailynews' },
    'chicagotribune--chris-jones.json': { criticName: 'Chris Jones', outletKey: 'chicagotribune' },
    'nytimes--jesse-green.json': { criticName: 'Jesse Green', outletKey: 'nytimes' },
  };
  const sorted = ['nydailynews--chris-jones.json', 'nytimes--jesse-green.json', 'chicagotribune--chris-jones.json'];
  const out = orderAfterDependencies(sorted, (f, list) => primaryFilesFor(f, meta[f], list));
  assert.deepEqual(out, ['nytimes--jesse-green.json', 'chicagotribune--chris-jones.json', 'nydailynews--chris-jones.json']);
});

test('order: publishing-group chain settles (baltimoresun after nydailynews after chicagotribune)', () => {
  const m = (o) => ({ criticName: 'Jane Roe', outletKey: o });
  const meta = { 'baltimoresun--jane-roe.json': m('baltimoresun'), 'nydailynews--jane-roe.json': m('nydailynews'), 'chicagotribune--jane-roe.json': m('chicagotribune') };
  const out = orderAfterDependencies(['baltimoresun--jane-roe.json', 'nydailynews--jane-roe.json', 'chicagotribune--jane-roe.json'],
    (f, list) => primaryFilesFor(f, meta[f], list));
  assert.ok(out.indexOf('chicagotribune--jane-roe.json') < out.indexOf('nydailynews--jane-roe.json'));
  assert.ok(out.indexOf('nydailynews--jane-roe.json') < out.indexOf('baltimoresun--jane-roe.json'));
});

test('order: a dependency cycle cannot hang the reorder', () => {
  const out = orderAfterDependencies(['a', 'b'], (f) => (f === 'a' ? ['b'] : ['a']));
  assert.deepEqual(out.slice().sort(), ['a', 'b']);
});

test('order: an unknown-outlet shadow moves after its named-outlet copy', () => {
  const list = ['unknown--samuel-l-leiter.json', 'theater-life--samuel-l-leiter.json'];
  assert.deepEqual(unknownOutletShadowTargets(list[0], list), ['theater-life--samuel-l-leiter.json']);
  assert.deepEqual(unknownOutletShadowTargets('unknown--unknown.json', list), []);
  assert.deepEqual(orderAfterDependencies(list, unknownOutletShadowTargets), [list[1], list[0]]);
});

test('syndication shield follows what was really emitted', () => {
  const p = ['chicagotribune--chris-jones.json'];
  const never = () => { throw new Error('fallback must not run once the primary was processed'); };
  const none = new Set();
  assert.deepEqual(syndicationShieldDecision({ primaryFiles: p, processed: new Set(p), emitted: none, released: new Set(p), fallback: never }), { skip: false, basis: 'none-emitted' });
  assert.deepEqual(syndicationShieldDecision({ primaryFiles: p, processed: new Set(p), emitted: new Set(p), released: none, fallback: never }), { skip: true, basis: 'emitted' });
  assert.deepEqual(syndicationShieldDecision({ primaryFiles: [], processed: none, emitted: none, released: none, fallback: never }), { skip: false, basis: 'no-primary' });
  assert.deepEqual(syndicationShieldDecision({ primaryFiles: p, processed: none, emitted: none, released: none, fallback: () => true }), { skip: true, basis: 'fallback' });
  // Dropped before dedup finished (lost dedup to another copy, or its own
  // flags): the static predicate over just those files decides.
  const seen = [];
  assert.deepEqual(syndicationShieldDecision({ primaryFiles: p, processed: new Set(p), emitted: none, released: none, fallback: (f) => { seen.push(...f); return true; } }), { skip: true, basis: 'dropped-before-dedup' });
  assert.deepEqual(seen, p);
  assert.deepEqual(syndicationShieldDecision({ primaryFiles: p, processed: new Set(p), emitted: none, released: none, fallback: () => false }), { skip: false, basis: 'dropped-before-dedup' });
});

test('unknown-outlet shadow: only a released named copy stops shielding', () => {
  const t = ['theater-life--x.json'];
  assert.equal(shadowShieldDecision({ targets: t, released: new Set() }), true); // dropped early (duplicateOf) or emitted
  assert.equal(shadowShieldDecision({ targets: t, released: new Set(t) }), false); // won dedup, then died
});

// ---- static rule (explainExclusion / scorer / audits) ---------------------

test('static rule: a primary that is itself excluded does not shield the secondary', () => {
  const { dir } = mkTree({
    'chicagotribune--chris-jones.json': { ...TRIB, fullText: null }, // no text, no score: noTextOrScoreSignal
    'nydailynews--chris-jones.json': NYDN,
  });
  const fp = path.join(dir, 'nydailynews--chris-jones.json');
  assert.equal(hasIncludableSyndicationPrimary(NYDN, null, fp), false);
  assert.notEqual(explainExclusion(NYDN, null, fp), 'knownSyndicationSecondary');
});

test('static rule: an includable primary still shields, scored or not (the scorer must reach it)', () => {
  const { dir } = mkTree({ 'chicagotribune--chris-jones.json': TRIB, 'nydailynews--chris-jones.json': NYDN });
  const fp = path.join(dir, 'nydailynews--chris-jones.json');
  assert.equal(explainExclusion(NYDN, null, fp), 'knownSyndicationSecondary');
  assert.equal(hasIncludableSyndicationPrimary(NYDN, null, fp, { requireScore: true }), false);
});

// ---- end to end: the real rebuild ----------------------------------------

const showsJson = path.join(ROOT, 'data', 'shows.json');
const haveShow = fs.existsSync(showsJson) && fs.readFileSync(showsJson, 'utf8').includes(`"${SHOW}"`);

function rebuild(files) {
  const { root, texts } = mkTree(files);
  const audit = path.join(root, 'audit');
  const out = execFileSync('node', [path.join(ROOT, 'scripts', 'rebuild-all-reviews.js'), `--show=${SHOW}`], {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, REBUILD_REVIEW_TEXTS_DIR: texts, REBUILD_EXCLUSION_AUDIT_DIR: audit },
  });
  const included = Number((/(\d+) review\(s\) would be included/.exec(out) || [])[1]);
  const excluded = (out.match(/\[EXCLUSION\] (\{.*\})/g) || []).map(l => JSON.parse(l.slice(12)));
  return { included, excluded };
}

// BRO-7957: paranormal-activity-2026 is a NYC show opening after 2024, so Chris Jones's Daily News copy is the PRIMARY
// and the Tribune copy the secondary (syndication-pairs.js marketPrimacyOverride). The same shield mechanics, roles swapped.
const NYDN_UNSCORED = { ...NYDN, assignedScore: undefined, llmScore: undefined };
const TRIB_SCORED = { ...TRIB, assignedScore: 84, llmScore: { score: 84, confidence: 'high' } };

test('rebuild: unscored Daily News primary no longer takes the scored Tribune copy down', { skip: !haveShow && 'data/shows.json lacks the fixture show' }, () => {
  const r = rebuild({ 'nydailynews--chris-jones.json': NYDN_UNSCORED, 'chicagotribune--chris-jones.json': TRIB_SCORED });
  assert.equal(r.included, 1);
  assert.deepEqual(r.excluded.map(e => [e.file, e.reason]), [['nydailynews--chris-jones.json', 'skippedNoScore']]);
});

test('rebuild: a scored Daily News primary still wins and the Tribune copy is skipped', { skip: !haveShow && 'data/shows.json lacks the fixture show' }, () => {
  const r = rebuild({ 'nydailynews--chris-jones.json': NYDN, 'chicagotribune--chris-jones.json': TRIB_SCORED });
  assert.equal(r.included, 1);
  assert.deepEqual(r.excluded.map(e => [e.file, e.reason]), [['chicagotribune--chris-jones.json', 'skippedSyndicated']]);
});

test('rebuild: a primary that lost dedup to another copy still shields the Tribune copy', { skip: !haveShow && 'data/shows.json lacks the fixture show' }, () => {
  // A second Daily News file under a variant byline wins the fuzzy-critic dedup, so the real primary is processed but
  // never emitted or released. The review already ships once; the Tribune copy must not count Chris Jones twice.
  const r = rebuild({
    'nydailynews--c-jones.json': { ...NYDN, criticName: 'C. Jones', url: `${NYDN.url}?amp=1`, fullText: body(24) },
    'nydailynews--chris-jones.json': { ...NYDN },
    // Syndicated copies are often re-edited, so fingerprint dedup cannot be relied on to catch this one.
    'chicagotribune--chris-jones.json': { ...TRIB_SCORED, fullText: TRIB.fullText.replace(/haunted house/g, 'spooky home').replace(/stagecraft builds dread/g, 'design keeps everyone on edge') },
  });
  assert.equal(r.included, 1);
  assert.ok(r.excluded.some(e => e.file === 'chicagotribune--chris-jones.json' && e.reason === 'skippedSyndicated'), JSON.stringify(r.excluded));
});

// ---- BRO-10319: a signed copy whose original is not on the page ------------

test('originalIsGone: a signed copy with its own body, when the original had no score or gave way at another outlet', () => {
  const none = new Set(); const o = new Set(['sunday-times--unknown.json']);
  const body = Array.from({ length: 150 }, (_, i) => `word${i}`).join(' ');
  const davis = { criticName: 'Clive Davis', fullText: body };
  const ask = (over) => originalIsGone({ data: davis, original: 'sunday-times--unknown.json', sameOutlet: false, emitted: none, shadowed: none, unscored: none, shown: () => [], ...over });
  assert.equal(ask({ shadowed: o }), true);
  assert.equal(ask({ unscored: o }), true);
  assert.equal(ask({ unscored: o, sameOutlet: true }), true); // Pages on Stages, An American Daughter: the scored file is the copy
  assert.equal(ask({}), false); // dropped for its content (tour, not a review) or as a copy: takes its copies with it
  assert.equal(ask({ shadowed: o, sameOutlet: true }), false); // its outlet is on the page (Variety, A Little Night Music)
  assert.equal(ask({ shadowed: o, emitted: o }), false);
  assert.equal(ask({ shadowed: o, data: { criticName: 'Unknown', fullText: body } }), false);
  assert.equal(ask({ shadowed: o, data: { criticName: 'Clive Davis' } }), false); // nothing to compare
  assert.equal(ask({ shadowed: o, shown: () => [{ f: 'x', d: { criticName: 'Clive Davis' } }] }), false); // already shown, as an excerpt
  assert.equal(ask({ shadowed: o, shown: () => [{ f: 'x', d: { fullText: `A header. ${body}` } }] }), false); // the same article is on the page
});

test('copyOriginals: same-show pointers only', () => {
  assert.deepEqual(copyOriginals({ duplicateOf: 'a--b.json', duplicateTextOf: 'x/a--b.json' }, 'x'), ['a--b.json']);
  assert.deepEqual(copyOriginals({ crossOutletDuplicate: true, crossOutletPrimaryFile: 'other-show/a--b.json' }, 'x'), []);
  assert.deepEqual(copyOriginals({ crossOutletPrimaryFile: 'a--b.json' }, 'x'), []); // pointer left behind, flag gone
});

// My Neighbour Totoro 2022: Clive Davis (Times) flagged as a copy of an unsigned Sunday Times file, which then lost to
// Quentin Letts, the Sunday Times's own critic. All three pointer fields had the fault.
const TEXTS = {
  Letts: 'The scares come early and often at the August Wilson, where Paranormal Activity turns a suburban staircase into the most dangerous place on Broadway. I jumped twice and swore once. ',
  Davis: 'What a curious thing it is to be frightened in company. Levi Holloway writes a marriage first and a haunting second, and the director trusts silence more than any illusion in this Broadway version of Paranormal Activity. ',
};
const words = (seed) => TEXTS[seed].repeat(8);
const signed = (critic, outlet, outletId, url, seed) => ({ showId: SHOW, criticName: critic, outlet, outletId, url, publishDate: '2026-08-25', source: 'web-search', fullText: words(seed), assignedScore: 75, llmScore: { score: 75, confidence: 'high' } });
const LETTS = signed('Quentin Letts', 'The Sunday Times', 'sunday-times', 'https://www.thetimes.com/article/paranormal-letts-aaa111', 'Letts');
const UNSIGNED = { ...signed('Unknown', 'The Sunday Times', 'sunday-times', 'https://www.thetimes.com/article/paranormal-davis-bbb222', 'Davis') };
const DAVIS = signed('Clive Davis', 'The Times', 'times-uk', 'https://www.thetimes.com/article/paranormal-davis-bbb222', 'Davis');
const POINTERS = {
  duplicateOf: { duplicateOf: 'sunday-times--unknown.json' },
  duplicateTextOf: { duplicateTextOf: 'sunday-times--unknown.json' },
  crossOutlet: { crossOutletDuplicate: true, crossOutletPrimaryFile: 'sunday-times--unknown.json' },
};
for (const [name, flag] of Object.entries(POINTERS)) {
  test(`rebuild: a signed copy (${name}) ships when the unsigned file it copies gives way to another critic`, { skip: !haveShow && 'data/shows.json lacks the fixture show' }, () => {
    const r = rebuild({ 'sunday-times--quentin-letts.json': LETTS, 'sunday-times--unknown.json': UNSIGNED, 'times-uk--clive-davis.json': { ...DAVIS, ...flag } });
    assert.deepEqual(r.excluded.map((e) => [e.file, e.reason]), [['sunday-times--unknown.json', 'skippedUnknownCriticDedup']]);
    assert.equal(r.included, 2);
  });
  test(`rebuild: the same copy (${name}) stays out while its original is on the page`, { skip: !haveShow && 'data/shows.json lacks the fixture show' }, () => {
    const r = rebuild({ 'sunday-times--unknown.json': UNSIGNED, 'times-uk--clive-davis.json': { ...DAVIS, ...flag } });
    assert.equal(r.included, 1);
  });
}

test('originalsToWaitFor: a copy moves only for an original that may drop out and copies nothing itself', () => {
  const files = {
    'sunday-times--unknown.json': { criticName: 'Unknown', assignedScore: 80 },
    'pages--mason.json': { criticName: 'Mason Pilevsky' }, // no score yet
    'variety--aramide.json': { criticName: 'Aramide Tinubu', assignedScore: 94, duplicateOf: 'variety--peter.json' },
    'variety--dan.json': { criticName: 'Dan Rubins', duplicateOf: 'variety--peter.json' }, // no score, but a copy itself
    'chicagotribune--jones.json': { criticName: 'Chris Jones', assignedScore: 22 },
  };
  const wait = (original, criticName = 'Clive Davis') => originalsToWaitFor({ criticName, duplicateOf: original }, 'x', (f) => files[f] || null);
  assert.deepEqual(wait('sunday-times--unknown.json'), ['sunday-times--unknown.json']);
  assert.deepEqual(wait('pages--mason.json'), ['pages--mason.json']);
  assert.deepEqual(wait('sunday-times--unknown.json', 'Unknown'), []);
  assert.deepEqual(wait('variety--aramide.json'), []); // Topdog/Underdog 2022: moving it changed the byline shown
  assert.deepEqual(wait('variety--dan.json'), []); // The Great Gatsby 2024: moving it lost the scored twin
  assert.deepEqual(wait('chicagotribune--jones.json'), []);
  assert.deepEqual(wait('missing.json'), []);
});

test('orderWithCopies: a file others wait for stays put, so a named critic still precedes the unsigned file', () => {
  const files = ['chicagotribune--jones.json', 'nydailynews--jones.json', 'nydailynews--unknown.json', 'times--davis.json', 'zz--unknown.json'];
  const primaries = (f) => (f === 'nydailynews--jones.json' ? ['chicagotribune--jones.json'] : []);
  const originals = (f) => ({ 'chicagotribune--jones.json': ['nydailynews--unknown.json'], 'times--davis.json': ['zz--unknown.json'] }[f] || []);
  assert.deepEqual(orderWithCopies(files, primaries, originals),
    ['chicagotribune--jones.json', 'nydailynews--jones.json', 'nydailynews--unknown.json', 'zz--unknown.json', 'times--davis.json']);
});
