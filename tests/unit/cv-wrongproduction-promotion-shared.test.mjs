// BRO-7894: the daily "cv-wrongproduction lifetime sweep" row kept re-firing
// (BRO-5437, BRO-6459, BRO-6523, BRO-7836) because the sweep re-derived only
// part of the rebuild's CV->wrongProduction promotion decision. Reviews the
// rebuild deliberately shipped (BRO-5805 own-cast evidence, BRO-6716 venue
// carve-out, medium CV vs a confident ensemble) read as "unhandled" bypasses.
// Both now call scripts/lib/cv-wrongproduction-promotion.js.
//
// Synthetic fixtures only: no review text, no core data.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js');
const promo = require('../../scripts/lib/cv-wrongproduction-promotion.js');
const { cvWrongProductionPromotion } = promo;
const { contentHash } = require('../../scripts/lib/content-verifier.js');

const SHOW = {
  id: 'promotion-shared-fixture-2026',
  title: 'Fixture Wind Show',
  category: 'west-end',
  venue: 'Fixture Theatre',
  openingDate: '2026-05-14',
  cast: [{ name: 'Alma Fixturely' }, { name: 'Bram Testwood' }, { name: 'Cora Mockfield' }, { name: 'Dev Stubson' }],
};

const OWN_CAST_TEXT = 'A joyful production. Alma Fixturely leads, with Bram Testwood and Cora Mockfield superb in support. '
  + 'The music soars and the staging is inventive throughout the evening.';
const OTHER_TEXT = 'A touring staging at a regional house with an entirely different company of performers this autumn.';

function file(slug, extra = {}) {
  const fullText = extra.fullText || OWN_CAST_TEXT;
  return {
    showId: SHOW.id,
    outletId: slug,
    criticName: `Critic ${slug}`,
    url: `https://example.com/${slug}/review-fixture-wind-show`,
    publishDate: '2026-05-22',
    fullText,
    textFetchedAt: '2026-12-09T22:26:42.262Z',
    contentVerification: {
      wrongProduction: true, confidence: 'high', issues: ['Review does not name the venue.'],
      reasoning: 'Cannot confirm the venue from the text.', verifiedAt: '2026-12-09T22:26:42.934Z',
      contentHash: contentHash(fullText),
    },
    ...extra,
  };
}

const FILES = {
  // The BRO-7836 / the-boy-who-harnessed-the-wind shape: high CV, body names the cast.
  'own-cast.json': file('own-cast'),
  // A real bypass: high CV, nothing in the text ties it to this production.
  'real-bypass.json': file('real-bypass', { fullText: OTHER_TEXT }),
  // Text changed after verification (the url-swap path): stays a violation even with cast named.
  'stale.json': (() => {
    const f = file('stale');
    f.contentVerification = { ...f.contentVerification, contentHash: 'deadbeef' };
    return f;
  })(),
  // Low confidence + explicit "different show" signal: content carve-outs never apply.
  'low-strong.json': file('low-strong', {
    contentVerification: {
      wrongProduction: true, confidence: 'low', verifiedAt: '2026-12-09T22:26:42.934Z',
      reasoning: 'The scraped content reviews a completely different show.', issues: ['reviews a different show'],
      contentHash: contentHash(OWN_CAST_TEXT),
    },
  }),
  // Strong different-show evidence must not hide behind a date waiver.
  'low-strong-early.json': file('low-strong-early', {
    allowEarlyDate: true,
    contentVerification: {
      wrongProduction: true, confidence: 'low', verifiedAt: '2026-12-09T22:26:42.934Z',
      reasoning: 'The scraped content reviews a completely different show.', issues: ['reviews a different show'],
      contentHash: contentHash(OWN_CAST_TEXT),
    },
  }),
  // Cast named, but the verifier also says this is not a review of one show.
  'own-cast-wrong-article.json': (() => {
    const f = file('own-cast-wrong-article');
    f.contentVerification = { ...f.contentVerification, wrongArticle: true };
    return f;
  })(),
};

