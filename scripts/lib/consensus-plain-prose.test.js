// LIVE-DATA-LANE: reads data/critic-consensus.json (core data), so a bot data commit must not turn main red.
// BRO-9347: every stored critics' summary reads back through the shared reader with no em dash.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { getShowConsensusText } = require('./critic-consensus-lookup');

test('stored consensus texts come out of the shared reader with no em dash', (t) => {
  const file = path.join(__dirname, '..', '..', 'data', 'critic-consensus.json');
  if (!fs.existsSync(file)) return t.skip('critic-consensus.json not present');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const bad = Object.keys(data.shows || {}).filter((id) => /\u2014/.test(getShowConsensusText(data, id) || ''));
  assert.deepStrictEqual(bad, []);
});
