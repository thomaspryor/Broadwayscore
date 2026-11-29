// BRO-8324 (owner decision 2026-11-25, option A): reviews of preview performances count.
// The anticipatory ingest gate used to reject any review dated more than 2 days before
// openingDate, so Rolandcat's Afronauts review (Nov 17, previews started Nov 14) was
// dropped while Monstagigz's (Nov 15) was counted. These tests pin the gate and make
// sure every caller passes previewsStartDate, so the gate and its re-checks agree.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { isAnticipatoryPreviewPost, PREVIEW_START_MAX_LEAD_DAYS } = require('./content-filters.js');

const WE = { category: 'west-end', previewsStartDate: '2026-11-14' };
const OPEN = '2026-11-23';

test('Afronauts: a review during previews is not anticipatory (Rolandcat, Nov 17)', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', WE).rejected, false);
});

test('Afronauts: Monstagigz and Rolandcat get the same verdict', () => {
  const a = isAnticipatoryPreviewPost('2026-11-15', OPEN, 'monstagigz', WE).rejected;
  const b = isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', WE).rejected;
  assert.equal(a, b);
});

test('a post dated before the first preview is still rejected', () => {
  const r = isAnticipatoryPreviewPost('2026-11-10', OPEN, 'rolandcat', WE);
  assert.equal(r.rejected, true);
  assert.equal(r.daysBeforeOpening, 13);
});

test('without previewsStartDate the old 2-day grace still applies (no behavior change)', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', { category: 'west-end' }).rejected, true);
  assert.equal(isAnticipatoryPreviewPost('2026-11-21', OPEN, 'rolandcat', { category: 'west-end' }).rejected, false);
});

test('preview-heavy outlets keep the strict gate even after previews start', () => {
  const r = isAnticipatoryPreviewPost('2026-11-17', OPEN, 'frontmezzjunkies', WE);
  assert.equal(r.rejected, true);
  assert.equal(r.outletCategory, 'preview-heavy');
});

test('a previewsStartDate far before opening (interrupted run) is ignored', () => {
  const lead = PREVIEW_START_MAX_LEAD_DAYS + 40;
  const ps = new Date(Date.parse(OPEN) - lead * 86400000).toISOString().slice(0, 10);
  const mid = new Date(Date.parse(OPEN) - (lead - 10) * 86400000).toISOString().slice(0, 10);
  assert.equal(isAnticipatoryPreviewPost(mid, OPEN, 'rolandcat', { category: 'west-end', previewsStartDate: ps }).rejected, true);
});

test('a previewsStartDate after openingDate or unparseable is ignored', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'x', { category: 'west-end', previewsStartDate: '2026-12-01' }).rejected, true);
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'x', { category: 'west-end', previewsStartDate: 'nonsense' }).rejected, true);
});

test('humanReviewedEarlyPublish still bypasses everything', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-01-01', OPEN, 'x', { ...WE, humanReviewedEarlyPublish: true }).rejected, false);
});

test('rejection reason names the first preview when the cutoff was lowered', () => {
  const r = isAnticipatoryPreviewPost('2026-11-10', OPEN, 'rolandcat', WE);
  assert.match(r.reason, /before the first preview \(2026-11-14\)/);
});

test('an explicit graceDays override is not lowered by previewsStartDate', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-17', OPEN, 'rolandcat', { ...WE, graceDays: 2 }).rejected, true);
});

test('boundaries: first preview day accepted, day before rejected', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-11-14', OPEN, 'x', WE).rejected, false);
  assert.equal(isAnticipatoryPreviewPost('2026-11-13', OPEN, 'x', WE).rejected, true);
});

test('lead of exactly the max is honoured, one more day is ignored', () => {
  const day = (n) => new Date(Date.parse(OPEN) - n * 86400000).toISOString().slice(0, 10);
  const at = { category: 'west-end', previewsStartDate: day(PREVIEW_START_MAX_LEAD_DAYS) };
  const over = { category: 'west-end', previewsStartDate: day(PREVIEW_START_MAX_LEAD_DAYS + 1) };
  assert.equal(isAnticipatoryPreviewPost(day(PREVIEW_START_MAX_LEAD_DAYS - 1), OPEN, 'x', at).rejected, false);
  assert.equal(isAnticipatoryPreviewPost(day(PREVIEW_START_MAX_LEAD_DAYS - 1), OPEN, 'x', over).rejected, true);
});

test('off-west-end keeps its 14-day grace when previews started later than that', () => {
  const o = { category: 'off-west-end', previewsStartDate: '2026-11-13' }; // 10d before opening
  assert.equal(isAnticipatoryPreviewPost('2026-11-11', OPEN, 'x', o).rejected, false); // 12d, inside 14d grace
  assert.equal(isAnticipatoryPreviewPost('2026-11-03', OPEN, 'x', o).rejected, true); // 20d
});

// BRO-8471: regional opening dates are mostly review-seeded and run late, and regional
// houses have no embargo cadence, so regional gets the 14-day off-Broadway grace.
test('regional: a review 8 days before a review-seeded opening is accepted (Bat Boy, Umbrella Stage)', () => {
  const r = isAnticipatoryPreviewPost('2026-10-05', '2026-10-13', 'stageandcinema', { category: 'regional' });
  assert.equal(r.rejected, false);
  // Same input under the Broadway default would still be rejected: the change is category-scoped.
  assert.equal(isAnticipatoryPreviewPost('2026-10-05', '2026-10-13', 'stageandcinema', { category: 'broadway' }).rejected, true);
});

test('regional: past the 14-day grace is still rejected, and preview-heavy outlets stay strict', () => {
  assert.equal(isAnticipatoryPreviewPost('2026-09-20', '2026-10-13', 'x', { category: 'regional' }).rejected, true); // 23d
  assert.equal(isAnticipatoryPreviewPost('2026-10-12', '2026-10-13', 'frontmezzjunkies', { category: 'regional' }).rejected, true);
});

// Class guard: any caller that forgets previewsStartDate would re-reject (or re-flag on
// rebuild) the reviews this gate now admits. Scan every non-test caller. The two page
// classifiers (non-review-url-patterns, reddit-review-judge) opt out on purpose and say so
// with a BRO-8324-STRICT marker.
test('every isAnticipatoryPreviewPost caller passes previewsStartDate', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|cjs|mjs)$/.test(e.name) && !/\.test\./.test(e.name)) files.push(p);
    }
  })(root);
  const offenders = [];
  let calls = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (f.endsWith('content-filters.js')) continue; // the definition
    const re = /isAnticipatoryPreviewPost\(/g;
    let m;
    while ((m = re.exec(src))) {
      const before = src.slice(Math.max(0, m.index - 3), m.index);
      if (/function\s*$/.test(src.slice(Math.max(0, m.index - 20), m.index))) continue;
      // skip comment mentions: line starts with // or *
      const lineStart = src.lastIndexOf('\n', m.index) + 1;
      if (/^\s*(\/\/|\*|\/\*)/.test(src.slice(lineStart, m.index))) continue;
      calls++;
      const window = src.slice(m.index, m.index + 900);
      if (!/previewsStartDate|BRO-8324-STRICT/.test(window)) offenders.push(`${path.relative(root, f)}:${src.slice(0, m.index).split('\n').length}`);
    }
  }
  assert.ok(calls >= 5, `expected to find the known callers, found ${calls}`);
  assert.deepEqual(offenders, [], `callers missing previewsStartDate (or a BRO-8324-STRICT marker): ${offenders.join(', ')}`);
});
