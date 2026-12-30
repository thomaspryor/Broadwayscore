// Dec 30 2026: the digest said 3 duplicate reviews had leaked onto the site. None had. Two were live through another file
// carrying the same link, and one had been voted a real review after its twin was flagged. Runs the real audit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const SCRIPT = fileURLToPath(new URL('../../scripts/audit-duplicate-flag-inheritance.js', import.meta.url));
const FLOOR = JSON.parse(fs.readFileSync(new URL('../../scripts/.duplicate-flag-inheritance-floor.json', import.meta.url), 'utf8'));

const show = { id: 'one-day-test-west-end-2026', title: 'One Day', openingDate: '2026-12-01', status: 'open', category: 'west-end', venue: 'Garrick Theatre' };
const url = 'https://thestage.co.uk/reviews/one-day-review';
const body = 'One Day at the Garrick Theatre is a warm and tuneful musical, with a cast that sings it well and a director who keeps it moving. ';
const text = (n) => `${n} ${body.repeat(12)}`;
const review = (o) => ({ showId: show.id, outletId: 'thestage', outlet: 'The Stage', criticName: 'Dave Fargnoli', url, publishDate: '2026-12-02', contentTier: 'complete', isFullReview: true, assignedScore: 80, llmScore: { score: 80, confidence: 'high' }, ...o });

function audit(t, files) {
  const dir = makeTmpDir(t, 'dup-audit-');
  fs.mkdirSync(path.join(dir, 'rt', show.id), { recursive: true });
  for (const [f, d] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'rt', show.id, f), JSON.stringify(d));
  fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify([show]));
  fs.writeFileSync(path.join(dir, 'reviews.json'), JSON.stringify([{ showId: show.id, url }]));
  const r = spawnSync(process.execPath, [SCRIPT, '--json'], { encoding: 'utf8', env: { ...process.env, REVIEW_TEXTS_DIR: path.join(dir, 'rt'), SHOWS_JSON_PATH: path.join(dir, 'shows.json'), REVIEWS_JSON_PATH: path.join(dir, 'reviews.json') } });
  const json = r.stdout.slice(r.stdout.indexOf('{'));
  return JSON.parse(json).count;
}
const flagged = review({ url: `${url}-old`, wrongProduction: true, wrongProductionReason: 'x', fullText: text('a') });
const copy = review({ duplicateOf: 'flagged.json', fullText: text('a') });

test('a copy of a flagged review that is live is still reported', (t) => {
  assert.equal(audit(t, { 'flagged.json': flagged, 'copy.json': copy }), 1);
});
test('the link being live through another good file is not a leak', (t) => {
  assert.equal(audit(t, { 'flagged.json': flagged, 'copy.json': copy, 'good.json': review({ fullText: text('b') }) }), 0);
});
test('a copy the models voted a real review is not a leak', (t) => {
  const { quoteBinding } = require('../../scripts/lib/junk-page-settlement.js');
  const quoted = { ...copy, bwwExcerpt: 'A warm and tuneful musical that sings, with a cast who plainly love it and a director who never lets the pace drop.' };
  const voted = { ...quoted, junkPageSettlement: { verdict: 'review', boundTo: quoteBinding(quoted) } };
  assert.equal(audit(t, { 'flagged.json': flagged, 'copy.json': voted }), 0);
  assert.equal(audit(t, { 'flagged.json': flagged, 'copy.json': { ...voted, bwwExcerpt: 'Another quote altogether, which a later listing brought in and which no model has read or judged against this page.' } }), 1, 'a vote about an older quote no longer counts');
});
test('no leak is tolerated by default', () => assert.equal(FLOOR.floor ?? FLOOR.count, 0));
