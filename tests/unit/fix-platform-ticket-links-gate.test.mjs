/**
 * BRO-8692 — fix-platform-ticket-links.yml runs every Monday, but only the
 * free SeatPlan step runs weekly. Steps that spend BD/SB/ScrapingDog credits
 * stay monthly behind the gate's `paid` output.
 *
 * Pins:
 *  (a) every step that gets a paid scraper secret, sets up Playwright, or
 *      commits the scraper-spend ledger is gated on `paid == 'true'`
 *      (a new paid step without it would spend weekly instead of monthly);
 *  (b) the SeatPlan step is not gated on `paid` and runs unless cancelled;
 *  (c) the ledger step keeps always() (it must run after a failed paid step);
 *  (d) the gate always emits run=true and writes paid=false explicitly;
 *  (e) the schedule fires every Monday.
 *
 * Parsed with js-yaml like tests/unit/test-yml-code-only-jobs.test.mjs.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');

const ROOT = join(import.meta.dirname, '..', '..');
const WF = yaml.load(readFileSync(join(ROOT, '.github', 'workflows', 'fix-platform-ticket-links.yml'), 'utf8'));
const steps = WF.jobs['fix-links'].steps;
const PAID = "needs.gate.outputs.paid == 'true'";
const PAID_SECRET = /secrets\.(SCRAPINGBEE_API_KEY|SCRAPINGDOG_API_KEY|BRIGHTDATA_TOKEN|BROWSERBASE_API_KEY)/;

const isPaid = s =>
  PAID_SECRET.test(JSON.stringify(s.env || {})) ||
  /setup-playwright|commit-scraper-spend-ledger/.test(s.uses || '');

describe('fix-platform-ticket-links.yml paid gate (BRO-8692)', () => {
  test('every paid step is gated on paid', () => {
    const paid = steps.filter(isPaid);
    assert.ok(paid.length >= 4, `expected the 4 known paid steps, found ${paid.length}`);
    for (const s of paid) assert.ok(String(s.if || '').includes(PAID), `${s.name} spends credits but is not gated on paid`);
  });

  test('SeatPlan runs every Monday, not behind paid', () => {
    const sp = steps.find(s => /enrich-seatplan-links\.js/.test(s.run || ''));
    assert.ok(sp, 'SeatPlan step missing');
    assert.ok(!String(sp.if || '').includes('paid'), 'SeatPlan step must not be gated on paid');
    assert.match(String(sp.if || ''), /!cancelled\(\)/);
    assert.ok(!PAID_SECRET.test(JSON.stringify(sp.env || {})), 'SeatPlan step must not get paid scraper secrets');
  });

  test('ledger step keeps always()', () => {
    const led = steps.find(s => /commit-scraper-spend-ledger/.test(s.uses || ''));
    assert.match(String(led.if), /^always\(\) && /);
  });

  test('gate emits run=true always and paid=false explicitly', () => {
    const gate = WF.jobs.gate;
    assert.ok(gate.outputs.paid, 'gate must expose paid');
    const script = gate.steps.find(s => s.id === 'g').run;
    assert.match(script, /^echo "run=true" >> "\$GITHUB_OUTPUT"$/m);
    assert.match(script, /paid=false/);
    assert.match(script, /paid=true/);
    assert.equal(WF.jobs['fix-links'].if, "needs.gate.outputs.run == 'true'");
  });

  test('schedule fires every Monday', () => {
    const on = WF.on ?? WF[true];
    assert.deepEqual(on.schedule.map(c => c.cron), ['0 16 * * 1']);
  });
});
