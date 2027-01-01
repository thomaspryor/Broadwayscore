// BRO-7204: a wrongShow file the weekly blocker cleaner deletes must not be
// re-created by the next sweep (the slug-mismatch lifetime sweep re-filed a
// card for each new copy: Cabaret West End / Independent "Romeo + Juliet" was
// created 7 times, deleted 7 times). Run: node --test tests/unit/wrong-show-url-tombstones.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Fixture shows: the guard needs the URL to name ANOTHER show in shows.json.
const SHOWS_FIXTURE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bro7204-shows-')), 'shows.json');
fs.writeFileSync(SHOWS_FIXTURE, JSON.stringify([
  { id: 'bro7204-fixture-show', title: 'Cabaret at the Kit Kat Club', market: 'west-end', category: 'musical' },
  { id: 'bro7204-other-show', title: 'Cabaret at the Kit Kat Club', market: 'broadway', category: 'musical' },
  { id: 'romeo-juliet-2024', title: 'Romeo + Juliet', market: 'broadway', category: 'play' },
]));
process.env.SHOWS_JSON_PATH = SHOWS_FIXTURE;
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const tomb = require(path.join(ROOT, 'scripts/lib/wrong-show-url-tombstones.js'));
const { safeWriteReview } = require(path.join(ROOT, 'scripts/lib/review-write-guard.js'));
const { isStageableNewPath } = require(path.join(ROOT, 'scripts/lib/stage-review-texts.js'));

const SHOW = 'bro7204-fixture-show';
const BAD_URL = 'https://www.independent.co.uk/independentpremium/culture/romeo-juliet-winston-churchill-play-school-girls-b2358284.html';

// The real file the cleaner deleted on 2026-11-26 (review-texts 342e7c46da5), trimmed.
const JUNK = {
  showId: SHOW, outlet: 'The Independent', outletId: 'independent', criticName: 'Annabel Nugent',
  url: BAD_URL,
  westEndTheatreExcerpt: "It's rare to come across a production of Romeo and Juliet that stays true to Shakespeare's promise.",
  aggregatorStars: '4/5', scoreSource: 'westendtheatre-star-rating',
  contentTier: 'invalid', contentTierReason: 'Wrong show', wordCount: 0,
  wrongShow: true,
};
const RECREATE = {
  showId: SHOW, outlet: 'The Independent', outletId: 'independent', criticName: 'Annabel Nugent',
  url: BAD_URL, westEndTheatreExcerpt: JUNK.westEndTheatreExcerpt, aggregatorStars: '4/5',
};

function freshRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7204-rt-'));
  fs.mkdirSync(path.join(root, SHOW));
  tomb._resetTombstoneCacheForTest();
  return root;
}
const target = (root) => path.join(root, SHOW, 'independent--annabel-nugent.json');

test('cleaner deletes the junk file AND tombstones it; the sweep re-create is then refused', () => {
  const root = freshRoot();
  fs.writeFileSync(target(root), JSON.stringify(JUNK, null, 2));
  const out = execFileSync('node', [path.join(ROOT, 'scripts/clear-wrong-show-blockers.js'), '--apply'], {
    env: { ...process.env, REVIEW_TEXTS_DIR: root }, encoding: 'utf8',
  });
  assert.match(out, /Deleted: 1/);
  assert.equal(fs.existsSync(target(root)), false, 'junk file deleted');
  const ledgers = fs.readdirSync(path.join(root, tomb.TOMBSTONE_DIRNAME));
  assert.equal(ledgers.length, 1);
  assert.ok(isStageableNewPath(`${tomb.TOMBSTONE_DIRNAME}/${ledgers[0]}`), 'push action stages the ledger');

  tomb._resetTombstoneCacheForTest();
  const res = safeWriteReview(target(root), { ...RECREATE });
  assert.equal(res.wrote, false);
  assert.equal(res.skipped, 'wrong-show-tombstoned');
  assert.equal(fs.existsSync(target(root)), false, 'wrong-show file NOT resurrected');
});

