/**
 * verify-social-hook-live-post.test.mjs: the RECHECK-AFTER acceptance command for BRO-7244 (the "hook" paragraph
 * in score posts, switched on 2026-12-30). Reads LIVE repo data (data/social-autopost-ledger.json, written by the
 * hourly social-autopost run), like verify-social-ai-live-post.test.mjs. It fails until a real score post has
 * gone out with the paragraph.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const LEDGER = new URL('../data/social-autopost-ledger.json', import.meta.url);
const SWITCHED_ON = '2026-12-30';

test('a live score post since the switch-on carries the hook paragraph', () => {
  const posts = JSON.parse(fs.readFileSync(LEDGER, 'utf8')).posts || [];
  const since = posts.filter((p) => (p.type || 'score') === 'score' && String(p.date || '') >= SWITCHED_ON);
  assert.ok(since.length > 0, `no score post since ${SWITCHED_ON} yet, so nothing to judge`);
  assert.ok(since.some((p) => p.aboutLine === 'ai'), `none of ${since.length} score posts has it: ${since.map((p) => `${p.showId}=${p.aboutLine || p.writerFallback || p.writer || 'unrecorded'}`).join(', ')}`);
});
