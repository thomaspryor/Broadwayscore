// LIVE-DATA-LANE: BRO-9135's 11 production identities against private shows.json.
// Keep mutable corpus assertions outside the blocking synthetic unit suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findLondonRun } = require('../../scripts/lib/transfer-detection');
const showsFile = new URL('../../data/shows.json', import.meta.url);
const hasData = fs.existsSync(showsFile);
const raw = hasData ? JSON.parse(fs.readFileSync(showsFile, 'utf8')) : [];
const shows = raw.shows || raw;
const expected = {
  'inter-alia-2026': 'inter-alia-west-end-2026',
  'death-of-a-salesman-2026': null, // Mantello, not the 2019 Elliott/Cromwell staging.
  'giant-2026': null, // Both London rows are hidden (_devOnly), despite their public scores.
  'oedipus-2025': 'oedipus-west-end-2024', // Icke, not Warchus's newer Old Vic staging.
  'waiting-for-godot-2025': null, // No evidence for a transfer of Lloyd's production.
  'evita-2026': 'evita-west-end-2025',
  'much-ado-about-nothing-2026': 'much-ado-about-nothing-west-end-2025',
  'now-you-see-me-live-2026': 'now-you-see-me-live-off-west-end-2026',
  'dirty-dancing-2027': null, // New Lonny Price production; no confirmed London chain.
  'the-comedy-about-spies-2027': 'the-comedy-about-spies-west-end-2026',
  'titanique-2026': 'titanique-west-end-2024',
};
for (const [id, londonId] of Object.entries(expected)) {
  test(`BRO-9135 real production identity: ${id}`, { skip: !hasData }, () => {
    const show = shows.find(s => s.id === id);
    assert.ok(show, `${id} missing from real shows.json`);
    // Identity independent of readiness: upcoming NY shows do not have scores yet.
    const result = findLondonRun(show, shows, { hasScore: () => true });
    assert.equal(result.london?.id || null, londonId, result.reason);
  });
}