// BRO-10129: a listing quote is real evidence unless the url itself names another show.
test('cleaner keeps a quoted file whose url does not name another show (the flag may be wrong)', () => {
  const root = freshRoot();
  const own = 'https://www.independent.co.uk/culture/theatre/cabaret-kit-kat-club-review-b1.html';
  fs.writeFileSync(target(root), JSON.stringify({ ...JUNK, url: own }, null, 2));
  const out = execFileSync('node', [path.join(ROOT, 'scripts/clear-wrong-show-blockers.js'), '--apply'], {
    env: { ...process.env, REVIEW_TEXTS_DIR: root }, encoding: 'utf8',
  });
  assert.match(out, /Deleted: 0/);
  assert.equal(fs.existsSync(target(root)), true);
});

test('url variants (scheme, www, query, trailing slash) hit the same tombstone', () => {
  const root = freshRoot();
  tomb.writeTombstoneRun([{ showId: SHOW, url: BAD_URL, reason: 'test' }], { reviewTextsDir: root, runLabel: 't' });
  const variant = BAD_URL.replace('https://www.', 'http://') + '/?utm_source=x#top';
  const res = safeWriteReview(target(root), { ...RECREATE, url: variant });
  assert.equal(res.skipped, 'wrong-show-tombstoned');
});

test('a tombstone alone does not block: the url must also name another show', () => {
  const root = freshRoot();
  const own = 'https://www.independent.co.uk/culture/theatre/cabaret-kit-kat-club-review-b1.html';
  tomb.writeTombstoneRun([{ showId: SHOW, url: own, reason: 'test' }], { reviewTextsDir: root, runLabel: 'o' });
  assert.notEqual(safeWriteReview(target(root), { ...RECREATE, url: own }).wrote, false,
    'a false-positive wrongShow deletion of a real review is not made permanent');
  assert.equal(tomb.shouldRefuseTombstonedCreate({ fileExists: false, showId: SHOW, data: { url: own },
    tombstones: tomb.loadTombstoneSet(root), namesOtherShow: () => null }), null);
});

test('scope: other urls, other shows, existing files, manual clear and retraction all still write', () => {
  const root = freshRoot();
  fs.mkdirSync(path.join(root, 'bro7204-other-show'));
  tomb.writeTombstoneRun([{ showId: SHOW, url: BAD_URL, reason: 'test' }], { reviewTextsDir: root, runLabel: 'a' });

  const other = path.join(root, SHOW, 'independent--someone-else.json');
  assert.notEqual(safeWriteReview(other, { ...RECREATE, criticName: 'Someone Else', url: 'https://www.independent.co.uk/culture/cabaret-review-b1.html' }).wrote, false);

  const otherShow = path.join(root, 'bro7204-other-show', 'independent--annabel-nugent.json');
  assert.notEqual(safeWriteReview(otherShow, { ...RECREATE, showId: 'bro7204-other-show' }).wrote, false, 'tombstone is per show');

  fs.writeFileSync(target(root), JSON.stringify({ ...JUNK, wrongShow: false }, null, 2));
  assert.notEqual(safeWriteReview(target(root), { ...RECREATE }).wrote, false, 'existing file is never blocked');
  fs.unlinkSync(target(root));

  assert.notEqual(safeWriteReview(target(root), { ...RECREATE, wrongShowManualClear: true }).wrote, false, 'human manual clear passes');
  fs.unlinkSync(target(root));

  assert.notEqual(safeWriteReview(target(root), { ...RECREATE, wrongShowOverride: true }).wrote, false, 'canonical override clear passes');
  fs.unlinkSync(target(root));

  const jointText = 'A double review. ' + 'Cabaret at the Kit Kat Club returns with a new Emcee and the same dread. '.repeat(4);
  assert.notEqual(safeWriteReview(target(root), { ...RECREATE, fullText: jointText }).wrote, false, 'text naming this show passes');
  fs.unlinkSync(target(root));

  tomb.writeTombstoneRun([{ showId: SHOW, url: BAD_URL, op: 'retract', reason: 'false positive' }],
    { reviewTextsDir: root, runLabel: 'b', now: new Date(Date.now() + 1000) });
  assert.notEqual(safeWriteReview(target(root), { ...RECREATE }).wrote, false, 'retracted tombstone no longer blocks');
});

