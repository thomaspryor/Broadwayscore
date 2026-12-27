// BRO-8796 (plan BRO-8774 step 6): nothing stays advisory forever. A HANDLERS row that does not apply,
// and a KNOWN_GAPS row nothing applies to, must name the date it applies by; past that date CI fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { HANDLERS, KNOWN_GAPS } = require('./board-handlers.js');

const today = new Date().toISOString().slice(0, 10);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// A deadline further out than this is a way of never arming.
const MAX_DAYS = 45;
const daysUntil = (d) => (Date.parse(`${d}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000;

test('every HANDLERS row not in apply mode names a future armBy', () => {
  for (const [id, h] of Object.entries(HANDLERS)) {
    if (h.mode === 'apply') continue;
    assert.ok(DATE_RE.test(String(h.armBy || '')), `${id} is ${h.mode} with no armBy date`);
    assert.ok(h.armBy >= today, `${id}: armBy ${h.armBy} has passed and it is still ${h.mode}; arm it or write down why with a new date`);
    assert.ok(daysUntil(h.armBy) <= MAX_DAYS, `${id}: armBy ${h.armBy} is more than ${MAX_DAYS} days out`);
  }
});

test('every KNOWN_GAPS row names its card and a future armBy', () => {
  assert.equal(Array.isArray(KNOWN_GAPS), false, 'KNOWN_GAPS is a map of row -> {card, armBy, why}');
  for (const [key, g] of Object.entries(KNOWN_GAPS)) {
    assert.match(String(g && g.card), /^BRO-\d+$/, `${key} names no card`);
    assert.ok(DATE_RE.test(String(g.armBy || '')), `${key} has no armBy date`);
    assert.ok(g.armBy >= today, `gap ${key}: armBy ${g.armBy} has passed; build its handler (${g.card}) or re-date it with a reason`);
    assert.ok(daysUntil(g.armBy) <= MAX_DAYS, `gap ${key}: armBy ${g.armBy} is more than ${MAX_DAYS} days out`);
  }
});

test('an applying row needs no armBy (and a stale one is noise)', () => {
  for (const [id, h] of Object.entries(HANDLERS)) if (h.mode === 'apply') assert.equal(h.armBy, undefined, `${id} applies; drop its armBy`);
});
