// Owner-chosen section order on the show page (2026-12-09): the Showtimes card
// sits directly below the Audience Grade card, ahead of Awards. A refactor that
// moves it back would otherwise pass every other test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = new URL('../../', import.meta.url).pathname;
const below = fs.readFileSync(path.join(root, 'src/components/show-page/ShowPageBelowFold.tsx'), 'utf8');
const anchors = [...below.matchAll(/<div id="([\w-]+)" className="scroll-mt-20" \/>/g)].map((m) => m[1]);

test('Showtimes follows Audience directly, before Awards', () => {
  const a = anchors.indexOf('audience');
  const s = anchors.indexOf('showtimes');
  const w = anchors.indexOf('awards');
  assert.ok(a >= 0 && s >= 0 && w >= 0, `anchors missing: ${anchors.join(',')}`);
  assert.equal(s, a + 1, `showtimes should be the next section after audience; order is ${anchors.join(' > ')}`);
  assert.ok(s < w, 'showtimes should come before awards');
});

test('Profitability sits above Box Office (owner, 2026-12-09)', () => {
  const c = anchors.indexOf('commercial');
  const b = anchors.indexOf('box-office');
  assert.ok(c >= 0 && b >= 0, `anchors missing: ${anchors.join(',')}`);
  assert.equal(b, c + 1, `box-office should directly follow commercial; order is ${anchors.join(' > ')}`);
});

test('FAQ block renders after the Theater and Seating cards (owner, 2026-12-09)', () => {
  const faq = below.indexOf('<ShowFAQSection');
  const seating = below.indexOf('<div id="seating-scorecard"');
  const theater = below.indexOf('<div id="theater-scorecard"');
  assert.ok(faq > 0 && seating > 0 && theater > 0);
  assert.ok(faq > seating && faq > theater, 'ShowFAQSection should come after the seating card');
  assert.equal(below.indexOf('<ShowFAQSection', faq + 1), -1, 'only one ShowFAQSection');
});
