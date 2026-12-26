// BRO-9707 class guard: "Data: reviewed shows missing from shows.json" kept coming back
// (BRO-8149, BRO-9134, BRO-9668, BRO-9841) because each new BWW headline phrasing around an
// already catalogued show read as "missing" until someone wrote a regex for that one phrasing.
// This corpus is every real headline that misfired (data/audit/reverse-discovery-candidates.json
// history, 2026-09..12) plus realistic next phrasings. Each runs end to end through
// extractShowTitleFromBwwRoundup -> isCandidateStillMissing (row mode: the health row files the cards).
//
// When a new case is filed: ADD ITS HEADLINE HERE first (it must fail), then fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const rd = require('./reverse-discovery');
const ukGuardian = require('./uk-regional-guardian');

const S = (id, title, category = 'off-broadway', status = 'open', extra = {}) => ({ id, title, category, status, ...extra });
const shows = [
  S('the-good-thief', 'The Good Thief', 'off-broadway', 'open', { venue: 'Irish Repertory Theatre' }),
  S('kilgallen', 'Kilgallen'),
  S('penelope', 'Penelope', 'off-broadway', 'open', { venue: 'Classic Stage Company' }),
  S('spring-awakening', 'Spring Awakening'),
  S('the-visitors', 'The Visitors'),
  S('anon', 'ANON – a tempest at our kitchen table'),
  S('rent', 'Rent', 'broadway'),
  S('as-you-like-it', 'As You Like It'),
  S('soon', 'Soon'),
  S('slam-frank', 'Slam Frank'),
  S('hay-fever', 'Hay Fever', 'broadway'),
  S('degenerates', 'Degenerates'),
  S('america', 'America, Who Hurt You?'),
  S('the-holes', 'The Holes'),
  S('thelma', 'Thelma & Louise'),
  S('oh-mary', 'Oh, Mary!', 'broadway'),
  // decoys: catalogued + open, must NOT hide a different show named next to them
  S('hamilton', 'Hamilton', 'broadway'),
  S('midnight', 'Midnight', 'off-broadway', 'open', { venue: 'Some Other Theatre' }),
  S('dracula', 'Dracula'),
  S('godspell', 'Godspell'),
  S('redwood', 'Redwood', 'broadway'),
  S('abba', 'ABBA'),
  S('waitress-2016', 'Waitress', 'broadway', 'closed'),
];
const ctx = {
  shows,
  nycIndex: rd.buildShowTitleIndex(shows, 'nyc'),
  weIndex: rd.buildShowTitleIndex(shows, 'we'),
  ukShows: [],
  isSameProduction: ukGuardian.isSameProduction,
};

/** null = extractor drops it (not an NYC stage roundup); true/false = still missing? */
function verdict(headline) {
  const title = rd.extractShowTitleFromBwwRoundup(`Review Roundup: ${headline}`);
  if (!title) return null;
  return rd.isCandidateStillMissing({ source: 'bww-roundup', market: 'nyc', date: '2026-12-01', url: 'https://x.test/none', title }, ctx, { rowOnly: true });
}

const CATALOGUED = [
  'THE GOOD THIEF at Irish Repertory Theatre', // BRO-8149
  'Donna Vivino-Led KILGALLEN is Now Playing', // BRO-9134
  'Grace McLean Stars in PENELOPE at Classic Stage Company', // BRO-9668
  'SPRING AWAKENING Returns Off-Broadway', // BRO-9341
  'What Do Critics Think of THE VISITORS Off-Broadway?',
  "Anne Washburn's ANON", // BRO-4689
  'Gaten Matarazzo in RENT?',
  'All-Male AS YOU LIKE IT',
  "Nick Blaemire's SOON",
  'SLAM FRANK Returns',
  'Richard E. Grant &amp; Christine Baranski in HAY FEVER',
  'DEGENERATES World Premiere',
  'AMERICA, WHO HURT YOU? Off-Broadway',
  'THE HOLES Off-Broadway at The Wild Project',
  'THELMA &amp; LOUISE Makes World Premiere at the Young Vic',
  // next phrasings nobody has written a regex for
  'OH, MARY! Celebrates 500 Performances',
  'KILGALLEN Extends Through March',
  'Tony Winner Leads PENELOPE',
  'Critics Weigh In on THE GOOD THIEF',
];

