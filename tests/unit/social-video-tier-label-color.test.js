// BRO-9117: on the site the verdict word (CRITICAL MISS, RECOMMENDED, ...) is drawn in its score box's color.
// The video stage must do the same: every tier label it draws is colored by tierColor of the same score, and each
// tier's label color equals the background of that tier's badge class in stage.css (copied from the site's CSS).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '../../scripts/video-proto');
const stage = fs.readFileSync(path.join(DIR, 'stage.js'), 'utf8');
const css = fs.readFileSync(path.join(DIR, 'stage.css'), 'utf8');
const { SCORE_TIER_LABELS } = require('../../scripts/lib/score-tiers.js');

const objLiteral = (name) => {
  const m = stage.match(new RegExp(`const ${name} = (\\{[^}]+\\})`));
  assert.ok(m, `stage.js no longer defines ${name}`);
  return Function(`return (${m[1]})`)();
};

test('every tier has a label color equal to its badge color in stage.css', () => {
  const TIER_CLASS = objLiteral('TIER_CLASS');
  const TIER_COLOR = objLiteral('TIER_COLOR');
  for (const id of Object.keys(SCORE_TIER_LABELS)) {
    const cls = TIER_CLASS[id], color = TIER_COLOR[id];
    assert.ok(cls, `no badge class for tier ${id}`);
    assert.ok(color, `no label color for tier ${id}`);
    const rule = css.match(new RegExp(`\\.${cls}\\{([^}]*)\\}`));
    assert.ok(rule, `stage.css has no .${cls} rule`);
    // flat tiers: background-color; Critical Gold: the gradient's main stop
    assert.ok(rule[1].toLowerCase().includes(color.toLowerCase()),
      `tier ${id}: label color ${color} is not the .${cls} badge color (${rule[1].slice(0, 80)})`);
  }
});

test('every tier label stage.js draws is wrapped in tierColor of the same score', () => {
  const calls = [...stage.matchAll(/tierLabel\(([^)]+)\)/g)].filter(m => !/const tierLabel/.test(stage.slice(m.index - 20, m.index)));
  assert.ok(calls.length >= 3, 'expected tier labels in the compositions');
  for (const m of calls) {
    const arg = m[1].trim();
    const before = stage.slice(Math.max(0, m.index - 80), m.index);
    assert.ok(before.includes(`color:\${tierColor(${arg})}`),
      `tierLabel(${arg}) is drawn without color:\${tierColor(${arg})} just before it: "${before.slice(-60)}"`);
  }
});
