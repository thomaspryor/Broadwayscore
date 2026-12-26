// LIVE-DATA-LANE: reads data/shows.json (untracked core data); data/audience-buzz.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { audit } = require('./audit-audience-buzz-contamination.js');

// Task #57: title-collision sweep — a show's title also belongs to a
// different production (revival/transfer/other-market run). Reddit is
// searched by title, so one production's chatter can be swept into another's
// audience-buzz record. TITLE_COLLISION_SIBLING_DIVERGENCE compares siblings
// directly and fires even when neither show alone has 2+ other credible
// sources to build its own median (REDDIT_SCORE_DIVERGENCE's blind spot).
const TODAY = '2026-08-03';

describe('TITLE_COLLISION_SIBLING_DIVERGENCE', () => {
  const collisionShows = [
    { id: 'glengarry-glen-ross-2025', title: 'Glengarry Glen Ross', category: 'broadway', openingDate: '2025-03-31', status: 'closed' },
    { id: 'glengarry-glen-ross-west-end-2026', title: 'Glengarry Glen Ross', category: 'west-end', openingDate: '2026-06-17', status: 'closed' },
  ];

  test('fires when two same-titled productions have divergent, independently-scraped reddit scores', () => {
    const buzz = {
      shows: {
        'glengarry-glen-ross-2025': { sources: { reddit: { score: 88, reviewCount: 446 } } },
        'glengarry-glen-ross-west-end-2026': { sources: { reddit: { score: 48, reviewCount: 16 } } },
      },
    };
    const issues = audit({ shows: collisionShows, buzz, today: TODAY });
    for (const id of ['glengarry-glen-ross-2025', 'glengarry-glen-ross-west-end-2026']) {
      const issue = issues.find(i => i.id === id);
      assert.ok(issue, `expected ${id} flagged`);
      const flag = issue.flags.find(f => f.startsWith('TITLE_COLLISION_SIBLING_DIVERGENCE'));
      assert.ok(flag, `expected TITLE_COLLISION_SIBLING_DIVERGENCE on ${id}, got: ${issue.flags.join(',')}`);
    }
  });

  test('does NOT fire once the divergent sibling reddit is suppressed', () => {
    const buzz = {
      shows: {
        'glengarry-glen-ross-2025': { sources: { reddit: { score: 88, reviewCount: 446 } } },
        'glengarry-glen-ross-west-end-2026': { sources: { reddit: { score: 48, reviewCount: 16, suppressed: true } } },
      },
    };
    const issues = audit({ shows: collisionShows, buzz, today: TODAY });
    const bway = issues.find(i => i.id === 'glengarry-glen-ross-2025');
    const collision = bway && bway.flags.find(f => f.startsWith('TITLE_COLLISION_SIBLING_DIVERGENCE'));
    assert.strictEqual(collision, undefined, `suppressed sibling reddit must not fire collision divergence, got: ${bway ? bway.flags.join(',') : 'none'}`);
  });

  test('does NOT fire when siblings agree', () => {
    const buzz = {
      shows: {
        'glengarry-glen-ross-2025': { sources: { reddit: { score: 63, reviewCount: 446 } } },
        'glengarry-glen-ross-west-end-2026': { sources: { reddit: { score: 52, reviewCount: 17 } } },
      },
    };
    const issues = audit({ shows: collisionShows, buzz, today: TODAY });
    for (const id of ['glengarry-glen-ross-2025', 'glengarry-glen-ross-west-end-2026']) {
      const issue = issues.find(i => i.id === id);
      const collision = issue && issue.flags.find(f => f.startsWith('TITLE_COLLISION_SIBLING_DIVERGENCE'));
      assert.strictEqual(collision, undefined, `${id} siblings within threshold should NOT fire, got: ${issue ? issue.flags.join(',') : 'none'}`);
    }
  });

  test('does NOT fire when the title has no collision sibling', () => {
    const soloShows = [
      { id: 'hamilton-2015', title: 'Hamilton', category: 'broadway', openingDate: '2015-08-06', status: 'open' },
    ];
    const buzz = { shows: { 'hamilton-2015': { sources: { reddit: { score: 90, reviewCount: 500 } } } } };
    const issues = audit({ shows: soloShows, buzz, today: TODAY });
    const issue = issues.find(i => i.id === 'hamilton-2015');
    const collision = issue && issue.flags.find(f => f.startsWith('TITLE_COLLISION_SIBLING_DIVERGENCE'));
    assert.strictEqual(collision, undefined, `no sibling exists — must not fire, got: ${issue ? issue.flags.join(',') : 'none'}`);
  });

  test('does NOT fire when the sibling has no reddit data at all', () => {
    const buzz = {
      shows: {
        'glengarry-glen-ross-2025': { sources: { reddit: { score: 63, reviewCount: 446 } } },
      },
    };
    const issues = audit({ shows: collisionShows, buzz, today: TODAY });
    const issue = issues.find(i => i.id === 'glengarry-glen-ross-2025');
    const collision = issue && issue.flags.find(f => f.startsWith('TITLE_COLLISION_SIBLING_DIVERGENCE'));
    assert.strictEqual(collision, undefined, `sibling never scraped — must not fire, got: ${issue ? issue.flags.join(',') : 'none'}`);
  });

  test('does NOT fire below reviewCount=10 credibility floor on either side', () => {
    const buzz = {
      shows: {
        'glengarry-glen-ross-2025': { sources: { reddit: { score: 88, reviewCount: 446 } } },
        'glengarry-glen-ross-west-end-2026': { sources: { reddit: { score: 48, reviewCount: 4 } } },
      },
    };
    const issues = audit({ shows: collisionShows, buzz, today: TODAY });
    const bway = issues.find(i => i.id === 'glengarry-glen-ross-2025');
    const collision = bway && bway.flags.find(f => f.startsWith('TITLE_COLLISION_SIBLING_DIVERGENCE'));
    assert.strictEqual(collision, undefined, `sibling below rc=10 floor must not fire, got: ${bway ? bway.flags.join(',') : 'none'}`);
  });
});

