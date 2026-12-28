import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const { stripLeakedImgRecord } = require('../../scripts/lib/leaked-img-markup');
const { stripLeakedMarkupRecord } = require('../../scripts/lib/leaked-html-tags');
const { verifyHandled } = require('../../scripts/lib/catalog-gap-verify');

test('image and HTML cleaning preserve the Theatre Record breadcrumb and timestamp', () => {
  const prior = { reason: 'wrong-production text replaced (BRO-6154)', at: '2026-01-01T00:00:00Z' };
  for (const [clean, fullText] of [[stripLeakedImgRecord, 'Review <img src="x"> remains.'], [stripLeakedMarkupRecord, '<p>Review <img src="x"> remains.</p>']]) {
    const trim = clean({ fullText, fullTextTrimmed: prior }, '2026-12-28T00:00:00Z').fullTextTrimmed;
    assert.match(trim.reason, /BRO-6154/); assert.equal(trim.at, prior.at);
  }
});

test('capped entries clear when added or disposed, but unresolved entries stay open', () => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-gap-'));
  try {
    const out = join(dir, 'weekly.json'), shows = join(dir, 'shows.json'), dispositions = join(dir, 'dispositions.json');
    const capped = [{ title: 'Golden Bird', phrase: 'golden bird', firstReview: '2026-05-01' }, { title: 'Silver Moon', phrase: 'silver moon', firstReview: '2026-05-01' }, { title: 'Open Door', phrase: 'open door', firstReview: '2026-05-01' }];
    writeFileSync(out, JSON.stringify({ health: { ok: true }, candidates: [], capped }));
    writeFileSync(shows, JSON.stringify([{ title: 'Golden Bird', openingDate: '2026-04-01' }]));
    writeFileSync(dispositions, JSON.stringify({ titles: { 'silver moon': { reason: 'not-a-show' } } }));
    assert.deepEqual(verifyHandled({ out, shows, dispositions }).open, ["Open Door (over this week's cap)"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('other record trims preserve the old lift without advancing its time', () => {
  const prior = { reason: 'lift (BRO-6154)', at: '2026-01-01T00:00:00Z' };
  const { applyBleedTrim } = require('../../scripts/lib/page-bleed-repair');
  const { applyVarietyPromoStrip } = require('../../scripts/lib/variety-promo-bleed');
  for (const apply of [applyBleedTrim, applyVarietyPromoStrip]) {
    const result = apply({ fullText: 'Review followed by noise', fullTextTrimmed: prior }, 'Review', { at: '2026-12-28T00:00:00Z' });
    assert.match(result.fullTextTrimmed.reason, /BRO-6154/);
    assert.equal(result.fullTextTrimmed.at, prior.at);
  }
});
