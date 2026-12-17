// BRO-9414: historical synopsis backfill grounds on review texts, runs reviews-first, and is scheduled daily.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { loadReviewEvidence, copiesReviewText, sortReviewsFirst } = require('./lib/review-text-evidence.js');

const made = [];
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const words = n => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-'));
  made.push(dir);
  const put = (show, name, obj) => {
    fs.mkdirSync(path.join(dir, show), { recursive: true });
    fs.writeFileSync(path.join(dir, show, name + '.json'), JSON.stringify(obj));
  };
  put('a-show', 'long', { outlet: 'Stage', fullText: 'A Show opens. ' + words(400) });
  put('a-show', 'othershow', { outlet: 'Other', fullText: 'Different title entirely ' + words(400) });
  put('a-show', 'short', { outlet: 'Blog', fullText: words(20) });
  put('a-show', 'wrong', { outlet: 'Bad', fullText: words(500), wrongShow: true });
  put('a-show', 'roundup', { outlet: 'Round', fullText: words(500), isRoundupArticle: true });
  put('b-show', 'one', { outlet: 'X', fullText: 'B Show ' + words(200) });
  put('b-show', 'two', { outlet: 'Y', fullText: 'B Show ' + words(300) });
  return dir;
}

test('evidence keeps only usable reviews that name the show, longest first, capped', () => {
  const dir = fixture();
  const ev = loadReviewEvidence('a-show', { dir, chars: 100, title: 'A Show' });
  assert.equal(ev.length, 1);
  assert.match(ev[0].title, /Stage review/);
  assert.equal(ev[0].snippet.length, 100);
  assert.equal(loadReviewEvidence('b-show', { dir, max: 1, title: 'B Show' }).length, 1);
  assert.deepEqual(loadReviewEvidence('missing', { dir }), []);
  assert.deepEqual(loadReviewEvidence('../x', { dir }), []);
});

test('copy guard rejects a synopsis repeating review wording, passes an original one', () => {
  const dir = fixture();
  assert.equal(copiesReviewText('She finds w10 w11 w12 w13 w14 w15 and leaves.', 'a-show', { dir, title: 'A Show' }), true);
  assert.equal(copiesReviewText('A young woman returns home and confronts her estranged family.', 'a-show', { dir, title: 'A Show' }), false);
});

test('reviews-first ordering uses usable evidence, stable, review-less last', () => {
  const dir = fixture();
  const count = s => loadReviewEvidence(s.id, { dir, title: s.title }).length;
  const shows = [{ id: 'none-1', title: 'N' }, { id: 'a-show', title: 'A Show' }, { id: 'none-2', title: 'N2' }, { id: 'b-show', title: 'B Show' }];
  assert.deepEqual(sortReviewsFirst(shows, { count }).map(s => s.id), ['b-show', 'a-show', 'none-1', 'none-2']);
});

test('backfill workflow runs on a daily schedule with a small default limit', () => {
  const wf = fs.readFileSync(new URL('../.github/workflows/backfill-historical-metadata.yml', import.meta.url), 'utf8');
  assert.match(wf, /schedule:\s*\n\s*- cron: '[^']+'/);
  assert.match(wf, /checkout-review-texts/);
  assert.match(wf, /steps\.validate\.outcome == 'success'/); // unattended run never pushes unvalidated data
  assert.match(wf, /workflow_dispatch:[\s\S]*default: '15'/);
  assert.match(wf, /INPUT_LIMIT: \$\{\{ inputs\.limit \|\| '(\d+)' \}\}/);
  const lim = Number(wf.match(/inputs\.limit \|\| '(\d+)'/)[1]);
  assert.ok(lim > 0 && lim <= 30, `scheduled limit ${lim} must be small and non-zero`);
});
