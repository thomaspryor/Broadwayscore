import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { audit } = require('../../scripts/lib/cast-contamination-audit.js');
const { validateCastExtraction } = require('../../scripts/lib/cast-extraction-guards.js');
const { shouldBlockCastContaminationGate } = require('../../scripts/lib/cast-contamination-gate.js');

// RULE21 BRO-10201: exercise both callers with fixture files, including the
// cross-array duplication that made one performer reach a two-person threshold.
function checkCast(t, cast) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-distinct-people-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const castDir = path.join(dir, 'cast');
  fs.mkdirSync(castDir);
  const showsFile = path.join(dir, 'shows.json');
  fs.writeFileSync(showsFile, JSON.stringify({ shows: [{ id: 'fixture-play', venue: 'Fixture Theatre' }] }));
  fs.writeFileSync(path.join(castDir, 'fixture-play.json'), JSON.stringify({ showId: 'fixture-play', ...cast }));
  const issues = audit({ castDir, showsFile });
  const extraction = validateCastExtraction([
    ...cast.openingNightCast, ...cast.currentCast, ...cast.replacements,
  ], 'Fixture Play');
  const blocked = shouldBlockCastContaminationGate({ gateHits: issues.filter(i => i.severity === 'fail').length });
  return { issues, extraction, blocked };
}

for (const [signal, reason, first, second] of [
  ['NAME_SWAP', 'name-swap-pattern', { name: 'Morgan Paulson', role: 'Scrooge' }, { name: 'Jones Avery', role: 'Marley' }],
  ['OPERA_ROLES', 'opera-role-contamination', { name: 'Alex Example', role: 'Carmen' }, { name: 'Blair Example', role: 'Tosca' }],
  ['TV_ROLES', 'tv-role-contamination', { name: 'Alex Example', role: 'Bridgerton' }, { name: 'Blair Example', role: 'Top Boy' }],
]) {
  test(`${signal}: one person across opening, current and replacement casts passes`, t => {
    const { issues, extraction, blocked } = checkCast(t, {
      openingNightCast: [first],
      currentCast: [{ ...first, name: ` ${first.name.toUpperCase()} ` }],
      replacements: [{ ...first }],
    });
    assert.deepEqual(issues, []);
    assert.deepEqual(extraction.reasons, []);
    assert.equal(extraction.ok, true);
    assert.equal(blocked, false);
  });

  test(`${signal}: two distinct people still block and report two, despite duplicate rows`, t => {
    const { issues, extraction, blocked } = checkCast(t, {
      openingNightCast: [first],
      currentCast: [{ ...first }, second],
      replacements: [{ ...second, name: second.name.toLowerCase() }],
    });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].severity, 'fail');
    assert.deepEqual(issues[0].flags, [`${signal}:2`]);
    assert.deepEqual(extraction.reasons, [`${reason}:2`]);
    assert.equal(extraction.ok, false);
    assert.equal(blocked, true);
  });
}

// BRO-10201: "El ultimo sueno de Frida y Diego" is a Met opera whose id never says so, and its opera source failed the gate.
test('an opera source is fine for a show typed opera, and still blocks a play', t => {
  const run = (type) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cast-opera-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const castDir = path.join(dir, 'cast');
    fs.mkdirSync(castDir);
    const showsFile = path.join(dir, 'shows.json');
    fs.writeFileSync(showsFile, JSON.stringify({ shows: [{ id: 'fixture-sueno', type, venue: 'Metropolitan Opera House' }] }));
    fs.writeFileSync(path.join(castDir, 'fixture-sueno.json'), JSON.stringify({ showId: 'fixture-sueno', sourceUrl: 'https://www.metopera.org/season/2025-26-season/fixture-sueno/', openingNightCast: [{ name: 'A Singer', role: 'Frida' }] }));
    return audit({ castDir, showsFile }).flatMap(i => i.flags).includes('SRC_URL_OPERA_DOMAIN');
  };
  assert.equal(run('opera'), false);
  assert.equal(run('play'), true);
});
