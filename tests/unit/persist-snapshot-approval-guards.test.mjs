// BRO-9080 class guard: "approved-fix drift" came back on 2026-12-29 because the collector writes review files through
// persistReviewSnapshot, a second write path that had neither of safeWriteReview's two protections: the pin on approved
// exclusions (BRO-8953) and the refusal of a page already set aside as junk (BRO-10085). The earlier guard
// (approved-fix-writer-coverage) only looked for scripts that CLEAR a flag; the collector cleared nothing, it put the
// page back that the approval was about. These tests drive the real writers.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { readReviewForUpdate, persistReviewSnapshot, renameReviewSnapshot } = require('../../scripts/lib/persist-review-snapshot.js');
const J = require('../../scripts/lib/junk-page-settlement.js');
const { approvedFixBinding } = require('../../scripts/lib/approved-fix-flag.js');
const { classifyRecord } = require('../../scripts/lib/approved-fix-drift.js');
const { collectCandidates, wayOut } = require('../../scripts/settle-junk-page-reviews.js');

const QUOTE = 'The evening is a warm and wonderfully acted family portrait that earns every one of its many laughs.';
const JUNK = 'Popular searches: listing, casting, acting, voiceover. Save, print, email this page to a friend today. '.repeat(8);
const SHOW = { id: 'test-show-2015', title: 'Test Show', category: 'broadway', venue: 'Test Theatre', openingDate: '2015-03-01' };
const REASON = 'BRO-10082 model vote: not a review of this show';

// Show lookups resolve against a fixture, never live data/shows.json.
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([SHOW]));

/** A review hidden by an approval about its stored page, as execute-approved-fix writes it. */
function hidden(extra = {}) {
  const d = {
    showId: SHOW.id, showTitle: SHOW.title, outletId: 'backstage', outlet: 'Backstage', criticName: 'Jane Critic', source: 'dtli',
    url: 'https://www.backstage.com/reviews/test-show', dtliExcerpt: QUOTE, publishDate: '2015-03-02',
    fullText: JUNK, contentTier: 'invalid', isNonReview: true, isNonReviewReason: REASON, ...extra,
  };
  const stamp = { fixId: 'f1', at: '2026-12-29T03:24:41.412Z', by: 'live-wrong-production-settler', boundTo: approvedFixBinding(d) };
  d.approvedFixes = [{ ...stamp, field: 'isNonReview', newValue: true }, { ...stamp, field: 'isNonReviewReason', newValue: REASON }];
  return d;
}
const setAside = () => J.setJunkPageAside(hidden(), { rule: 'nonReview', votes: { review: 3 } });

function onDisk(t, record) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'persist-approval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reviewDir = path.join(dir, 'review-texts');
  const file = `${SHOW.id}/backstage--jane-critic.json`;
  const fp = path.join(reviewDir, file);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(record));
  return { fp, file, reviewDir, read: () => JSON.parse(fs.readFileSync(fp, 'utf8')) };
}
const quiet = () => {};
const collect = (fp, edits) => persistReviewSnapshot({ filePath: fp, data: Object.assign(readReviewForUpdate(fp), edits) }, quiet);
const drift = (file, d) => classifyRecord(file, d).filter((x) => !x.explained);

test('the collector cannot store the page a vote set aside, nor anything read from it', (t) => {
  const f = onDisk(t, setAside());
  const r = collect(f.fp, { fullText: JUNK, contentTier: 'truncated', publishDate: 'February 6, 2012', criticName: 'Page Chrome', fetchAttempts: null });
  assert.equal(r.junkPageRefused, true);
  const d = f.read();
  assert.equal(d.fullText, null);
  assert.equal(d.publishDate, '2015-03-02');
  assert.equal(d.criticName, 'Jane Critic');
  assert.equal(d.needsRefetch, false);
  assert.deepEqual(drift(f.file, d), []);
});

test('a real page is still stored: one that holds the quote, and one that is simply another text', (t) => {
  for (const text of [`Test Show opened last night. ${QUOTE} It runs until May.`, 'Test Show is reviewed here at length. '.repeat(40)]) {
    const f = onDisk(t, setAside());
    assert.equal(collect(f.fp, { fullText: text, contentTier: 'truncated' }).junkPageRefused, undefined);
    assert.equal(f.read().fullText, text);
  }
});

