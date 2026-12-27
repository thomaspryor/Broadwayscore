// BRO-9933: the stored-text footer trim for onceaweektheatre reviews. All text is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripOnceAWeekFooter, stripRecord } = require('./onceaweek-footer.js');
const { runScriptAllowProblem } = require('./run-script-allowlist.js');

const BODY = 'Placeholder sentence about an invented show.';
const cut = (tail) => stripOnceAWeekFooter(`${BODY}${tail}`);

test('cuts each stored footer shape', () => {
  for (const tail of [
    ' Until 9 July 2022 www.example.com Photo by A Person Some Tag',
    ' Until 25 January 2025 www.example.com Photos by A Person',
    '\n\nBooking until January 2026\n\nwww.example.com/x',
    '\n\nBooking until 13 February 2025\n\nexampleshow.com',
    ' Until 15 December 2012 Photo by A Person Written 4 October 2012',
    ' www.example.com Photos by A Person and B Person',
    '\n\nPhoto by A Person & B Person',
  ]) assert.equal(cut(tail), BODY, tail);
});

test('keeps review prose', () => {
  for (const tail of [
    '',
    ' Until 9 July 2022 the venue has a hit.',
    ' Until March 2025 audiences can catch it, and they should.\n\nwww.example.com',
    ' Photo by photo, the set tells the story. It is good.',
  ]) assert.equal(cut(tail), null, tail);
  assert.equal(stripOnceAWeekFooter(undefined), null);
});

test('a dated sentence before the real footer survives', () => {
  const prose = `${BODY} Until 5 June 2021 the venue was dark. It is back.`;
  assert.equal(stripOnceAWeekFooter(`${prose} Until 9 July 2022 www.example.com Photo by X`), prose);
});

test('record: skips locked rows, leaves a trim breadcrumb and fresh word count', () => {
  const d = { fullText: `${BODY} Until 9 July 2022 www.example.com Photo by X`, wordCount: 99 };
  assert.equal(stripRecord({ ...d, _locked: true }, 'now'), null);
  const out = stripRecord(d, 'now');
  assert.equal(out.wordCount, 6);
  assert.equal(out.fullTextTrimmed.toLength, BODY.length);
});

test('pending-fix plans may run the script', () => {
  assert.equal(runScriptAllowProblem('strip-onceaweek-footer.js'), null);
});
