// BRO-10100 / Sentry 7921577142: "await is only valid in async functions" on
// season pages is a bot evaluating a script into the page, not our code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyIssue } = require('../../scripts/lib/sentry-triage-classify.js');

const page = 'https://broadwayscorecard.com/browse/2013-2014-broadway-season';
const issue = {
  title: 'SyntaxError: await is only valid in async functions and the top level bodies of modules',
  culprit: '?(browse/2013-2014-broadway-season)',
  count: '4',
  userCount: '4',
};
const event = (frame) => ({ entries: [{ type: 'exception', data: { values: [{ stacktrace: { frames: [frame] } }] } }] });
const frame = { filename: '/browse/2013-2014-broadway-season', absPath: page, function: null, lineNo: 1, colNo: 1 };

test('the real event shape is noise', () => {
  assert.equal(classifyIssue(issue, event(frame)).noise, true);
});

test('the same error inside our bundle, or past column 1, stays real', () => {
  const bundle = { ...frame, filename: '/_next/static/chunks/a.js', absPath: 'https://broadwayscorecard.com/_next/static/chunks/a.js' };
  assert.equal(classifyIssue(issue, event(bundle)).noise, false);
  assert.equal(classifyIssue(issue, event({ ...frame, colNo: 412 })).noise, false);
  assert.equal(classifyIssue({ ...issue, userCount: '500' }, event(frame)).noise, false);
  assert.equal(classifyIssue({ ...issue, title: "SyntaxError: Unexpected token '?'" }, event(frame)).noise, false);
  const two = { entries: [{ type: 'exception', data: { values: [{ stacktrace: { frames: [frame, frame] } }] } }] };
  assert.equal(classifyIssue(issue, two).noise, false);
});