const DROPPED = [
  'WAITRESS Opens 10th Anniversary Tour', // BRO-9841
  'JERSEY BOYS Launches 20th Anniversary Tour',
  'DIRTY DANCING Launches North American Tour',
];

const STILL_MISSING = [
  'HAMILTON Alum Stars in NEW SHOW', // two caps runs: ambiguous, must not hide NEW SHOW
  'MIDNIGHT AT THE NEVER GET', // all caps: never split at AT
  'MIDNIGHT at the Never Get', // part caps: only a venue may prove the split
  'MIDNIGHT At the Never Get',
  'HAMILTON Alum Leads New Play', // a credit, not the reviewed show
  'HAMILTON Creator Debuts New Musical',
  'REDWOOD (Play)', // qualifier the catalogue keeps apart
  'DRACULA: A Comedy of Terrors', // subtitle: not the catalogued Dracula
  'YOU HAD TO BE THERE Explores Toronto GODSPELL That Launched Comedy Legends',
  'WAITRESS Returns to Broadway', // only closed productions catalogued: a revival
  'Cirque Alice',
];

test('every past misfire and the next phrasings resolve to the catalogued show', () => {
  const bad = CATALOGUED.filter((h) => verdict(h) !== false);
  assert.deepEqual(bad, [], `read as missing although catalogued: ${bad.join(' | ')}`);
});

test('non-NYC tour roundups are dropped at extraction', () => {
  for (const h of DROPPED) assert.equal(verdict(h), null, h);
});

test('real new shows are never hidden by a catalogued title next to them', () => {
  const hidden = STILL_MISSING.filter((h) => verdict(h) !== true);
  assert.deepEqual(hidden, [], `hidden: ${hidden.join(' | ')}`);
});

test('capsTitleRun limits', () => {
  assert.equal(rd.capsTitleRun('Donna Vivino-Led KILGALLEN is Now Playing'), 'KILGALLEN');
  assert.equal(rd.capsTitleRun('THELMA &amp; LOUISE Makes World Premiere'), 'THELMA & LOUISE');
  assert.equal(rd.capsTitleRun('HAMILTON Alum Stars in NEW SHOW'), null);
  assert.equal(rd.capsTitleRun('MIDNIGHT AT THE NEVER GET'), null);
  assert.equal(rd.capsTitleRun('DRACULA: A Comedy of Terrors'), null);
  assert.equal(rd.capsTitleRun('MCC Presents RSC Work'), null, 'under 4 capitals');
  assert.equal(rd.capsTitleRun('One Two Three Four Five Six Seven Eight Nine LATE TITLE'), null, 'lead over 8 words');
});

test('caps run is BWW-only and never makes an evidence match ambiguous', () => {
  // Not a BWW headline: a caps word in a Guardian/WET title is not the show title.
  assert.equal(rd.titleMatchesIndex('ABBA Voyage review – dazzling and strange', ctx.nycIndex), false);
  assert.equal(rd.titleMatchesIndex('ABBA Voyage review – dazzling and strange', ctx.nycIndex, { capsRun: true }), true);
  assert.equal(rd.resolveMatchedShowId('Donna Vivino-Led KILGALLEN is Now Playing', ctx.nycIndex, { capsRun: true }), 'kilgallen');
  assert.equal(rd.resolveMatchedShowId('Critics Weigh In on KILGALLEN Extends', ctx.nycIndex), null, 'no capsRun opt, no run');
  assert.equal(rd.resolveMatchedShowId('HAMILTON Alum Leads New Play', ctx.nycIndex, { capsRun: true }), null);
});
