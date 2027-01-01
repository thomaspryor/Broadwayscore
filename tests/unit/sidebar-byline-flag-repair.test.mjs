import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { clearSidebarBylineFlag } = require('../../scripts/lib/sidebar-byline-flag-repair');
const body = 'A long review of the production and its performers. '.repeat(30);
const record = () => ({ outletId: 'around-the-town-chicago', criticName: 'Alan Bresloff', misattributedFullText: true, extractedByline: 'Jacob Davis', expectedCritic: 'Alan Bresloff', fullText: `${body} Post navigation Previous show Next show Reviewed by Jacob Davis` });

test('clears a flag proven to come from the navigation', () => {
  const r = record();
  assert.equal(clearSidebarBylineFlag(r), true);
  assert.equal(r.misattributedFullText, undefined);
  assert.equal(r.extractedByline, undefined);
  assert.equal(r.expectedCritic, undefined);
});

test('retains flags when evidence is ambiguous', () => {
  for (const change of [
    r => { r.fullText = `${body} Reviewed by Jacob Davis Post navigation Previous Next Jacob Davis`; },
    r => { r.fullText = `${body} Post navigation Previous Next Reviewed by Someone Else`; },
    r => { r.fullText = `${body} Post navigation Previous Next Reviewed by Jacob Davis and Alan Bresloff`; },
    r => { r.fullTextWrongAuthor = true; },
    r => { r.outletId = 'another-outlet'; },
    r => { r.fullText = `${body} Post navigation is a phrase Reviewed by Jacob Davis`; },
    r => { r.fullText = `${body} Reviewed by Mary Smith Post navigation Previous Next Reviewed by Jacob Davis`; },
  ]) {
    const r = record(); change(r);
    assert.equal(clearSidebarBylineFlag(r), false);
    assert.equal(r.misattributedFullText, true);
  }
});
