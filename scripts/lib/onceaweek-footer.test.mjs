// BRO-9933: the stored-text footer trim for onceaweektheatre reviews.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stripOnceAWeekFooter } = require('./onceaweek-footer.js');
const { runScriptAllowProblem } = require('./run-script-allowlist.js');

const BODY = 'The cast ensure the revival’s overall success.';

test('cuts booking line, photo credit and tag list', () => {
  const stored = `${BODY} Until 9 July 2022 www.example.com Photo by A Person August Wilson Old Vic Theatre Ravi Deepres`;
  assert.equal(stripOnceAWeekFooter(stored), BODY);
});

test('accepts "Photos by"', () => {
  assert.equal(stripOnceAWeekFooter(`${BODY} Until 25 January 2025 www.example.com Photos by A Person Sean Foley`), BODY);
});

test('cuts "Booking until" followed by a website', () => {
  assert.equal(stripOnceAWeekFooter(`${BODY} Booking until January 2026 www.example.com Some Tag`), BODY);
});

test('leaves a clean body and prose without a photo credit alone', () => {
  assert.equal(stripOnceAWeekFooter(BODY), null);
  assert.equal(stripOnceAWeekFooter(`${BODY} Until 9 July 2022 the Old Vic has a hit.`), null);
  assert.equal(stripOnceAWeekFooter(undefined), null);
});

test('leaves a mid-article "Until <date>" followed by a long body alone', () => {
  assert.equal(stripOnceAWeekFooter(`${BODY} Until 9 July 2022 ${'more prose. '.repeat(60)}Photo by X`), null);
});

test('pending-fix plans may run the script', () => {
  assert.equal(runScriptAllowProblem('strip-onceaweek-footer.js'), null);
});
