import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('competitor scan records decisions for the named candidates', () => {
  const document = readFileSync('memory/broadway-competitor-audit-candidates.md', 'utf8');
  for (const name of ['Broadway Radar', 'Theatre Gold', 'Aklaim', 'Theatreview', 'BroadwayWorld My Shows', 'Curtain Call', 'Theatregoer']) {
    assert.match(document, new RegExp(`^\\d+\\. \\*\\*${name}\\*\\*.*(?:Full audit|No full audit)`, 'm'), name);
  }
});
