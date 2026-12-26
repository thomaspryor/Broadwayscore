// BRO-9511: a byline rename left the content-checked copy of a review as the duplicate and the copy that ships with no
// content check at all (A Christmas Carol, Stage Raw: the check said South Coast Repertory, high confidence). The live
// wrong-production vote only read each file's own verdict, so nothing ever judged the shipped copy. collectRows() now
// lends the kept copy its same-url duplicate's verdict, so the model vote settles it.
//
// Synthetic fixtures only: no review text.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const { collectRows, duplicateCopyVerdicts } = require('../../scripts/settle-live-wrong-production.js');

const SHOW = { id: 'dup-verdict-fixture-2026', title: 'Fixture Carol', category: 'off-broadway', venue: 'Fixture Theatre', openingDate: new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10), status: 'open' };
process.on('exit', useShowsFixture([SHOW])); // the shared guards read shows.json; never the live file
const URL = 'https://example.com/fixture-carol-review';
const CV = { wrongProduction: true, confidence: 'high', reasoning: 'Reviews a regional staging.', issues: ['Regional venue named'] };
const body = 'Synthetic body of a review long enough to count as text. '.repeat(20);
const kept = { showId: SHOW.id, outletId: 'fixture-outlet', criticName: 'Fixture Critic', url: URL, publishDate: '2026-12-14', fullText: body, contentTier: 'complete', isFullReview: true };
const dup = { ...kept, criticName: 'Unknown', duplicateOf: 'fixture-outlet--fixture-critic.json', contentVerification: CV, contentTier: 'invalid' };

let tmp;
function setup(files) {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dupverdict-'));
  fs.mkdirSync(path.join(tmp, 'rt', SHOW.id), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'shows.json'), JSON.stringify({ shows: [SHOW] }));
  for (const [n, d] of Object.entries(files)) fs.writeFileSync(path.join(tmp, 'rt', SHOW.id, n), JSON.stringify(d));
  return collectRows({ reviewDir: path.join(tmp, 'rt'), showsPath: path.join(tmp, 'shows.json') });
}
const cleanup = () => { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); tmp = null; };

describe('live wrong-production vote judges the kept copy of a checked duplicate (BRO-9511)', () => {
  after(cleanup);
  it('an unchecked kept copy becomes a vote row, citing the duplicate it borrowed from', () => {
    const { rows } = setup({ 'fixture-outlet--fixture-critic.json': kept, 'fixture-outlet--unknown.json': dup });
    cleanup();
    assert.deepEqual(rows.map((r) => [r.file.split('/')[1], r.verdictFrom]), [['fixture-outlet--fixture-critic.json', 'fixture-outlet--unknown.json']]);
  });
  it('a kept copy with its own content check is judged on its own (no borrowing)', () => {
    const { rows } = setup({ 'fixture-outlet--fixture-critic.json': { ...kept, contentVerification: { wrongProduction: false, confidence: 'high' } }, 'fixture-outlet--unknown.json': dup });
    cleanup();
    assert.equal(rows.length, 0);
  });
  it('a kept copy the vote already settled is not asked again', () => {
    const S = require('../../scripts/lib/live-wrong-production-settlement.js');
    const settled = { ...kept, [S.STAMP]: { verdict: 'review', votes: { review: 3 }, by: S.SETTLER, boundTo: S.binding(kept), recheckAfter: new Date(Date.now() + 30 * 864e5).toISOString() } };
    const { rows } = setup({ 'fixture-outlet--fixture-critic.json': settled, 'fixture-outlet--unknown.json': dup });
    cleanup();
    assert.equal(rows.length, 0);
  });
  it('duplicateCopyVerdicts ignores a different url, a non-wrong-production verdict and self-pointers', () => {
    const m = duplicateCopyVerdicts([
      ['a.json', kept],
      ['b.json', { ...dup, duplicateOf: 'a.json', url: 'https://example.com/other' }],
      ['c.json', { ...dup, duplicateOf: 'a.json', contentVerification: { wrongProduction: false } }],
      ['d.json', { ...dup, duplicateOf: 'd.json' }],
    ]);
    assert.equal(m.size, 0);
  });
});