test('sparse checkout without the ledger dir still reads tombstones from git', () => {
  const root = freshRoot();
  tomb.writeTombstoneRun([{ showId: SHOW, url: BAD_URL, reason: 'test' }], { reviewTextsDir: root, runLabel: 's' });
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'ignore' });
  git('init', '-q'); git('add', '.');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'ledger');
  fs.rmSync(path.join(root, tomb.TOMBSTONE_DIRNAME), { recursive: true });
  tomb._resetTombstoneCacheForTest();
  assert.ok(tomb.loadTombstoneSet(root).has(tomb.tombstoneKey(SHOW, BAD_URL)));
});

test('a ledger written after the first read is picked up by the same process', () => {
  const root = freshRoot();
  assert.notEqual(safeWriteReview(target(root), { ...RECREATE }).wrote, false);
  fs.unlinkSync(target(root));
  fs.mkdirSync(path.join(root, tomb.TOMBSTONE_DIRNAME), { recursive: true });
  // Written by another process (no in-process cache reset): only the dir mtime changes.
  fs.writeFileSync(path.join(root, tomb.TOMBSTONE_DIRNAME, 'other-run.jsonl'),
    JSON.stringify({ showId: SHOW, url: BAD_URL, at: new Date().toISOString(), reason: 'test' }) + '\n');
  assert.equal(safeWriteReview(target(root), { ...RECREATE }).skipped, 'wrong-show-tombstoned');
});

test('sparse fallback works when review-texts is a subdirectory of the repo', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7204-repo-'));
  const root = path.join(repo, 'data', 'review-texts');
  fs.mkdirSync(path.join(root, SHOW), { recursive: true });
  tomb.writeTombstoneRun([{ showId: SHOW, url: BAD_URL, reason: 'test' }], { reviewTextsDir: root, runLabel: 'sub' });
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'ignore' });
  git('init', '-q'); git('add', '.');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'ledger');
  fs.rmSync(path.join(root, tomb.TOMBSTONE_DIRNAME), { recursive: true });
  tomb._resetTombstoneCacheForTest();
  assert.ok(tomb.loadTombstoneSet(root).has(tomb.tombstoneKey(SHOW, BAD_URL)));
});

test('missing ledger everywhere: guard is a no-op (fresh clone, worktree without review-texts)', () => {
  const root = freshRoot();
  assert.equal(tomb.loadTombstoneSet(root).size, 0);
  assert.notEqual(safeWriteReview(target(root), { ...RECREATE }).wrote, false);
});

test('query-identified URLs keep their identity (NYT treview.html?res=, story.asp?ID=)', () => {
  const a = 'http://theater.nytimes.com/mem/theater/treview.html?res=9E07E3D7113FF932A35752C1A9649C8B63';
  const b = 'http://theater.nytimes.com/mem/theater/treview.html?_r=1&amp;res=9f05e6de163bf931a25754c0a9679c8b63';
  assert.notEqual(tomb.normalizeTombstoneUrl(a), tomb.normalizeTombstoneUrl(b));
  assert.equal(tomb.normalizeTombstoneUrl(a), tomb.normalizeTombstoneUrl(a.replace('http://', 'https://www.') + '&utm_source=x'));
  assert.notEqual(tomb.normalizeTombstoneUrl('http://www.lightingandsoundamerica.com/news/story.asp?ID=TDYA92'),
    tomb.normalizeTombstoneUrl('http://www.lightingandsoundamerica.com/news/story.asp?ID=-B7FU5'));
});
