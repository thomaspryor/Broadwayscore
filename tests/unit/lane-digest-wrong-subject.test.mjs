// BRO-9831: the lane scored a New Yorker /goings-on/ music column as a review of The Balusters (admitted through a DTLI
// link, 80). A /goings-on/ page whose URL slug names none of the show's title words and whose body names the title at
// most twice is held unscored for the regular pipeline. Synthetic text only: no review text in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const g = require('../../scripts/lib/opening-night-lane/lane-guards.js');
const inl = require('../../scripts/lib/opening-night-lane/inline-score.js');

const SHOW = { id: 'the-balusters-2026', title: 'The Balusters', category: 'broadway', openingDate: '2026-04-21' };
const filler = 'The composer layers synthesizers over a slow pulse. '.repeat(60);
const MUSIC = 'https://newyorker.com/culture/goings-on/some-musicians-sense-of-the-uncanny';
const REVIEW = 'https://www.newyorker.com/culture/goings-on/the-balusters-is-a-sharp-new-play';

test('music column that names the show once is a wrong subject', () => {
  const r = g.wrongSubjectReason({ url: MUSIC, fullText: `${filler} He also scored The Balusters. ${filler}` }, SHOW);
  assert.match(r || '', /wrong subject .*names it 1x/);
  assert.match(g.wrongSubjectReason({ url: MUSIC, fullText: filler }, SHOW) || '', /names it 0x/);
});

test('a goings-on review is kept: slug names the show, or the body is about it', () => {
  assert.equal(g.wrongSubjectReason({ url: REVIEW, fullText: filler }, SHOW), null, 'slug names the show');
  const about = `${filler} The Balusters opens. The Balusters is long. The Balusters ends. ${filler}`;
  assert.equal(g.wrongSubjectReason({ url: MUSIC, fullText: about }, SHOW), null, 'three mentions: about the show');
});

test('no page text, malformed escapes, plural/possessive slugs and accents never hold a review', () => {
  assert.equal(g.wrongSubjectReason({ url: MUSIC, fullText: '' }, SHOW), null, 'excerpt-only row has no text to judge');
  assert.doesNotThrow(() => g.wrongSubjectReason({ url: 'https://www.newyorker.com/culture/goings-on/a%E0%A4%A', fullText: filler }, SHOW));
  assert.equal(g.wrongSubjectReason({ url: 'https://www.newyorker.com/culture/goings-on/a-baluster-night', fullText: filler }, SHOW), null);
  const HAM = { id: 'h', title: 'Hamilton' };
  assert.equal(g.wrongSubjectReason({ url: 'https://www.newyorker.com/culture/goings-on/hamiltons-big-night', fullText: filler }, HAM), null);
  const AM = { id: 'a', title: 'Am\u00e9lie' };
  assert.equal(g.wrongSubjectReason({ url: 'https://www.newyorker.com/culture/goings-on/amelie-on-broadway', fullText: filler }, AM), null);
  assert.equal(g.wrongSubjectReason({ url: MUSIC, fullText: `${filler} THE BALUSTERS. the balusters. The Balusters. ${filler}` }, SHOW), null, 'case-insensitive count');
});

test('scoped to New Yorker /goings-on/ only', () => {
  const t = { fullText: filler };
  assert.equal(g.wrongSubjectReason({ ...t, url: 'https://www.newyorker.com/magazine/2026/04/27/some-column' }, SHOW), null);
  assert.equal(g.wrongSubjectReason({ ...t, url: 'https://www.nytimes.com/2026/04/22/theater/some-column.html' }, SHOW), null);
  assert.equal(g.wrongSubjectReason({ ...t, url: 'not a url' }, SHOW), null);
  assert.equal(g.wrongSubjectReason({ url: MUSIC, fullText: filler }, { id: 'x' }), null);
});

test('scoreReview holds it for good and pays no model; the review still scores', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9831-'));
  try {
    let calls = 0;
    const scoring = inl.createInlineScoring({
      show: SHOW, night: '2026-04-21', ledgerDir: path.join(dir, 'ledger'), now: () => Date.parse('2026-04-22T02:00:00Z'),
      fetchPage: async () => { throw new Error('unused'); }, extractArticle: () => null, extractMeta: () => ({}), aggregatorFor: () => ({}),
      scoreText: async () => { calls++; return { score: 80 }; }, allShows: [SHOW],
    });
    const row = { showId: SHOW.id, url: MUSIC, outletId: 'newyorker', criticName: 'A Critic', fullText: `${filler} The Balusters. ${filler}` };
    await assert.rejects(scoring.scoreReview(row, {}), (e) => e instanceof inl.LanePermanentError && /wrong subject/.test(e.message));
    assert.equal(calls, 0);
    assert.ok(await scoring.scoreReview({ ...row, url: REVIEW }, {}), 'the review scores');
    assert.equal(calls, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
