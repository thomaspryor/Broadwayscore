import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('competitor scan records decisions for the named candidates', () => {
  const document = readFileSync('memory/broadway-competitor-audit-candidates.md', 'utf8');
  for (const name of ['Broadway Radar', 'Theatre Gold', 'Aklaim', 'Theatreview', 'BroadwayWorld My Shows', 'Curtain Call', 'Theatregoer']) {
    assert.match(document, new RegExp(`^\\d+\\. \\*\\*${name}\\*\\*.*(?:Full audit|No full audit)`, 'm'), name);
  }
});

test('the prior study is attributed to Did They Notice, not Did They Like It', () => {
  const document = readFileSync('memory/broadway-competitor-audit-candidates.md', 'utf8');
  const dtli = document.split('\n').find(line => /^\d+\. \*\*Did They Like It\?\*\*/.test(line));
  assert.ok(dtli, 'Did They Like It entry exists');
  assert.doesNotMatch(dtli, /BRO-9573|already audited|existing audit/i);
  assert.match(document, /didtheynotice\.com[^\n]*BRO-9573/i);
});
