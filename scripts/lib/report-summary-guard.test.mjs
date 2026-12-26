import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { checkReportSummary } = require('./report-summary-guard.js');

test('paused and blocked reports need a substantive summary', () => {
  for (const status of ['paused', 'blocked']) {
    for (const summary of ['x', 'blocked', 'a b', '....................', 'abcdefghijklmnopqrst']) {
      assert.equal(checkReportSummary({ status, summary }).valid, false, `${status}: ${summary}`);
    }
    for (const summary of ['Waiting for the deployment to finish.', 'Access is needed to check the live report.']) {
      assert.equal(checkReportSummary({ status, summary }).valid, true, `${status}: ${summary}`);
    }
  }
});

test('other statuses retain their existing summary rules', () => {
  for (const status of ['done', 'in-review']) assert.equal(checkReportSummary({ status, summary: 'x' }).valid, true);
});
