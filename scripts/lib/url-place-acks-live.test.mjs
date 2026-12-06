// LIVE-DATA-LANE: reads data/audit/url-place-judged.json (bot ledger). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-8461).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { loadAcks } = require('./url-place-included.js');

test('committed ack file: every ack carries the url it judged (no new bare-string acks)', () => {
  for (const [k, v] of Object.entries(loadAcks())) {
    assert.ok(v && typeof v === 'object' && v.why && /^https?:\/\//.test(v.url), `ack ${k} must be { why, url }`);
  }
});
