import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { splitHealthByAudience, isReceiptRow, classifyHealthCheck } = require('./digest-audience.js');
const { startNowHealthRowReason, selectUnroutedVisitorRows } = require('./start-now-filing.js');
const { planAutofix } = require('./digest-autofix.js');
const { quietRuleApplies } = require('./health-row-history.js');
const { buildOwnerView, infoLines, renderHealthDigestBlock } = require('./autonomous-email-render.js');
const { assertDigestInvariants } = require('./digest-content-invariants.js');

// BRO-10400: an announcement of an automatic change filed a work card.
const RECEIPTS = ['Data: national tours added automatically', 'Data: closed national tours reopened automatically'];
const row = (name) => ({ name, status: 'warn', message: 'Added x-tour-2023.' });

test('a receipt row is never filed as work, by either filer', () => {
  for (const name of RECEIPTS) {
    assert.equal(startNowHealthRowReason({ name }), 'receipt');
    assert.deepEqual(selectUnroutedVisitorRows([row(name)], { getPlaybookEntry: () => null }), []);
    assert.equal(planAutofix({ health: { errors: [], warns: [row(name)] } })[0].state, 'info');
  }
});

test('a receipt row is an FYI line in the owner email, not a problem', () => {
  for (const name of RECEIPTS) {
    const view = buildOwnerView({ health: { errors: [], warns: [row(name)] }, autofixRows: [] });
    assert.equal(view.visitorWarns.length, 0);
    assert.equal(view.visitorItems.length, 0);
    assert.equal(infoLines(view).length, 1);
    assert.ok(!infoLines(view)[0].includes('x-tour'), 'no show ids in the owner email');
    assert.equal(quietRuleApplies(name), false);
  }
});

test('tour rows that need a person are still problems', () => {
  const name = 'Data: tour dates need a look';
  assert.equal(isReceiptRow(name), false);
  assert.equal(splitHealthByAudience({ warns: [row(name)] }).visitors.warns.length, 1);
  assert.equal(classifyHealthCheck({ name }), 'visitors');
});

test('every listed receipt is a real health-check row name', () => {
  const src = fs.readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');
  for (const name of RECEIPTS) assert.ok(src.includes(`name: '${name}'`), name);
});

// Review finding: a receipt-only day must not fail the digest's own content check, which files a card.
test('a receipt-only day passes the digest content check and counts no issue', () => {
  const health = { errors: [], warns: [row(RECEIPTS[0])] };
  const autofixRows = planAutofix({ health });
  const html = renderHealthDigestBlock(health, autofixRows);
  assert.ok(html.includes('0 errors, 0 warnings'));
  assert.deepEqual(assertDigestInvariants(html, { health }).violations, []);
  assert.ok(!renderHealthDigestBlock(health).includes('tracker filed'));
});
