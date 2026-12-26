/** BRO-9045: prompt context must not show a legacy web-search row's invented excerpts. */
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'module';
import { readFileSync } from 'fs';
const require = createRequire(import.meta.url);
process.env.TS_NODE_PROJECT = new URL('../../scripts/tsconfig.json', import.meta.url).pathname;
require('ts-node/register');
const { buildScoringInput, combineExcerpts } = require('../../scripts/llm-scoring/input-builder');

const INVENTED = 'INVENTED-DTLI-QUOTE a glowing line nobody ever published anywhere online';
function review(o = {}) {
  return {
    showId: 't-2026', showTitle: 'T', outletId: 'nytimes', outlet: 'NYT', criticName: 'C',
    publishDate: '2026-04-01',
    fullText: 'A short truncated review that stops mid sentence and the verdict is',
    contentTier: 'truncated',
    dtliExcerpt: INVENTED, showScoreExcerpt: INVENTED + ' two', bwwExcerpt: INVENTED + ' three',
    lboRoundupExcerpt: INVENTED + ' four', dtliThumb: 'Up',
    ...o,
  };
}
const dump = (i) => i.text + '\n' + i.context;

test('legacy web-search row: no invented excerpt reaches prompt text or context', () => {
  const i = buildScoringInput(review({ sources: ['web-search'] }));
  assert.ok(!dump(i).includes('INVENTED'), dump(i));
  assert.strictEqual(combineExcerpts(review({ sources: ['web-search'] })), '');
});

test('control: a vouched row still shows its excerpts', () => {
  const r = review({ sources: ['web-search', 'dtli'] });
  assert.ok(combineExcerpts(r).includes('INVENTED'));
  assert.ok(dump(buildScoringInput(r)).includes('INVENTED'));
});

test('ensemble-scorer forwards sources so the gate can fire', () => {
  const src = readFileSync(new URL('../../scripts/llm-scoring/ensemble-scorer.ts', import.meta.url), 'utf8');
  assert.match(src, /sources:\s*\(reviewFile as any\)\.sources/);
});
