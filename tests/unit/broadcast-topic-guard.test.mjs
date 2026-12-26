/**
 * BRO-9315 class guard: every Resend broadcast payload names a topic.
 *
 * Resend contacts are global, so a broadcast created without `topic_id` gives
 * its readers an unsubscribe link that turns them off EVERY email we send (the
 * Sunday roundup, opening nights, West End, Profitability, fantasy). Before
 * 2026-12-14 that was every broadcast: 104 readers left everything that way.
 *
 * This scans every script that builds a broadcast payload (an object with
 * `audience_id:` or `segment_id:`) and requires `topic_id:` in the same object.
 * It finds new creators by itself, so a fifth broadcast script is covered too.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const { EMAIL_TOPICS, topicIdFor, topicKeyFor } = require(path.join(repo, 'src/lib/email-topics.js'));

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(c?js|mjs|ts)$/.test(e.name) && !/\.test\.|\/__tests__\//.test(p)) out.push(p);
  }
  return out;
}

/** Payload objects: from the line holding audience_id/segment_id, scan to the object's closing brace. */
function payloadsMissingTopic(src) {
  const lines = src.split('\n');
  const misses = [];
  lines.forEach((line, i) => {
    if (!/\b(audience_id|segment_id)\s*:/.test(line)) return;
    if (/^\s*(\/\/|\*)/.test(line)) return;
    // The object runs until brace depth drops below where this key sits.
    let depth = 0;
    let found = /\btopic_id\s*:/.test(line);
    for (let j = i; j < Math.min(lines.length, i + 40) && !found; j++) {
      const seg = j === i ? line.slice(line.search(/\b(audience_id|segment_id)/)) : lines[j];
      if (/\btopic_id\s*:/.test(seg)) { found = true; break; }
      for (const ch of seg) { if (ch === '{') depth++; else if (ch === '}') depth--; }
      if (depth < 0) break;
    }
    // Look backwards inside the same object too (topic_id may come first).
    for (let j = i - 1; j >= Math.max(0, i - 15) && !found; j--) {
      if (/\btopic_id\s*:/.test(lines[j])) found = true;
      if (/[{]\s*$/.test(lines[j]) && /payload|=\s*\{|\(\s*\{/.test(lines[j])) break;
    }
    if (!found) misses.push(i + 1);
  });
  return misses;
}

test('every broadcast payload in scripts/ carries topic_id', () => {
  const offenders = [];
  for (const f of walk(path.join(repo, 'scripts'))) {
    const src = fs.readFileSync(f, 'utf8');
    if (!/\b(audience_id|segment_id)\s*:/.test(src)) continue;
    // Contact syncs read audiences but never build broadcasts.
    if (!/broadcasts/.test(src)) continue;
    for (const line of payloadsMissingTopic(src)) offenders.push(`${path.relative(repo, f)}:${line}`);
  }
  assert.deepEqual(offenders, [], `broadcast payload without topic_id (BRO-9315): ${offenders.join(', ')}`);
});

test('the guard catches a payload without topic_id (red case)', () => {
  const bad = "const payload = {\n  audience_id: id,\n  from: FROM,\n  html,\n};\n";
  const good = "const payload = {\n  audience_id: id,\n  topic_id: topicIdFor('weekly'),\n  html,\n};\n";
  assert.deepEqual(payloadsMissingTopic(bad), [2]);
  assert.deepEqual(payloadsMissingTopic(good), []);
  assert.deepEqual(payloadsMissingTopic("const p = { audience_id: a.id, topic_id: t, from };"), []);
});

test('topic ids map every reader email kind and market', () => {
  assert.equal(topicKeyFor('weekly'), 'bw_weekly');
  assert.equal(topicKeyFor('weekly', 'west-end'), 'we_weekly');
  assert.equal(topicKeyFor('opening', 'off-west-end'), 'we_opening');
  assert.equal(topicKeyFor('opening', 'broadway'), 'bw_opening');
  assert.equal(topicIdFor('money'), EMAIL_TOPICS.money.id);
  assert.equal(topicIdFor('fantasy'), EMAIL_TOPICS.fantasy.id);
  assert.throws(() => topicIdFor('nope'));
  const ids = Object.values(EMAIL_TOPICS).map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, 'topic ids are unique');
  for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/);
});

// BRO-9315 live run: PATCH /contacts/{id}/topics refuses {topics: [...]} with a 422
// (a bare array is required), so every topic write must go through topicsPatchBody.
test('every contact-topics write uses topicsPatchBody (bare array body)', () => {
  const files = [...walk(path.join(repo, 'scripts')), ...walk(path.join(repo, 'src'))];
  const bad = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (!/contacts\/\$\{[^}]+\}\/topics/.test(src)) continue;
    if (!/PATCH/.test(src)) continue;
    if (/\{\s*topics\s*(\}|:\s*\[)/.test(src) || !/topicsPatchBody/.test(src)) bad.push(path.relative(repo, f));
  }
  assert.deepEqual(bad, [], `topic writes not using topicsPatchBody: ${bad.join(', ')}`);
});
