// BRO-9418: <img> markup leaked into review text is cut, prose is not, and no save path can store it again.
import './shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripLeakedImgMarkup: strip, hasLeakedImgMarkup, stripLeakedImgRecord } = require('./leaked-img-markup.js');
const { sanitizeReviewRecord } = require('./review-url-entity-decode.js');
const { preCleanForStorage } = require('./stored-text-form.js');
const { safeWriteReview } = require('./review-write-guard.js');

const SRCSET = 'srcset="https://x.test/a.jpg 300w, https://x.test/b.jpg 1024w" sizes="(max-width: 300px) 100vw, 300px"';
const IMG = `<img decoding="async" class="size-medium wp-image-1" src="https://x.test/a.jpg" alt="" width="300" ${SRCSET} />`;

test('whole tags go, the words and paragraph breaks around them stay', () => {
  assert.equal(strip(`One.\n\n${IMG}\n\nTwo.`), 'One.\n\nTwo.');
  assert.equal(strip(`One. ${IMG} Two. ${IMG}Three.`), 'One. Two. Three.');
  assert.equal(strip(`One.\n\n${IMG} ${IMG} Two.`), 'One.\n\nTwo.');
  assert.equal(strip(`One${IMG}, two.`), 'One, two.');
  assert.equal(strip(`${IMG} One.`), 'One.');
  assert.equal(strip(`One. ${IMG}`), 'One.');
});

test('unescaped quotes and > inside attribute values do not end the tag', () => {
  const alt = `<img src="https://x.test/a.jpg" alt="The cast of "Cats: 'The Jellicle Ball'" at PAC." class="wp-image-7"/>`;
  assert.equal(strip(`Before. ${alt} After "quoted" words.`), 'Before. After "quoted" words.');
  const jet = '<img data-attachment-id="3" data-image-meta="{"aperture":"0","iso":"0"}" data-image-description="<p>Photo > credit</p>\n" src="https://x.test/a.jpg" />';
  assert.equal(strip(`Before. ${jet} After.`), 'Before. After.');
});

test('a tag tail whose opening was cut goes; the caption in front of it stays', () => {
  assert.equal(strip(`A play. (Photo: Jo Doe)" height="17" width="25" ${SRCSET}> The cast is fine.`), 'A play. (Photo: Jo Doe) The cast is fine.');
  assert.equal(strip(`A. " data-image-caption="" data-large-file="https://x.test/l.jpg" src="https://x.test/a.jpg" ${SRCSET} /> B.`), 'A. B.');
});

test('a tag that lost its > still ends at the slash, and a bare <img> glued to a sentence goes', () => {
  assert.equal(strip('<img src="https://x.test/a.jpg" alt="" class="wp-image-2" / “Rock” is new.'), '“Rock” is new.');
  assert.equal(strip('Enough. <img>The story.'), 'Enough. The story.');
  assert.equal(strip('The end is near. <img src="https://x.test/a.jpg" alt="Two actors" width="150"'), 'The end is near.');
});

test('single quotes, and a tag nested in a broken one, are cut in one call', () => {
  assert.equal(strip("One. <img src='https://x.test/a.jpg' alt='The boy' /> Two."), 'One. Two.');
  assert.equal(strip('Before. <img src="https://x.test/a.jpg" alt="x" <img src="https://x.test/b.jpg" /> /> After.'), 'Before. After.');
});

test('prose is never cut on a guess', () => {
  for (const t of [
    'Prose with <img> inside',
    'She said "a = b" and left. 5 > 3 and 2 < 3.',
    'He wrote <img src="broken and then the review went on "for ever" and ever.',
    '<a href="https://x.test" class="link">a link</a> stays',
    'Great show. (Photo)" srcset="https://x.test/a.jpg 300w The cast shines, ending with "bravo."',
    'Good. <img src="https://x.test/a.jpg The cast shines in "Rent" / "Hair" and more.',
    'Good. <img src="https://x.test/a.jpg" alt="The cast shines, ending with a "bravo"',
    'Good. <img src="https://x.test/a.jpg" alt="The cast shines in "Rent" / "Hair" and more.',
    `Good. <img alt="broken ${'The cast is magnificent. '.repeat(15)} She said "bravo" class="star"> End.`,
    'Good. <img alt="broken The show at <a href="https://x.test">the theater</a> is great.',
    'Good. <img alt="A photo that never closes\n\nThe cast shines." class="x" /> End.',
  ]) assert.equal(strip(t), t);
  const clean = { fullText: 'A fine play.' };
  assert.equal(stripLeakedImgRecord(clean), clean);
  assert.equal(strip(undefined), undefined);
});

