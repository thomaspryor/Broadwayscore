// BRO-9094: the lifetime audit's 'not-shipped' class only recognised a file whose
// own exclusion reason was 'wrongProduction'. A same-url twin pair (a preview-period
// copy flagged wrongProduction + isPreviewPlaceholder, and the correct review by a
// different critic that ships) reported 'previewPlaceholder', so the excluded copy
// was counted as a shipped violation (grace-pervades-west-end-2026 / whatsonstage).
// Any rebuild exclusion plus "the shipped row belongs to a sibling" means not shipped.
//
// Synthetic fixtures only: no review text.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js');

const SHOW = {
  id: 'twin-fixture-2026', title: 'Twin Fixture Show', category: 'west-end',
  venue: 'Haymarket', openingDate: '2026-06-01', status: 'open',
};
const URL = 'https://example.com/twin-fixture-show-review';
const CV = { wrongProduction: true, confidence: 'high', reasoning: 'Tryout run.', issues: [] };

function run(twinExtra, { shipTwin = false, printed = 'Sarah Real' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9094-'));
  try {
    fs.mkdirSync(path.join(root, SHOW.id));
    const twin = { showId: SHOW.id, outletId: 'outlet-x', criticName: 'Kris Twin', url: URL,
      publishDate: '2026-06-02', wrongProduction: true, contentVerification: CV, ...twinExtra };
    const real = { showId: SHOW.id, outletId: 'outlet-x', criticName: 'Sarah Real', url: URL,
      publishDate: '2026-06-02', fullText: 'x'.repeat(400), contentVerification: { wrongProduction: false, confidence: 'high', reasoning: '', issues: [] } };
    fs.writeFileSync(path.join(root, SHOW.id, 'twin.json'), JSON.stringify(twin));
    fs.writeFileSync(path.join(root, SHOW.id, 'real.json'), JSON.stringify(real));
    const rows = [{ url: URL, outletId: 'outlet-x', criticName: printed }];
    if (shipTwin) rows.push({ url: URL, outletId: 'outlet-x', criticName: 'Kris Twin' });
    return check.run(SHOW, { reviewTextsRoot: root, reviewsDoc: { [SHOW.id]: rows }, setAsideHandled: true });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('BRO-9094 not-shipped for any rebuild exclusion', () => {
  it('preview-placeholder twin whose url row is a sibling\'s is set aside', () => {
    const r = run({ isPreviewPlaceholder: true, isNonReview: true });
    assert.equal(r.severity, 'ok');
    assert.equal(r.details.handledCounts['not-shipped'], 1);
  });

  it('plain wrongProduction twin is still set aside (existing behaviour)', () => {
    const r = run({});
    assert.equal(r.severity, 'ok');
    assert.equal(r.details.handledCounts['not-shipped'], 1);
  });

  // BRO-9988: file byline "real", row "Sarah Real". The excluded "Unknown" copy was blamed for its sibling's row.
  it('the live row prints the sibling\'s byline differently: still the sibling\'s row', () => {
    const r = run({ criticName: 'Unknown' }, { printed: 'S. Real' });
    assert.equal(r.severity, 'ok');
    assert.equal(r.details.handledCounts['not-shipped'], 1);
  });

  it('same twin that really ships its own row stays a violation', () => {
    const r = run({ isPreviewPlaceholder: true, isNonReview: true }, { shipTwin: true });
    assert.equal(r.severity, 'error');
    assert.equal(r.details.violations.length, 1);
  });

  it('a file with no wrongProduction flag is not set aside by this class', () => {
    const r = run({ wrongProduction: false, isPreviewPlaceholder: true });
    assert.equal(r.details.handledCounts && r.details.handledCounts['not-shipped'], undefined);
  });
});
