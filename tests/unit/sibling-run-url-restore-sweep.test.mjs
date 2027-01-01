import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sweepCandidate } = require('../../scripts/lib/sibling-run-url-restore.js');

const shows = [
  { id: 'tn-rsc-2024', title: 'Twelfth Night', openingDate: '2024-12-12' },
  { id: 'tn-barbican-2025', title: 'Twelfth Night', openingDate: '2025-12-16' },
  { id: 'other-2025', title: 'Another Play', openingDate: '2025-12-16' },
];
const base = { url: 'https://x.test/barbican', urlCorrectedFrom: 'https://x.test/stratford', publishDate: '2025-12-21', wrongProduction: true };

test('hidden review repointed at a sibling run is a candidate', () => {
  assert.deepEqual(sweepCandidate(base, shows[0], shows), { kind: 'date-by-sibling', sibling: 'tn-barbican-2025' });
});

test('dates in display form are read', () => {
  assert.equal(sweepCandidate({ ...base, publishDate: 'December 21st, 2025' }, shows[0], shows)?.sibling, 'tn-barbican-2025');
});

test('live, untouched or own-run files are not candidates', () => {
  assert.equal(sweepCandidate({ ...base, wrongProduction: false }, shows[0], shows), null);
  assert.equal(sweepCandidate({ ...base, urlCorrectedFrom: undefined }, shows[0], shows), null);
  assert.equal(sweepCandidate({ ...base, publishDate: '2024-12-15' }, shows[0], shows), null);
  assert.equal(sweepCandidate(base, shows[2], shows), null);
});

test('class-a-sibling-run flag is a candidate even without a date', () => {
  assert.deepEqual(
    sweepCandidate({ ...base, publishDate: null, wrongProduction: false, wrongProductionReason: 'class-a-sibling-run' }, shows[0], shows),
    { kind: 'flagged', sibling: null },
  );
});

test('runs opening weeks apart: the nearest sibling wins, not the first listed', () => {
  const runs = [
    { id: 'gielgud', title: '2:22 A Ghost Story', openingDate: '2021-12-04' },
    { id: 'later', title: '2:22 A Ghost Story', openingDate: '2021-09-20' },
    { id: 'noel-coward', title: '2:22 A Ghost Story', openingDate: '2021-08-11' },
  ];
  assert.equal(sweepCandidate({ ...base, publishDate: '2021-08-12' }, runs[0], runs)?.sibling, 'noel-coward');
});
