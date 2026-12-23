// LIVE-DATA-LANE: audits the live audit config, which a bot or worker may edit; must not block test.yml
// BRO-9567: every ambiguousAllowlist entry in the WE closing-date audit config
// must carry the verified date, when it was verified, and a cited source, so a
// suppressed alert is never an undocumented one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const cfg = JSON.parse(fs.readFileSync(new URL('../../data/we-closing-date-audit-config.json', import.meta.url), 'utf8'));
const entries = cfg.ambiguousAllowlist.entries;

test('every allowlist entry has ISO verifiedStored, verifiedAt and a source', () => {
  for (const [id, e] of Object.entries(entries)) {
    assert.match(e.verifiedStored, /^\d{4}-\d{2}-\d{2}$/, `${id} verifiedStored`);
    assert.match(e.verifiedAt, /^\d{4}-\d{2}-\d{2}$/, `${id} verifiedAt`);
    assert.ok(typeof e.source === 'string' && e.source.length > 20, `${id} source`);
  }
});

test('nutcracker-west-end-2026 stays allowlisted at 2027-01-10 (ENB Coliseum run)', () => {
  assert.equal(entries['nutcracker-west-end-2026'].verifiedStored, '2027-01-10');
});
