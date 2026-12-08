// Owner 2026-12-08: box office and profit cards lost their italic header
// lines; the week is one plain line and the sources sit in the footer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (f) => readFileSync(new URL(`../../src/components/${f}`, import.meta.url), 'utf8');
test('box office: plain week line, source in the footer only', () => {
  const s = read('BoxOfficeStats.tsx');
  assert.doesNotMatch(s, /source · Broadway League/);
  assert.match(s, /data-testid="box-office-week"/);
  assert.ok(s.indexOf('data-testid="box-office-source"') > s.indexOf('See all box office stats'));
});
test('profit: no italic header notes, one footer line', () => {
  const s = read('BizBuzzCard.tsx');
  const header = s.slice(s.indexOf('aria-labelledby="commercial-scorecard-heading"'), s.indexOf('</header>'));
  assert.doesNotMatch(header, /className="[^"]*italic/);
  assert.ok(s.indexOf('data-testid="commercial-source"') > s.indexOf('See all commercial scores'));
});
