// BRO-5243: AP wire reviews filed under WSJ (online.wsj.com/article/AP<id>)
// were scored as WSJ Tier-1 reviews; two had no fullText for the text signals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { detectAPContent } = require('../../scripts/lib/ap-wire-detect.js');

// Invented placeholder prose, not review text.
const BODY = 'The revival opens on a bare stage and the cast works hard all night long. '.repeat(10);

test('an AP wire id in the URL marks AP copy, even with no fullText', () => {
  assert.equal(detectAPContent(null, 'https://online.wsj.com/article/AP216f8806ddad4b8b9837a6702e4abcde.html'), true);
  assert.equal(detectAPContent('', 'http://online.wsj.com/article/AP0f81b3d24e44422db6feb5b187e37a66.html?mod=x'), true);
});

test('real WSJ URLs and ordinary text are not AP', () => {
  for (const url of [
    'https://www.wsj.com/articles/leopoldstadt-review-tom-stoppard-eb586d98',
    'https://online.wsj.com/article/SB10001424052702304185104579435110384195896.html',
    'https://www.wsj.com/articles/review-of-wolf-hall-now-on-broadway-1428631502',
  ]) assert.equal(detectAPContent(BODY + 'Mr. Critic is the paper’s drama critic.', url), false, url);
  assert.equal(detectAPContent(null, null), false);
});

test('existing byline signal still fires', () => {
  assert.equal(detectAPContent('By Mark Kennedy, AP\n' + BODY), true);
});

// BRO-10429: three real reviews stayed hidden as "AP copy" after the collector replaced the AP text with the outlet's own.
const { isStaleApMark } = require('../../scripts/lib/ap-wire-detect.js');
const words = (seed) => Array.from({ length: 300 }, (_, i) => `${seed}${(i * 7) % 113}x${i}`).join(' ');
const AP_TEXT = `NEW YORK (AP) ${words('wire')}`;
const AP = { criticName: 'Mark Kennedy', fullText: AP_TEXT };
const marked = (over) => ({ criticName: 'Pat Example', outletId: 'queerty', isSyndicatedDuplicate: true, _apContentDetected: true, url: 'https://example.com/r', fullText: words('own'), ...over });

test('an AP mark is stale once the file holds the outlet\'s own review', () => {
  assert.equal(isStaleApMark(marked(), AP), true);
});

test('an AP mark stays on a real copy, a stub, an AP byline, or an unreadable primary', () => {
  assert.equal(isStaleApMark(marked({ fullText: AP_TEXT.slice(20) }), AP), false, 'copy without the dateline');
  assert.equal(isStaleApMark(marked({ fullText: 'Short blurb.' }), AP), false, 'stub');
  assert.equal(isStaleApMark(marked({ fullText: `By Mark Kennedy, AP\n${words('own')}` }), AP), false, 'AP byline');
  assert.equal(isStaleApMark(marked(), null), false, 'no primary to compare with');
  assert.equal(isStaleApMark(marked(), { ...AP, fullText: words('chat') }), false, 'primary holds another article');
  assert.equal(isStaleApMark(marked({ criticName: 'Mark Kennedy' }), AP), false, 'the same AP critic');
  assert.equal(isStaleApMark(marked({ _apContentDetected: undefined }), AP), false, 'marked for another reason');
});
