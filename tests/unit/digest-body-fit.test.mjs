import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { fitDigestBody } = require('../../scripts/lib/digest-body-fit.js');
const { assertBodyInvariants, bodyVisibleChars, BODY_TEXT_BUDGET } = require('../../scripts/lib/digest-content-invariants.js');

test('a short body is byte-for-byte unchanged, with no duplicated report blocks', () => {
  const body = '<p>A quiet morning.</p>';
  assert.deepEqual(fitDigestBody(body, [{ html: body, compactHtml: '<p>Quiet.</p>' }]), { body, reportBlocks: [] });
});

test('counts the whole body and moves complete informational blocks before owner decisions', () => {
  const action = '<p>Needs your attention: <a href="https://example.org/answer?choice=A&amp;id=1">Answer</a></p>';
  const detail = `<div><p>${'Board detail. '.repeat(650)}</p></div>`;
  const compact = '<p>Board summary. Full details are in the report.</p>';
  const body = action + detail;
  assert.equal(assertBodyInvariants(body).ok, false);
  const out = fitDigestBody(body, [
    { html: detail, compactHtml: compact },
    { html: action, compactHtml: '<p>Decision summary.</p>' },
  ]);
  assert.equal(out.body, action + compact);
  assert.deepEqual(out.reportBlocks, [detail]);
  assert.equal(assertBodyInvariants(out.body).ok, true);
});

test('does not duplicate details already in the report or apply larger alternatives', () => {
  const detail = `<p>${'x'.repeat(BODY_TEXT_BUDGET)}</p>`;
  const body = '<p>Header</p>' + detail;
  const out = fitDigestBody(body, [
    { html: '<p>Header</p>', compactHtml: '<p>A longer header</p>' },
    { html: detail, compactHtml: '<p>Short</p>', alreadyInReport: true },
  ]);
  assert.equal(out.body, '<p>Header</p><p>Short</p>');
  assert.deepEqual(out.reportBlocks, []);
});

test('stops at the budget and preserves essential content when no shorter rendering fits', () => {
  const body = `<p>${'x'.repeat(BODY_TEXT_BUDGET)}</p>`;
  assert.equal(bodyVisibleChars(body), BODY_TEXT_BUDGET);
  assert.equal(fitDigestBody(body, [{ html: body, compactHtml: '' }]).body, body);
  const essential = body + '<p>Must stay visible</p>';
  const out = fitDigestBody(essential, [{ html: '<p>Not present</p>', compactHtml: '' }]);
  assert.equal(out.body, essential);
  assert.equal(assertBodyInvariants(out.body).ok, false, 'oversized essential content must still alert');
});
