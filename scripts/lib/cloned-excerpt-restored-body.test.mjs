// BRO-10502: a restored review keeps its parked wrongFullText beside the live
// body. The duplicate check must still see it as live.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const guard = createRequire(import.meta.url)('./cloned-excerpt-guard.js');

const body = 'The revival at the Old Vic finds its footing slowly but lands a devastating final act. '.repeat(8);

test('restored body with a leftover parked copy is live', () => {
  assert.equal(guard.isFileExcluded({ fullText: body, wrongFullText: 'old junk page' }), false);
});

test('a parked body with no live text still excludes', () => {
  for (const fullText of [null, undefined, '', '   ']) {
    assert.equal(guard.isFileExcluded({ fullText, wrongFullText: body }), true);
  }
});

test('other verdicts still exclude a restored file', () => {
  assert.equal(guard.isFileExcluded({ fullText: body, wrongFullText: 'x', wrongShow: true }), true);
  assert.equal(guard.isFileExcluded({ fullText: body, duplicateOf: 'a--b.json' }), true);
  assert.equal(guard.isFileExcluded({ fullText: body, wrongFullText: true }), true);
});

test('a restored file counts as the attested sibling of a web-search copy', () => {
  const attested = { outletId: 'variety', criticName: 'Jane Roe', fullText: body, wrongFullText: 'old page', source: 'dtli' };
  const incoming = { outletId: 'variety', criticName: 'John Doe', fullText: body, source: 'web-search' };
  assert.equal(guard.phantomOfSibling('variety--john-doe.json', incoming, [{ file: 'variety--jane-roe.json', data: attested }]), 'variety--jane-roe.json');
});