describe('audit() regression guard — real corpus', () => {
  test('runs against live data/shows.json + data/audience-buzz.json without throwing', () => {
    const issues = audit();
    assert.ok(Array.isArray(issues));
  });
});

// BRO-8668: unopened shows must not carry earlier productions' audience ratings.
describe('PRE_PREVIEW_RATINGS (BRO-8668)', () => {
  const T = '2026-12-02';
  const src = { score: 90, reviewCount: 200 };
  const shows = [
    { id: 'unopened-west-end-2027', title: 'Unopened', category: 'west-end', previewsStartDate: '2099-02-12', openingDate: '2099-02-23', status: 'upcoming' },
    { id: 'transfer-west-end-2027', title: 'Transfer', category: 'west-end', openingDate: '2099-03-01', status: 'upcoming', transferOf: 'transfer-2026' },
    { id: 'returning-2027', title: 'Returning', category: 'broadway', openingDate: '2099-03-01', status: 'upcoming', priorRuns: [{ id: 'returning-2020' }] },
    { id: 'open-2026', title: 'Open', category: 'west-end', openingDate: '2026-01-01', status: 'open' },
  ];
  const buzz = { shows: Object.fromEntries(shows.map(s => [s.id, { title: s.title, sources: { seatplan: src } }])) };
  const flagged = (id) => audit({ shows, buzz, today: T }).find(i => i.id === id)?.flags.some(f => f.startsWith('PRE_PREVIEW_RATINGS'));

  test('flags an unopened show with ratings', () => assert.ok(flagged('unopened-west-end-2027')));
  test('exempts a declared transfer only; a priorRuns return is still flagged', () => {
    assert.ok(!flagged('transfer-west-end-2027'));
    assert.ok(flagged('returning-2027'));
  });
  test('does not flag an opened show', () => assert.ok(!flagged('open-2026')));
  test('is advisory (never severity fail)', () => {
    const i = audit({ shows, buzz, today: T }).find(x => x.id === 'unopened-west-end-2027');
    assert.notStrictEqual(i.severity, 'fail');
  });
  test('combine step returns no score for an unopened show, a score for an opened one', () => {
    const { calculateCombinedScore } = require('./lib/audience-weighting.js');
    const mk = (s) => ({ closingDate: s.closingDate, status: s.status, category: s.category, previewsStartDate: s.previewsStartDate, openingDate: s.openingDate, transferOf: s.transferOf });
    assert.strictEqual(calculateCombinedScore({ seatplan: { score: 90, reviewCount: 200 } }, mk(shows[0])).score, null);
    assert.ok(calculateCombinedScore({ seatplan: { score: 90, reviewCount: 200 } }, mk(shows.find(s => s.id === 'open-2026'))).score > 0);
  });
  test('class guard: every scraper showInfo literal carries the date fields', () => {
    const fs = require('node:fs'); const path = require('node:path');
    const dir = path.dirname(new URL(import.meta.url).pathname);
    const bad = [];
    for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.js'))) {
      const t = fs.readFileSync(path.join(dir, f), 'utf8');
      if (!t.includes('calculateCombinedScore(')) continue;
      for (const m of t.matchAll(/showInfo = [^;\n]*closingDate:[^;\n]*/g)) {
        if (!m[0].includes('previewsStartDate')) bad.push(`${f}: ${m[0].slice(0, 80)}`);
      }
    }
    assert.deepStrictEqual(bad, []);
  });
});

describe('purgePreFirstPerformance (BRO-8668)', () => {
  const { purgePreFirstPerformance } = require('./lib/pre-first-performance.js');
  const shows = [
    { id: 'a', openingDate: '2099-01-01' },
    { id: 'b', openingDate: '2099-01-01', transferOf: 'x' },
    { id: 'c', openingDate: '2020-01-01' },
  ];
  const mk = () => ({ sources: { seatplan: { score: 90, reviewCount: 5 } }, combinedScore: 90, designation: 'Loving', weights: { seatplan: 100 } });
  test('clears only unopened non-transfer shows, drops grade', () => {
    const buzz = { a: mk(), b: mk(), c: mk() };
    const changed = purgePreFirstPerformance(buzz, shows, '2026-12-02');
    assert.deepStrictEqual(changed.map(c => c.id), ['a']);
    assert.deepStrictEqual(buzz.a.sources, {});
    assert.strictEqual(buzz.a.sourcesRemoved, undefined, 'no permanent tombstone');
    assert.strictEqual(buzz.a.combinedScore, undefined);
    assert.strictEqual(buzz.b.combinedScore, 90);
    assert.strictEqual(buzz.c.combinedScore, 90);
  });
  test('idempotent', () => {
    const buzz = { a: mk() };
    purgePreFirstPerformance(buzz, shows, '2026-12-02');
    assert.strictEqual(purgePreFirstPerformance(buzz, shows, '2026-12-02').length, 0);
  });
});
