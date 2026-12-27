// BRO-9682 class guard: every Award Score medal (site component AND the
// newsletter PNG route) must take its colors from src/lib/award-badge-styles.ts.
// The email route once kept a private ring-color table that drifted from the
// site's May 2026 medal redesign, so readers saw silver "Decorated" shows as
// dark grey discs that looked like off-brand critic badges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const HEX = /#[0-9a-fA-F]{3,8}\b|rgba?\(/;

const CONSUMERS = [
  'src/components/show-cards/AwardScoreBadge.tsx',
  'src/app/api/newsletter-badge/route.tsx',
];

test('award badge consumers pick the medal with the shared selector', () => {
  for (const f of CONSUMERS) {
    const src = read(f);
    assert.match(src, /from '@\/lib\/award-badge-styles'/, `${f} must import @/lib/award-badge-styles`);
    assert.match(src, /awardMedalStyle\(/, `${f} must choose the medal with awardMedalStyle()`);
  }
});

test('every shared ring parses for the PNG renderer', () => {
  const styles = read('src/lib/award-badge-styles.ts');
  const rings = [...styles.matchAll(/ring: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(rings.length >= 7, `expected 7 rings, found ${rings.length}`);
  // Same pattern as parseAwardRing() in award-badge-styles.ts.
  const re = /^([\d.]+)px\s+(solid|dashed)\s+(.+)$/;
  for (const r of rings) assert.match(r, re, `ring "${r}" would fall back to a grey outline in emails`);
});

// Emailed badge PNGs are cached for a year per URL, and the URL only changes
// when BADGE_VERSION does. A medal color change without a version bump would
// leave readers on old pixels, so pin the style file to the version.
test('changing medal styles requires a BADGE_VERSION bump', () => {
  const PINNED = { '4': 'b2c58f88ef48199d' };
  const version = read('scripts/newsletter/badge-render.mjs').match(/BADGE_VERSION = '(\d+)'/)[1];
  const hash = crypto.createHash('sha256').update(read('src/lib/award-badge-styles.ts')).digest('hex').slice(0, 16);
  assert.equal(PINNED[version], hash,
    `src/lib/award-badge-styles.ts changed (hash ${hash}). Bump BADGE_VERSION in scripts/newsletter/badge-render.mjs and pin { '<new version>': '${hash}' } here.`);
});

test('site AwardScoreBadge has no color literals of its own', () => {
  const src = read('src/components/show-cards/AwardScoreBadge.tsx')
    .split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  // The shimmer sweep is a white highlight shared with the critic badge, not a tier color.
  const withoutShimmer = src.replace(/background: 'linear-gradient\(90deg, transparent, rgba\(255,255,255,0\.35\), transparent\)'/, '');
  assert.doesNotMatch(withoutShimmer, HEX, 'tier colors belong in src/lib/award-badge-styles.ts');
});

test('newsletter route award branch has no private tier color table', () => {
  const src = read('src/app/api/newsletter-badge/route.tsx');
  const start = src.indexOf("if (kind === 'award')");
  assert.ok(start > 0, 'award branch not found');
  const branch = src.slice(start, src.indexOf('return new ImageResponse', start));
  const code = branch.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  // Only the neutral fallback ring color may appear inline.
  const literals = (code.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) || []).filter((c) => c !== 'rgba(0,0,0,0)' && c !== 'rgba(255,255,255,0.35)');
  assert.deepEqual(literals, [], 'award tier colors belong in src/lib/award-badge-styles.ts');
  assert.doesNotMatch(src, /AWARD_RING_COLORS/, 'the old private ring table must not come back');
});

test('shared table covers every TierBadge', () => {
  const tiers = [...read('src/lib/awards-scoring.ts').match(/export type TierBadge =([^;]+);/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const styles = read('src/lib/award-badge-styles.ts');
  for (const t of tiers) assert.match(styles, new RegExp(`(^|\\s)'?${t}'?: \\{`, 'm'), `missing medal style for ${t}`);
});

// BRO-9682 follow-up: the route only lets the CDN cache the version it
// renders, so the two version constants must move together.
test('route render version equals the newsletter BADGE_VERSION', () => {
  const route = read('src/lib/newsletter-badge-version.ts').match(/BADGE_RENDER_VERSION = '(\d+)'/);
  const nl = read('scripts/newsletter/badge-render.mjs').match(/BADGE_VERSION = '(\d+)'/);
  assert.ok(route && nl, 'version constants not found');
  assert.equal(route[1], nl[1], 'bump BADGE_RENDER_VERSION in the route with BADGE_VERSION');
});

// Cousin (BRO-9682 what-else): the email's square critic badge colors are a
// copy of the site's score classes in globals.css. Each email fill must still
// exist on the site, so a site recolor fails here instead of drifting silently
// the way the award medal did.
test('newsletter critic badge fills match a site score class', () => {
  const route = read('src/app/api/newsletter-badge/route.tsx');
  const table = route.slice(route.indexOf('const TIER_COLORS'), route.indexOf('const TBD_COLORS'));
  const fills = [...table.matchAll(/bg: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(fills.length >= 5, `expected 5 critic tiers, found ${fills.length}`);
  const css = read('src/app/globals.css').replace(/\s+/g, '').toLowerCase();
  for (const f of fills) {
    const needle = f.startsWith('linear-gradient') ? f.replace(/\s+/g, '').toLowerCase() : `background-color:${f.toLowerCase()}`;
    assert.ok(css.includes(needle), `email critic badge fill ${f} is not a site score color in globals.css`);
  }
});
