// BRO-7898 class guard: a byline-less aggregator stub whose quote sits inside the outlet's own
// (syndicated-excluded) full review must be flagged as a cross-outlet copy, never stay live as a second row.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { excerptContainmentFlags } = require('./cross-outlet-group.js');

const words = (n, p) => Array.from({ length: n }, (_, i) => `${p}${i}`).join(' ');
const body = `${words(60, 'alpha')} the director lays it on thick to set a vibe and the dance hits regular beats ${words(300, 'omega')}`;

test('stub quote contained in the outlet complete review (excluded as syndicated) is flagged', () => {
  const entries = [
    { file: 'nytg--joe.json', data: { outletId: 'nytg', outlet: 'NYT', criticName: 'Joe', url: 'https://x/a', fullText: body, contentTier: 'complete' } },
    { file: 'nydailynews--chris-jones.json', data: { outletId: 'nydailynews', criticName: 'Chris Jones', url: 'https://x/b', fullText: body, contentTier: 'complete', syndicatedDuplicate: true } },
    { file: 'nydailynews--unknown.json', data: { outletId: 'nydailynews', criticName: null, url: null, fullText: null, contentTier: 'excerpt', source: 'bww-roundup', bwwExcerpt: 'the director lays it on thick to set a vibe and the dance hits regular beats' } },
  ];
  const { flags } = excerptContainmentFlags(entries);
  assert.ok(flags.some(f => f.file === 'nydailynews--unknown.json'), 'stub must be flagged');
});
