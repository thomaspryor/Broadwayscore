// BRO-8859: the owner part of the digest never says "none" on a failed read, and carries no monitor ids or link-source names.
// LIVE-DATA-LANE: requires send-morning-digest.js, which opens data/audit bot ledgers at load.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const NOW = new Date('2026-12-06T12:00:00Z');

test('a failed decisions read never prints "No decisions needed" or "Nothing needs your attention"', () => {
  const { buildHtmlParts } = require('../send-morning-digest.js');
  for (const flag of ['decisionsReadFailed', 'boardWaitingUnknown']) {
    const parts = buildHtmlParts({ sections: { [flag]: true }, now: NOW });
    assert.doesNotMatch(parts.body, /No decisions needed/i, flag);
    assert.doesNotMatch(parts.body, /Nothing needs your attention/i, flag);
    assert.match(parts.body, /Couldn't check for decisions/, flag);
  }
});

test('a successful read with no decisions still says so', () => {
  const { buildHtmlParts } = require('../send-morning-digest.js');
  const parts = buildHtmlParts({ sections: {}, now: NOW });
  assert.doesNotMatch(parts.body, /Couldn't check for decisions/);
});

test('monitor ids and link-source names stay out of the owner body and reach the report', () => {
  const { buildHtmlParts } = require('../send-morning-digest.js');
  const sections = {
    reviewTextsRecovery: { bannerText: 'Review texts: COMMON_CRAWL and WAYBACK_CDX lookups failed; gap-recovery-owner-batch.md in your claude-outputs folder', items: [], moreCount: 0 },
    health: { errors: [], warns: [], queued: [{ conditionKey: 'corpus-drift:monitor-only', info: true,
      title: 'Data-quality monitors drifting from baseline: 25 (aggregator-truth, regex-fp)' }] },
  };
  const parts = buildHtmlParts({ sections, autofixRows: [], now: NOW });
  for (const re of [/COMMON_CRAWL/, /WAYBACK_CDX/, /claude-outputs/, /aggregator-truth/, /monitors drifting/i]) {
    assert.doesNotMatch(parts.body, re, `owner body leaked ${re}`);
  }
  assert.match(parts.report || '', /COMMON_CRAWL/);
  assert.match(parts.report || '', /aggregator-truth/);
});

test('the subject and a non-empty decision list also admit an incomplete read', () => {
  const { buildSubject, buildHtmlParts } = require('../send-morning-digest.js');
  assert.match(buildSubject({ decisionsUnknown: true, now: NOW }), /couldn't check decisions/);
  assert.doesNotMatch(buildSubject({ decisionsUnknown: true, now: NOW }), /nothing needs you/);
  assert.match(buildSubject({ now: NOW }), /nothing needs you/);
  const needsYou = { bannerText: 'x', items: [{ title: 'BRO-1 pick', url: 'https://linear.app/x' }], moreCount: 0 };
  const parts = buildHtmlParts({ sections: { needsYou, decisionsReadFailed: true }, now: NOW });
  assert.match(parts.body, /may be incomplete/);
});
