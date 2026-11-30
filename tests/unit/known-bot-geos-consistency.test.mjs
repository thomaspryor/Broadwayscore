import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { knownBots } = require('../../data/audit/known-bot-geos.json');
const { REAL_USERS_WHERE } = require('../../scripts/lib/posthog-query.js');
const { parsePosthogGeoRows, isPosthogBotGeo, partitionByKnown, buildGeoBotAlerts } = require('../../scripts/lib/posthog-geo-bots.js');

test('identified bot countries are excluded from both alerts and the Real Users lens', () => {
  const geos = [['Singapore', 'SG'], ['China', 'CN'], ['Vietnam', 'VN'], ['Hong Kong', 'HK'], ['Mexico', 'MX']];
  for (const [country, code] of geos) {
    assert.ok(knownBots.includes(country), `${country} missing from audit list`);
    assert.match(REAL_USERS_WHERE, new RegExp(`'${code}'`), `${code} missing from lens`);
  }
  const bots = parsePosthogGeoRows(geos.map(([country, code]) => [country, 101, 101, 106, code])).filter(row => isPosthogBotGeo(row));
  const { newBots, knownSeen } = partitionByKnown(bots, new Set(knownBots));
  assert.equal(knownSeen.length, geos.length);
  assert.deepEqual(buildGeoBotAlerts([], newBots.map(b => ({ country: b.country, text: '' })), ''), []);
});
