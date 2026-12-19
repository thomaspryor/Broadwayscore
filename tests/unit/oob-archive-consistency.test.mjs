// BRO-9209: the closed Off-Broadway archive must not ship an Off-Off-Broadway show that the
// page then hides (no counted review and no audience grade): dead payload, and a sign the
// archive and the page count reviews differently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { oobListingTier } = require('../../scripts/lib/oob-listing-tier');
const ARCHIVE = new URL('../../public/data/off-broadway-archive.json', import.meta.url);

test('every archived Off-Off-Broadway show is listable on the page', { skip: !fs.existsSync(ARCHIVE) }, () => {
  const raw = JSON.parse(fs.readFileSync(ARCHIVE, 'utf-8'));
  const shows = Array.isArray(raw) ? raw : (raw.shows || []);
  assert.ok(shows.length > 0, 'archive has shows');
  const hidden = shows
    .filter(s => s.offOffBroadway)
    .filter(s => oobListingTier({
      offOffBroadway: true,
      hasCriticScore: false,
      reviewCount: s.criticScore?.reviewCount ?? 0,
      hasAudienceScore: s.audienceCombinedScore != null,
    }) === 'hidden')
    .map(s => s.id);
  assert.deepEqual(hidden, []);
});
