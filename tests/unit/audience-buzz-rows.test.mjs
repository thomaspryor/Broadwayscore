/**
 * Audience scorecards (/audience-buzz, /west-end/audience-buzz) draw their ranked
 * rows with the shared show card and the shared square grade, never a one-off
 * table or grade pill (owner, BRO-9614). The ranking itself is audienceBuzzRows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (f) => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
const PAGES = ['src/app/audience-buzz/page.tsx', 'src/app/west-end/audience-buzz/page.tsx'];

test('the ranked rows are the shared show card in audience mode, with a rank', () => {
  const list = read('src/components/AudienceScorecardList.tsx');
  assert.match(list, /import \{ ShowListCard \} from '@\/components\/show-cards'/);
  assert.match(list, /scoreMode="audience"/);
  assert.match(list, /rank=\{index \+ 1\}/);
  assert.doesNotMatch(list, /<table|backgroundColor|#[0-9a-f]{6}/i, 'no table and no hand-rolled grade colors');
});

test('both scorecard pages use the list and the shared grade tile, not their own pill or table', () => {
  assert.equal(existsSync(new URL('../../src/components/SortableAudienceBuzzTable.tsx', import.meta.url)), false, 'the text-only table is gone');
  for (const f of PAGES) {
    const page = read(f);
    assert.match(page, /<AudienceScorecardList rows=\{scorecardRows\} \/>/, f);
    assert.match(page, /serializeShowForClient\(show, \{ slim: true \}\)/, f);
    assert.match(page, /<AudienceGradeTile score=\{shows\[0\]\.buzz\.combinedScore\} size="xs" \/>/, f);
    assert.doesNotMatch(page, /#[0-9a-f]{6}/i, `${f}: grade colors come from the shared tile`);
    assert.doesNotMatch(page, /Click column headers/, `${f}: no instruction text`);
  }
});

test('phones get the list right under the title on both pages; the explainer follows it at every width', () => {
  for (const f of PAGES) {
    const page = read(f);
    assert.match(page, /<h1 className="order-1 /, f);
    assert.match(page, /<section className="order-2 sm:order-3 mb-12">/, f);
    assert.match(page, /className="order-3 sm:order-2 /, f);
    assert.match(page, /className="order-4 card /, f);
    // Every block after the list carries an order, or it floats above the title (flex order 0).
    const body = page.slice(page.indexOf('flex flex-col">'));
    const top = [...body.matchAll(/\n        <(?:div|section|h1|Link)[^>]*className="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(top.length >= 7, `${f}: found ${top.length} top-level blocks`);
    for (const cls of top) assert.match(cls, /\border-(first|\d)\b/, `${f}: block without an order: ${cls.slice(0, 60)}`);
  }
});
