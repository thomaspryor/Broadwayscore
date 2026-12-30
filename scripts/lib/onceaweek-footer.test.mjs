// BRO-9933: the stored-text footer trim for onceaweektheatre reviews. All text is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripOnceAWeekFooter, stripRecord, trimAndRegrade } = require('./onceaweek-footer.js');
const { isIntentionalClear } = require('./review-write-guard.js');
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
    ' Until 9 July 2022 www.example.com has tickets. The invented show is a joy',
    " Until 9 July 2022 www.example.com calls it 'great.' Go see it",
    ' www.example.com Photo by A Person. The invented show is a joy.',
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
  // A push restore must not put the footer back; a different text of the same length still counts as richer.
  assert.equal(isIntentionalClear('fullText', out, d), true);
  assert.equal(isIntentionalClear('fullText', out, { ...d, fullText: 'x'.repeat(d.fullText.length) }), false);
});

test('re-grades the tier and queues a rescore only for a score made under the truncated warning', () => {
  const prose = 'The invented show moves briskly and the cast of placeholders is strong throughout the evening. '.repeat(25).trim();
  const row = (status) => ({
    outletId: 'onceaweektheatre', contentTier: 'truncated', assignedScore: 70, scoreSource: 'llm-v6',
    llmMetadata: { textSource: { type: 'fullText', status } },
    fullText: `${prose} Until 9 July 2022 www.example.com Photo by A Person Some Tag`,
  });
  const at = '2026-12-30T00:00:00.000Z';
  const hedged = trimAndRegrade(row('truncated'), at);
  assert.equal(hedged.contentTier, 'complete');
  assert.equal(hedged.needsRescore, true);
  assert.equal(hedged.assignedScore, 70);
  assert.equal(trimAndRegrade(row('complete'), at).needsRescore, undefined);
});

test('pending-fix plans may run the script', () => {
  assert.equal(runScriptAllowProblem('strip-onceaweek-footer.js'), null);
});
