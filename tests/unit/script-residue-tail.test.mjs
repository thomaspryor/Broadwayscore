import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripScriptResidue } = require('../../scripts/lib/script-residue.js');
const prose = 'The performers bring a thoughtful energy to this production. '.repeat(4).trim();

test('removes Word font-definition stubs while preserving review prose', () => {
  for (const stub of [
    '<!-- /* Font Definitions div.Section1 {page:Section1;} -->',
    '<!-- /* Font Definitions a:link, a:visited, div.WordSection1 {page:WordSection1;}',
    '<!-- /* Font Definitions',
  ]) assert.equal(stripScriptResidue(`${stub} ${prose}`), prose);
});

test('keeps prose mentioning font definitions', () => {
  const text = `${prose} The designer discussed font definitions during the interview.`;
  assert.equal(stripScriptResidue(text), text);
});