test('an unclosed or repetitive tag cannot hang the scan', () => {
  // CPU time: on a busy CI runner the wall clock also counts other test files (7.8s on a loaded machine for 1.3s of CPU).
  // Load inflates CPU time too: 1.8s alone was over 4s in a full landing run (refused land 52860854756). Without the scan caps it is 12s or more.
  const t0 = process.cpuUsage();
  strip('<img ' + 'a="x" '.repeat(40000));
  strip('<img alt="' + '" x'.repeat(40000));
  strip('srcset=' + '" a="x"'.repeat(40000));
  strip('<img src="x" '.repeat(5000));
  const { user, system } = process.cpuUsage(t0);
  const ms = Math.round((user + system) / 1000);
  assert.ok(ms < 9000, `took ${ms}ms of CPU`);
});

const rec = () => ({
  showId: 'fela-2009', outlet: 'Front Row Center', outletId: 'front-row-center', criticName: 'Jo Doe', url: 'https://x.test/fela',
  fullText: `Fela is a joy from start to finish.\n\n${IMG}\n\nThe band never stops.`, wordCount: 40, contentTier: 'complete',
  assignedScore: 82, llmScore: { score: 82 }, publishDate: '2009-11-24',
});

test('a record keeps its scores, is not queued for a rescore, and records the exact text it replaced', () => {
  const d = rec();
  const out = stripLeakedImgRecord(d, '2026-12-28T00:00:00.000Z');
  assert.equal(out.fullText, 'Fela is a joy from start to finish.\n\nThe band never stops.');
  assert.equal(out.wordCount, 12);
  assert.equal('textWordCount' in out, false);
  assert.equal(out.fullTextTrimmed.fromLength, d.fullText.length);
  assert.equal(out.fullTextTrimmed.priorFullTextHash, createHash('sha256').update(d.fullText).digest('hex'));
  assert.equal(out.fullTextTrimmed.toLength, out.fullText.length);
  assert.equal(out.assignedScore, 82);
  assert.equal(out.needsRescore, undefined);
  const locked = { ...d, _locked: true };
  assert.equal(stripLeakedImgRecord(locked), locked);
});

test('a leading tag exposed by the cut goes too, and the breadcrumb names the final text', () => {
  const out = stripLeakedImgRecord({ fullText: `${IMG}<br> Hello world.`, textWordCount: 10 });
  assert.equal(out.fullText, 'Hello world.');
  assert.equal(out.fullTextTrimmed.toLength, 12);
  assert.equal(out.textWordCount, 2);
  const only = { fullText: IMG };
  assert.equal(stripLeakedImgRecord(only), only);
});

test('class guard: fetch cleaning and every save path refuse the markup', () => {
  assert.ok(!hasLeakedImgMarkup(preCleanForStorage(rec().fullText)));
  const escaped = rec().fullText.replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  assert.ok(!hasLeakedImgMarkup(preCleanForStorage(escaped)));
  assert.ok(!hasLeakedImgMarkup(sanitizeReviewRecord(rec()).fullText));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9418-'));
  try {
    const f = path.join(dir, 'fela-2009', 'front-row-center--jo-doe.json');
    fs.mkdirSync(path.dirname(f));
    fs.writeFileSync(f, JSON.stringify(rec()));
    assert.ok(safeWriteReview(f, rec()).wrote);
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(!hasLeakedImgMarkup(d.fullText));
    assert.deepEqual([d.assignedScore, d.needsRescore, d.wrongShow], [82, undefined, undefined]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the cleanup script writes in place, covers _pending, and refuses above --max', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9418-'));
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'strip-leaked-img-markup.js');
  const run = (...a) => execFileSync(process.execPath, [script, ...a], { env: { ...process.env, REVIEW_TEXTS_DIR: dir }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const files = ['fela-2009', '_pending/fela-2009'].map((s) => path.join(dir, s, 'front-row-center--jo-doe.json'));
    for (const f of files) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(rec())); }
    const lockedFile = path.join(dir, 'fela-2009', 'locked--x.json');
    fs.writeFileSync(lockedFile, JSON.stringify({ ...rec(), _locked: true }));
    assert.throws(() => run('--apply'));
    assert.throws(() => run('--apply', '--max=1'));
    assert.ok(hasLeakedImgMarkup(JSON.parse(fs.readFileSync(files[0], 'utf8')).fullText));
    assert.match(run('--apply', '--max=2'), /applied: 2 row\(s\), 0 failed/);
    for (const f of files) {
      const d = JSON.parse(fs.readFileSync(f, 'utf8'));
      assert.ok(!hasLeakedImgMarkup(d.fullText));
      assert.deepEqual([d.assignedScore, d.llmScore, d.needsRescore, d._allowTextShrink], [82, { score: 82 }, undefined, undefined]);
    }
    assert.match(run(), /locked--x\.json \(locked\)\s+dry run: 0 row\(s\), 1 left/);
    assert.deepEqual(JSON.parse(fs.readFileSync(lockedFile, 'utf8')), { ...rec(), _locked: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
