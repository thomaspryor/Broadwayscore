// BRO-10333: fixture guard for reviewable held manifests, not proof the private backfill ran.
// The outstanding file-by-file decisions are in docs/bro-10333-held-verdict-review.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildRepairManifest, decideRestore } = require('../../scripts/lib/bare-cv-repair.js');
const file = 'example-2026/critic.json';
const bare = { wrongProduction: false, wrongArticle: false, isFilmTv: false };
const record = (cv, extra = {}) => ({ showId: 'example-2026', url: 'https://example.org/review', contentVerification: cv, ...extra });
const full = (extra = {}) => ({ ...bare, verifiedAt: '2026-12-01T00:00:00.000Z', confidence: 'high', ...extra });
const ref = (n) => ({ blob: String(n).repeat(40), commit: String(n + 5).repeat(40) });

function build(current, history) {
  const versions = history.map((_, i) => ref(i + 1));
  return buildRepairManifest([file], () => structuredClone(current), new Map([[file, versions]]),
    new Map(versions.map((v, i) => [v.blob, history[i]])));
}

for (const [name, flags, verdict, reason] of [
  ['true production flag', { wrongProduction: true }, {}, 'wrongProduction is true'],
  ['true article flag', { wrongArticle: true }, {}, 'wrongArticle is true'],
  ['film flag', { isFilmTv: true }, {}, 'isFilmTv is true'],
  ['invalid verdict', {}, { isValid: false }, 'source verdict says isValid false'],
  ['wrong show', {}, { wrongShow: true }, 'source verdict says wrongShow'],
  ['non-review', {}, { articleType: 'interview' }, 'source verdict says non-review articleType'],
  ['unexpected article type', {}, { articleType: 'PRIVATE VERDICT' }, 'source verdict says non-review articleType'],
]) {
  test(`held ${name} retains its source without becoming restorable`, () => {
    const current = record({ ...bare, ...flags });
    const old = record(full({ ...flags, ...verdict, reasoning: 'PRIVATE VERDICT', fullText: 'PRIVATE TEXT' }));
    const result = build(current, [old]);
    assert.deepEqual(result.held, [file]);
    assert.deepEqual(result.entries, []);
    assert.equal(decideRestore(current, old).state, 'held');
    assert.deepEqual(result.heldSources, [{ file, ...ref(1), reason }]);
    assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  });
}

test('an overruled verdict retains both revisions, even when the newer verdict is unstamped', () => {
  for (const newer of [full({ wrongProduction: true }), { ...bare, confidence: 'low' }]) {
    const result = build(record(bare), [record(newer), record(full())]);
    assert.deepEqual(result.entries, []);
    assert.deepEqual(result.heldSources, [{
      file, ...ref(2), reason: 'a newer full verdict disagrees with the matching one', supersededBy: ref(1),
    }]);
  }
});

test('clean, missing-history, other-review and other-show cases keep their existing classification', () => {
  const clean = build(record(bare), [record(full())]);
  assert.deepEqual(clean.entries, [{ file, ...ref(1) }]);
  assert.deepEqual(clean.heldSources, []);
  assert.deepEqual(clean.counts, { bare: 1, restorable: 1, held: 0, noFullVerdict: 0 });
  for (const history of [[], [record(full(), { url: 'https://example.org/other' })], [record(full(), { showId: 'other' })]]) {
    const result = build(record(bare), history);
    assert.deepEqual(result.counts, { bare: 1, restorable: 0, held: 0, noFullVerdict: 1 });
    assert.deepEqual(result.entries, []);
    assert.deepEqual(result.heldSources, []);
  }
});

test('only immutable references are published, including for the superseding revision', () => {
  const versions = new Map([[file, [{ ...ref(1), fullText: 'PRIVATE' }, { ...ref(2), reasoning: 'PRIVATE' }]]]);
  const blobs = new Map([[ref(1).blob, record(full({ wrongProduction: true }))], [ref(2).blob, record(full())]]);
  const result = buildRepairManifest([file], () => record(bare), versions, blobs);
  assert.deepEqual(result.heldSources?.[0]?.supersededBy, ref(1));
  assert.ok(!JSON.stringify(result).includes('PRIVATE'));
});
