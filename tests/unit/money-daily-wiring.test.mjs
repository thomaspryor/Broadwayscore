// BRO-9377: the daily money jobs. The SEC Form D search runs with the daily gaps research (not only Saturdays),
// even when research fails, and its ledger is committed; the speed report alerts once a day and its ledgers
// are committed in the same job.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const read = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');

describe('daily money workflow wiring', () => {
  it('deep-research-commercial runs the EDGAR search daily, after research, and stages its ledger', () => {
    const text = read('deep-research-commercial.yml');
    const steps = yaml.load(text).jobs.research.steps;
    const names = steps.map((s) => s.name);
    const i = names.findIndex((n) => /Search EDGAR for Form D/.test(n || ''));
    assert.ok(i > names.indexOf('Run Deep Research'), 'EDGAR step must follow research');
    assert.ok(i < names.indexOf('Commit pending results'), 'EDGAR step must precede the commit');
    const s = steps[i];
    assert.match(s.if, /!cancelled\(\)/);
    assert.match(s.if, /inputs\.redispatched == true\b/);
    assert.match(s.if, /github\.event_name == 'schedule'/);
    assert.match(s.run, /search-edgar-form-d\.js --max-minutes=12/);
    assert.equal(s['continue-on-error'], true);
    const commit = steps.find((x) => x.name === 'Commit pending results');
    assert.match(commit.run, /data\/audit\/edgar-form-d-searched\.json/);
  });
  it('commercial-pending-daily runs the speed alert and closing audit before its commit, staging the ledgers', () => {
    const steps = yaml.load(read('commercial-pending-daily.yml')).jobs['verified-apply'].steps;
    const names = steps.map((s) => s.name);
    const commitIdx = names.indexOf('Commit pending queue and rejected log');
    const speed = steps.findIndex((s) => /money-speed-report\.js --alert/.test(s.run || ''));
    const closing = steps.findIndex((s) => /audit-closing-date-claims\.js/.test(s.run || ''));
    assert.ok(speed > -1 && speed < commitIdx);
    assert.ok(closing > -1 && closing < commitIdx);
    // BRO-10083: the closing audit needs the held articles, or it scans nothing and files no card.
    const texts = steps.findIndex((s) => /checkout-review-texts/.test(s.uses || ''));
    assert.ok(texts > -1 && texts < closing, 'review-texts are checked out before the closing audit');
    assert.equal(steps[texts].if, steps[closing].if);
    assert.equal(steps[texts]['continue-on-error'], true);
    assert.match(steps[closing].run, /--alert\b/);
    assert.ok(steps[closing].run.includes(`steps.${steps[texts].id}.outcome }}" = "success"`), 'no alert decision after a failed checkout');
    assert.ok(steps[closing].env.LINEAR_API_KEY, 'LINEAR_API_KEY');
    assert.ok(steps[speed].env.LINEAR_API_KEY, 'LINEAR_API_KEY');
    // The alert is an 'auto' worker card: no owner-email secrets in this workflow (pending-verify-policy.test.mjs).
    for (const k of ['RESEND_API_KEY', 'OWNER_EMAIL']) assert.ok(!steps[speed].env[k] && !steps[closing].env[k], k);
    for (const f of ['data/money-news-ledger.json', 'data/audit/alert-ledger.json', 'data/audit/alert-router-attempts.jsonl', 'data/audit/alert-digest-queue.json']) {
      assert.ok(steps[commitIdx].run.includes(f), f);
    }
  });
});
