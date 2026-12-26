// BRO-7905: a stale Reddit draft must not file an opening-night miss while Reddit is retired
// (config/retired-sources.json). Before retirement, the drafter's 6h wait after three update
// emails graded a draft built from 18 reviews against a site showing 22 as a miss nobody could fix.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { gradeEmails } = require('./lib/press-night-digest.js');

const show = { id: 'much-ado-about-nothing-2026', category: 'broadway', title: 'Much Ado About Nothing' };
const redditDraft = { showId: show.id, emailedAt: '2026-11-21T05:39:56Z', emailedScore: 78, emailedReviewCount: 18, updateCount: 3 };
const args = { show, redditDraft, sentShows: {}, readNumbers: () => ({ score: 78, reviewCount: 22 }), nowMs: Date.parse('2026-11-21T20:00:00Z') };

test('retired Reddit: a stale emailed draft files no reddit grade', () => {
  const prev = process.env.REDDIT_FORCE_ENABLED;
  delete process.env.REDDIT_FORCE_ENABLED;
  try {
    assert.deepEqual(gradeEmails(args).filter((e) => e.kind === 'reddit'), []);
  } finally { if (prev !== undefined) process.env.REDDIT_FORCE_ENABLED = prev; }
});

test('Reddit forced on: the same stale draft is still graded a miss (guard is the off-switch, not dead code)', () => {
  const prev = process.env.REDDIT_FORCE_ENABLED;
  process.env.REDDIT_FORCE_ENABLED = '1';
  try {
    const r = gradeEmails(args).filter((e) => e.kind === 'reddit');
    assert.equal(r.length, 1);
    assert.equal(r[0].status, 'miss');
  } finally { if (prev === undefined) delete process.env.REDDIT_FORCE_ENABLED; else process.env.REDDIT_FORCE_ENABLED = prev; }
});
