// LIVE-DATA-LANE: reads data/shows.json (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * BRO-8415: a single-show SIX review says "queens", "wives" and "history" many
 * times. Those words are also catalogue titles (Queens, Wives, History), so the
 * detector called a plain SIX review a roundup and skipped it. They now sit in
 * SKIP_TITLES; this test fails if they are removed.
 */
import { test } from 'node:test';
import assert from 'node:assert';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const detectorPath = path.resolve(__dirname, '../../scripts/llm-scoring/multi-show-detector.ts');

const SIX_REVIEW = `
SIX returns to the Theatre Royal with six new queens. The queens of history were
the wives of Henry VIII, and here the wives take the microphone back from history.
Each of the queens competes to be the one history remembers, and the wives sing
their side of history in a pop concert. These queens are fierce, these wives are
funny, and the queens' harmonies are tight. By the finale the wives rewrite
history together, and the queens bring the house down. History, it turns out,
belongs to the wives and to the queens who claim it.
`.repeat(2);

test('a SIX review mentioning queens/wives/history is not a roundup', async () => {
  const { detectMultiShow } = await import(detectorPath);
  const result = detectMultiShow(SIX_REVIEW, 'six-the-musical-sydney-regional-2026');
  const hit = result.otherShows.map((s) => s.title.toLowerCase());
  for (const w of ['queens', 'wives', 'history']) {
    assert.ok(!hit.includes(w), `"${w}" counted as another show: ${JSON.stringify(result.otherShows)}`);
  }
  assert.notStrictEqual(result.recommendation, 'skip', result.reason);
});
