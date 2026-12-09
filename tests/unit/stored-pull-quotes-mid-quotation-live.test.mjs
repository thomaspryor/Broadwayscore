// LIVE-DATA-LANE: reads data/pending-fixes and data/reviews.json, which bots rewrite; runs in check-corpus-drift.yml, not the blocking batch.
// BRO-9064: the repair plan only changes quote marks, and (with STORED_PULLQUOTE_LIVE=1 or REQUIRE_REVIEW_CORPUS=1) no shipped pull quote starts inside a quotation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { startsInsideQuotationShipped } = require('../../scripts/lib/pull-quote-starts-inside-quotation');

const pfDir = path.join(ROOT, 'data', 'pending-fixes');
const planFiles = (fs.existsSync(pfDir) ? fs.readdirSync(pfDir) : []).filter((f) => /^bro-9064(-[a-z])?\.json$/.test(f));

test('the BRO-9064 repair plan only changes quote marks and fixes the opening', (t) => {
  if (planFiles.length === 0) return t.skip('plans already applied and archived');
  const norm = (t) => t.replace(/[‘’“”'"]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  let n = 0;
  for (const f of planFiles) {
    const plan = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'pending-fixes', f), 'utf8'));
    for (const a of plan.plan.actions) {
      n++;
      assert.equal(a.type, 'review-field-edit');
      const apos = (v) => (v.match(/[A-Za-z][\u2019'][A-Za-z]/g) || []).length;
      assert.equal(apos(a.newValue), apos(a.oldValue), `${a.file}: the edit changed an apostrophe`);
      assert.equal(a.field, 'llmPullQuote');
      assert.equal(norm(a.newValue), norm(a.oldValue), `${a.file}: the edit changed words, not just quote marks`);
      assert.ok(startsInsideQuotationShipped(a.oldValue) || /^[^“”"]*”/.test(a.oldValue), `${a.file}: oldValue does not start inside a quotation`);
      assert.equal(startsInsideQuotationShipped(a.newValue), false, `${a.file}: newValue still starts inside a quotation`);
    }
  }
  assert.ok(n > 0, 'plans are empty');
});

const LIVE = process.env.REQUIRE_REVIEW_CORPUS === '1' || process.env.STORED_PULLQUOTE_LIVE === '1';
test('no shipped pull quote starts inside a quotation (live data)', (t) => {
  const f = process.env.REVIEWS_FILE || path.join(ROOT, 'data', 'reviews.json');
  if (!LIVE || !fs.existsSync(f)) return t.skip('live-data half runs with STORED_PULLQUOTE_LIVE=1');
  const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  const all = Array.isArray(raw) ? raw : raw.reviews || [];
  const bad = all.filter((r) => startsInsideQuotationShipped(r.pullQuote)).map((r) => `${r.showId}/${r.outletId}`);
  assert.deepEqual(bad, [], `pull quotes that start inside a quotation: ${bad.join(', ')}`);
});