let root;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7894-'));
  fs.mkdirSync(path.join(root, SHOW.id));
  for (const [name, d] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(root, SHOW.id, name), JSON.stringify(d));
  }
});
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

function runSweep() {
  const reviewsDoc = {
    [SHOW.id]: Object.values(FILES).map((d) => ({ url: d.url, outletId: d.outletId, criticName: d.criticName })),
  };
  return check.run(SHOW, { reviewTextsRoot: root, reviewsDoc, setAsideHandled: true });
}

describe('BRO-7894 shared CV wrongProduction promotion gate', () => {
  it('the rebuild gate declines the own-cast review and promotes the real bypass', () => {
    assert.deepEqual(cvWrongProductionPromotion(FILES['own-cast.json'], SHOW, { cvLowButStrong: false, laneHolds: false }),
      { promote: false, reason: 'own-cast-evidence' });
    assert.equal(cvWrongProductionPromotion(FILES['real-bypass.json'], SHOW, { cvLowButStrong: false, laneHolds: false }).promote, true);
    assert.equal(cvWrongProductionPromotion(FILES['low-strong.json'], SHOW, { cvLowButStrong: true, laneHolds: false }).promote, true);
  });

  it('the lifetime sweep sets aside what the rebuild deliberately shipped', () => {
    const r = runSweep();
    assert.equal(r.details.handledCounts['rebuild-declined:own-cast-evidence'], 1);
    const flagged = r.details.violations.map((v) => v.filename).sort();
    assert.deepEqual(flagged, ['low-strong-early.json', 'low-strong.json', 'own-cast-wrong-article.json', 'real-bypass.json', 'stale.json']);
  });

  it('the opening-night checklist (no setAsideHandled) still reports every file', () => {
    const reviewsDoc = { [SHOW.id]: Object.values(FILES).map((d) => ({ url: d.url, outletId: d.outletId, criticName: d.criticName })) };
    const r = check.run(SHOW, { reviewTextsRoot: root, reviewsDoc });
    assert.equal(r.details.violations.length, Object.keys(FILES).length);
  });

  it('every reason the gate can return is classified handled or not-handled, never both', () => {
    const src = fs.readFileSync(new URL('../../scripts/lib/cv-wrongproduction-promotion.js', import.meta.url), 'utf8');
    const reasons = [...src.matchAll(/reason: '([a-z-]+)'/g)].map((m) => m[1]);
    assert.ok(reasons.length >= 10);
    for (const r of reasons) {
      assert.ok(promo.DELIBERATE_DECLINE_REASONS.has(r) !== promo.NOT_HANDLED_REASONS.has(r), `${r} must be in exactly one set`);
    }
    for (const r of promo.LOW_STRONG_HANDLED_REASONS) assert.ok(promo.DELIBERATE_DECLINE_REASONS.has(r), r);
  });

  it('rebuild-all-reviews.js decides every CV wrongProduction promotion through the shared gate', () => {
    // A re-forked inline condition is how the sweep and the rebuild drifted apart.
    const src = fs.readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
    for (const tag of ['[GUARD:CV-PRE-PASS]', '[GUARD:CV-PRE-PASS-UPCOMING]', '[GUARD:CV-MAIN-LOOP]']) {
      const at = src.indexOf(`// ${tag}`);
      assert.ok(at > 0, `${tag} site missing`);
      const head = src.slice(Math.max(0, at - 400), at);
      assert.match(head, /cvWrongProductionPromotion\(/, `${tag} must call cvWrongProductionPromotion`);
    }
    assert.doesNotMatch(src, /\.wrongProduction === true && \w+\.wrongProduction !== true\s*\n?\s*&& !shouldSkipWrongProductionAudit/,
      'inline CV wrongProduction promotion condition found; use cvWrongProductionPromotion');
  });
});
