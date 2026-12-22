#!/usr/bin/env node
// scripts/lib/flow-recording.test.mjs (BRO-9788): the filmed-flow presets are valid, still point at real
// pages and elements in src/, and the changed-file mapping picks the right flows.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { FLOW_PRESETS, flowProblems, flowsForChangedFiles, adviceFor } = require('./flow-recording.js');
const ROOT = new URL('../..', import.meta.url).pathname;

function srcText() {
  const out = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.(tsx?|jsx?)$/.test(n)) out.push(readFileSync(p, 'utf8')); } };
  walk(join(ROOT, 'src'));
  return out.join('\n');
}

test('every preset is a valid flow', () => {
  for (const [name, flow] of Object.entries(FLOW_PRESETS)) assert.deepEqual(flowProblems(flow), [], name);
});

test('flowProblems catches bad steps', () => {
  assert.ok(flowProblems({ route: 'x', ready: '', steps: [] }).length >= 3);
  assert.match(flowProblems({ route: '/', ready: 'a', steps: [{ do: 'click' }] }).join(), /needs css/);
  assert.match(flowProblems({ route: '/', ready: 'a', steps: [{ do: 'upload', css: 'input', fixture: 'nope' }] }).join(), /unknown fixture/);
  assert.match(flowProblems({ route: '/', ready: 'a', steps: [{ do: 'teleport' }] }).join(), /unknown action/);
});

test('preset routes and selectors still exist in src (a rename must update the preset)', () => {
  const src = srcText();
  for (const [name, flow] of Object.entries(FLOW_PRESETS)) {
    const routeDir = join(ROOT, 'src/app', flow.route.split('?')[0]);
    assert.ok(existsSync(join(routeDir, 'page.tsx')), `${name}: no page for ${flow.route}`);
    const selectors = [flow.ready, ...flow.steps.map((s) => s.css).filter(Boolean)];
    for (const sel of selectors) {
      for (const m of sel.matchAll(/\[([\w-]+)\*?="([^"]+)"\]/g)) {
        const value = m[2];
        if (m[1] === 'data-ready' || m[1] === 'type' || m[1] === 'accept') continue;
        assert.ok(src.includes(value), `${name}: "${value}" (from ${sel}) is not in src/ any more`);
      }
    }
  }
});

test('changed files map to the right flows', () => {
  assert.deepEqual(flowsForChangedFiles(['src/components/user/RatingEditor.tsx']), ['rating']);
  assert.deepEqual(flowsForChangedFiles(['src/app/my-shows/ImportShows.tsx']), ['import']);
  assert.deepEqual(flowsForChangedFiles(['src/app/my-shows/MyShowsClient.tsx']), ['diary']);
  assert.deepEqual(flowsForChangedFiles(['src/components/show-cards/ScoreBadge.tsx', 'scripts/RatingEditor.js']), []);
  assert.deepEqual(flowsForChangedFiles(['src/components/user/RatingEditor.test.tsx']), []);
  assert.equal(adviceFor(['src/app/page.tsx']), '');
  assert.match(adviceFor(['src/components/user/RatingEditor.tsx']), /visual-record\.mjs .*--flow=rating/);
});