test('a set-aside page that names the show may be the real review in other words: it is stored and not cleared again', (t) => {
  const text = 'Test Show has a fine second act and a tired first one. '.repeat(10);
  const aside = J.setJunkPageAside({ ...hidden(), approvedFixes: undefined, fullText: text }, { rule: 'nonReview', votes: { review: 3 } });
  const f = onDisk(t, aside);
  assert.equal(collect(f.fp, { fullText: text }).junkPageRefused, undefined);
  assert.equal(f.read().fullText, text);
  assert.equal(J.junkPageReturned(f.read(), SHOW), false);
});

test('an approval made since, for another reason, keeps a returned page out of the settler', () => {
  const back = { ...setAside(), fullText: JUNK };
  const later = { fixId: 'f2', at: '2026-12-30T00:00:00.000Z', boundTo: approvedFixBinding(back) };
  const d = { ...back, approvedFixes: [...back.approvedFixes, { ...later, field: 'isNonReview', newValue: true }, { ...later, field: 'isNonReviewReason', newValue: 'an interview' }] };
  assert.equal(J.junkPageCase(back, { rule: J.RETURNED_RULE, show: SHOW }).ok, true);
  assert.equal(J.junkPageCase(d, { rule: J.RETURNED_RULE, show: SHOW }).ok, false);
});

test('an approved exclusion survives persistReviewSnapshot, with its reason and tier', (t) => {
  const f = onDisk(t, hidden());
  const r = collect(f.fp, { isNonReview: false, isNonReviewReason: null, contentTier: 'truncated' });
  assert.deepEqual(r.pinnedApprovedExclusions.map((p) => p.field), ['isNonReview']);
  const d = f.read();
  assert.equal(d.isNonReview, true);
  assert.equal(d.isNonReviewReason, REASON);
  assert.equal(d.contentTier, 'invalid');
  assert.deepEqual(drift(f.file, d), []);
});

// The collector finds the byline midway: it renames the file, then writes the same record again at the new path.
function collectWithRename(f, edits) {
  const review = { filePath: f.fp, data: Object.assign(readReviewForUpdate(f.fp), edits) };
  const to = path.join(path.dirname(f.fp), 'backstage--page-byline.json');
  const renamed = renameReviewSnapshot(review, to, {}, quiet);
  Object.assign(review.data, edits);
  const written = persistReviewSnapshot(review, quiet);
  return { renamed, written, filePath: review.filePath, to, d: JSON.parse(fs.readFileSync(review.filePath, 'utf8')) };
}

test('a byline rename keeps an approved exclusion', (t) => {
  const f = onDisk(t, hidden());
  const r = collectWithRename(f, { criticName: 'Page Byline', isNonReview: false, isNonReviewReason: null, contentTier: 'truncated' });
  assert.equal(r.filePath, r.to);
  assert.equal(r.d.isNonReview, true);
  assert.equal(r.d.isNonReviewReason, REASON);
  assert.equal(r.d.contentTier, 'invalid');
  assert.deepEqual(drift(f.file, r.d), []);
});

test('the set-aside page cannot rename the file, nor be stored through the rename', (t) => {
  const f = onDisk(t, setAside());
  const r = collectWithRename(f, { fullText: JUNK, criticName: 'Page Byline', contentTier: 'truncated' });
  assert.equal(r.renamed.skipped, 'known-junk-page');
  assert.equal(fs.existsSync(r.to), false);
  assert.equal(r.written.junkPageRefused, true);
  assert.equal(r.d.fullText, null);
  assert.equal(r.d.criticName, 'Jane Critic');
});

test('a move to another show is not pinned: that is a new question about the review', (t) => {
  const f = onDisk(t, hidden());
  const to = path.join(f.reviewDir, 'other-show-2016', 'backstage--jane-critic.json');
  require('../../scripts/lib/review-write-guard.js').safeRenameReview(f.fp, to, { newData: { ...f.read(), isNonReview: false } });
  assert.equal(JSON.parse(fs.readFileSync(to, 'utf8')).isNonReview, false);
});

test('a flag nobody approved is still cleared', (t) => {
  const f = onDisk(t, { ...hidden(), approvedFixes: undefined });
  assert.equal(collect(f.fp, { isNonReview: false }).pinnedApprovedExclusions, undefined);
  assert.equal(f.read().isNonReview, false);
});

