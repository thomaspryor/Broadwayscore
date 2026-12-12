// LIVE-DATA-LANE: reads every plan in data/pending-fixes (bot commits add plans), so it runs in the non-blocking live-data lane (BRO-8486).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { resolveMetro, TABLE } = require('./venue-metro.js');

test('every regional add-show action in data/pending-fixes carries a city that is a declared metro or the one its venue resolves to', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'pending-fixes');
  const bad = [];
  // Fixed live by plan bro-8486 (city set to los-angeles-ca); the old plan file keeps its original text.
  const FIXED_LIVE = new Set(['the-peterson-show-regional-2026']);
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    let plan;
    try { plan = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const actions = (plan.plan && plan.plan.actions) || [];
    for (const a of actions) {
      const s = a && a.type === 'add-show' && a.show;
      if (!s || s.market !== 'regional' || !s.city || !s.venue || FIXED_LIVE.has(s.id)) continue;
      if (!TABLE.metros[s.city] && resolveMetro(s.venue) !== s.city) bad.push(`${f}: ${s.id} city ${s.city} is not declared and venue resolves ${resolveMetro(s.venue)}`);
    }
  }
  assert.deepEqual(bad, []);
});