test('a row that already holds the set-aside page again is picked up and cleared on the stored vote, without a new one', (t) => {
  const back = { ...setAside(), fullText: JUNK, contentTier: 'truncated' };
  const f = onDisk(t, back);
  assert.equal(drift(f.file, back).length, 1, 'this is the drift the audit reported');
  const { rows } = collectCandidates({ shows: [SHOW], reviewDir: f.reviewDir });
  assert.deepEqual(rows.map((r) => r.rule), [J.RETURNED_RULE]);
  assert.equal(wayOut(back, SHOW, () => ({ ok: false })).how, 'replay');
  const next = J.setJunkPageAside(back, { rule: J.RETURNED_RULE, votes: { review: 3 }, again: true });
  assert.equal(next.fullText, null);
  assert.equal(next.needsRefetch, false);
  assert.deepEqual(drift(f.file, next), []);
});

test('a returned page is left alone when the vote no longer speaks for the quotes, or the file is locked', () => {
  const back = { ...setAside(), fullText: JUNK };
  assert.equal(J.junkPageReturned(back, SHOW), true);
  assert.equal(J.junkPageReturned({ ...back, dtliExcerpt: `${QUOTE} And a new line.` }, SHOW), false);
  assert.equal(J.junkPageReturned({ ...back, _locked: true }, SHOW), false);
  assert.equal(J.junkPageReturned({ ...back, fullText: 'Another text.' }, SHOW), false);
});

test('every writer that replaces a review file through writeReviewFileAtomic keeps approved exclusions', () => {
  // rename-crosswire.js puts back the exact contents it read before a failed rename. settle-hidden-sibling-reviews.js does
  // the same when a review is still held after the guarded write (BRO-10305); it writes nothing else this way.
  const RESTORES_AS_READ = new Set(['scripts/lib/rename-crosswire.js', 'scripts/settle-hidden-sibling-reviews.js']);
  const users = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); }
      else if (/\.(js|mjs)$/.test(e.name) && !/\.test\./.test(e.name) && fs.readFileSync(p, 'utf8').includes('writeReviewFileAtomic')) users.push(path.relative(root, p));
    }
  })(path.join(root, 'scripts'));
  assert.ok(users.includes('scripts/lib/persist-review-snapshot.js') && users.includes('scripts/lib/review-write-guard.js'));
  const bare = users.filter((f) => !RESTORES_AS_READ.has(f) && !fs.readFileSync(path.join(root, f), 'utf8').includes('keepApprovedExclusions('));
  assert.deepEqual(bare, [], 'call keepApprovedExclusions (approved-fix-writer-guards.js) before the atomic write');
});

test('the shared write code replaces a review file only through writeReviewFileAtomic', () => {
  // pendingPath: the _pending quarantine. tmp: writeReviewFileAtomic itself. sibPath: duplicate pointers of a renamed file's siblings.
  const ALLOWED = { 'scripts/lib/review-write-guard.js': ['pendingPath', 'sibPath', 'tmp'], 'scripts/lib/persist-review-snapshot.js': [] };
  for (const [f, allowed] of Object.entries(ALLOWED)) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    const raw = [...src.matchAll(/^(?! *(?:\*|\/\/)).*writeFileSync\((\w+)/gm)].map((m) => m[1]).sort();
    assert.deepEqual(raw, allowed, `${f}: a raw write skips the approval pin`);
  }
  const guard = fs.readFileSync(path.join(root, 'scripts/lib/review-write-guard.js'), 'utf8');
  for (const m of guard.matchAll(/^ +writeReviewFileAtomic\(/gm)) {
    assert.match(guard.slice(guard.lastIndexOf('\nfunction ', m.index), m.index), /keepApprovedExclusions\(/, 'every write in the guard pins first');
  }
});

test('every collector stops when the page is refused', () => {
  for (const f of ['collect-review-texts.js', 'collect-review-texts-v2.js', 'collect-showscore-reviews.js', 'collect-good-outlets.js']) {
    assert.match(fs.readFileSync(path.join(root, 'scripts', f), 'utf8'), /junkPageRefused/, f);
  }
});

test('a record with no showId is still matched to its show by folder, so the junk page stays refused', (t) => {
  const rec = setAside();
  delete rec.showId;
  delete rec.showTitle;
  const f = onDisk(t, rec);
  assert.equal(collect(f.fp, { fullText: JUNK, contentTier: 'truncated' }).junkPageRefused, true);
  assert.equal(f.read().fullText, null);
});
