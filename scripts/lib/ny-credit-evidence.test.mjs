import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const { compareIssues, FOCUS } = require('./ny-credit-evidence.js');
const { RECEIVED, ALLOCATED } = require('./ny-tax-credit.js');

const digest = b => createHash('sha256').update(b).digest('hex');
const encode = o => Buffer.from(JSON.stringify({ shows: o }));
const row = {
  row: 2, slug: 'synthetic-a', id: 'synthetic-a-2024', opening: '2024-02-28', closing: '2024-03-01',
  runDays: 2, issued: '2025-01-01', certificateUSD: 100,
};
const edition = { ...FOCUS, archiveSha256: 'e'.repeat(64) };
function fixture(records = [row]) {
  const shows = records.map(r => ({
    id: r.id, slug: r.slug, openingDate: r.opening, closingDate: r.closing,
    category: 'broadway', market: 'broadway', status: 'closed',
  }));
  const commercial = Object.fromEntries(records.map(r => [r.slug, {
    modelLastRun: '2026-12-26', modelMethod: 'weekly-model', modelTaxCreditCounted: 125.237,
    notes: 'Do not print this note',
  }]));
  const s = encode(shows), c = encode(commercial);
  const ledger = {
    source: edition.source, published: edition.published, archiveSha256: edition.archiveSha256,
    verified: edition.verified, version: 1, snapshot: '2026-12-26', records: structuredClone(records),
    showsSha256: digest(s), commercialSha256: digest(c),
  };
  const reviewed = [...records].sort((a, b) => a.row - b.row).map(r =>
    [r.row, r.id, r.slug, r.opening, r.closing, r.runDays, r.issued, r.certificateUSD]);
  ledger.rowsSha256 = digest(JSON.stringify(reviewed));
  return { ledger, knownOn: '2026-12-26', shows: s, commercial: c, edition: { ...edition, rowsSha256: ledger.rowsSha256 } };
}
function edit(q, key, fn) {
  const x = JSON.parse(q[key]).shows;
  fn(x);
  q[key] = encode(x);
  q.ledger[key + 'Sha256'] = digest(q[key]);
  return q;
}
const money = updates => edit(fixture(), 'commercial', c => Object.assign(c[row.slug], updates));
const result = q => compareIssues(q).results[0];

test('certificate face value only, with counted USD rounded to cents, never cash or a return', () => {
  const q = fixture(), before = JSON.stringify([q, RECEIVED, ALLOCATED]);
  assert.deepEqual(result(q), {
    row: 2, slug: row.slug, issued: '2025-01-01', certificateUSD: 100, modelDay: '2026-12-26',
    status: 'different', countedCents: 12524, differenceCents: -2524,
  });
  assert.equal(JSON.stringify([q, RECEIVED, ALLOCATED]), before);
  assert.equal(result(money({ modelTaxCreditCounted: 0 })).differenceCents, 10000);
  assert.equal(result(money({ modelTaxCreditCounted: 100 })).status, 'same');
  assert.equal(result(money({ modelTaxCreditCounted: 100.005 })).differenceCents, -1);
  assert.throws(() => compareIssues({ ...q, edition: FOCUS }));
});

test('missing, excluded or nonweekly is unknown, never zero, includes older explicit amounts only as a hold', () => {
  for (const patch of [{ modelTaxCreditCounted: undefined }, { modelTaxCreditCounted: null },
    { modelTaxCreditExcluded: 10, modelTaxCreditCounted: 0 }, { modelMethod: 'ai-estimated' }, { modelLastRun: undefined }]) {
    const r = result(money(patch));
    assert.equal(r.status, 'unknown');
    assert.equal(r.differenceCents, null);
  }
  const prior = fixture([{ ...row, slug: 'tammy-faye-2024' }]);
  assert.equal(result(prior).status, 'prior-report');
  assert.equal(result(prior).differenceCents, null);
  for (const v of [-1, '20', 3000001, {}]) assert.throws(() => result(money({ modelTaxCreditCounted: v })));
});

test('compare the pinned production only and require the entire reviewed mapping', () => {
  for (const mutate of [
    q => { q.shows = Buffer.concat([q.shows, Buffer.from(' ')]); },
    q => { q.commercial = Buffer.concat([q.commercial, Buffer.from(' ')]); },
    q => { q.ledger.records[0].certificateUSD++; },
    q => { q.ledger.records[0].row++; },
    q => { q.ledger.records[0].extra = true; },
    q => { q.ledger.source = 'unreviewed'; },
    q => { q.ledger.archiveSha256 = 'a'.repeat(64); },
    q => { q.ledger.rowsSha256 = 'a'.repeat(64); },
    q => { delete q.ledger.rowsSha256; },
    q => { q.ledger.rowsSha256 = 'unexpected'; },
    q => { q.edition.rowsSha256 = 'a'.repeat(64); },
    q => { q.ledger.edition = q.edition; },
    q => { q.ledger.archiveSha256 = FOCUS.archiveSha256; q.ledger.rowsSha256 = FOCUS.rowsSha256; },
    q => { q.ledger.version++; },
    q => { q.ledger.records = []; },
    q => edit(q, 'shows', s => s.push({ ...s[0], slug: 'alias' })),
    q => edit(q, 'shows', s => s.push({ ...s[0], id: 'alias' })),
    q => edit(q, 'shows', s => s.push({ ...s[0], id: 'alias', slug: row.id })),
    q => edit(q, 'commercial', c => { c[row.id] = c[row.slug]; }),
    q => edit(q, 'shows', s => { s[0].category = 'off-broadway'; }),
    q => edit(q, 'shows', s => { delete s[0].category; }),
    q => edit(q, 'shows', s => { s[0].category = null; }),
    q => edit(q, 'shows', s => { s[0].category = ''; }),
    q => edit(q, 'shows', s => { delete s[0].market; }),
    q => edit(q, 'shows', s => { s[0].market = 'west-end'; }),
    q => edit(q, 'shows', s => { s[0].openingDate = '2024-03-01'; }),
    q => edit(q, 'shows', s => { s[0].closingDate = '2024-03-02'; }),
    q => edit(q, 'shows', s => { s[0].status = 'open'; }),
  ]) {
    const q = fixture();
    mutate(q);
    assert.throws(() => result(q));
  }
  for (const change of [{ row: 122 }, { row: 48 }, { row: 0 }, { row: 151 }, { certificateUSD: 100.25 },
    { runDays: 3 }, { runDays: null }, { issued: '2025-02-29' }, { issued: '2023-02-03' },
    { issued: '2026-04-01' }, { issued: '2025-01-01T00:00:00Z' }]) {
    assert.throws(() => result(fixture([{ ...row, ...change }])));
  }
});

test('the commercial key cannot override a conflicting production identity', () => {
  const valid = { id: row.id, showId: row.id, slug: row.slug, category: 'broadway', market: 'broadway',
    openingDate: row.opening, closingDate: row.closing };
  assert.equal(result(money(valid)).status, 'different');
  for (const k of Object.keys(valid)) {
    assert.throws(() => result(money({ ...valid, [k]: 'other' })), k);
    assert.throws(() => result(money({ ...valid, [k]: null })), k);
  }
  for (const broken of [42, [], 'other']) {
    assert.throws(() => result(edit(fixture(), 'commercial', c => { c[row.slug] = broken; })));
  }
  assert.equal(result(edit(fixture(), 'commercial', c => { delete c[row.slug]; })).status, 'unknown');
  assert.equal(result(money({ modelLastRun: '2024-02-28' })).status, 'unknown');
});

test('calendar cutoffs use the later of verification, publication and issuance with no future comparison', () => {
  for (const bad of ['2024-02-30', '2025-04-31', '2024-00-12', '2024-13-12', '2025-03-00', '2025-03-32']) {
    assert.throws(() => result(fixture([{ ...row, issued: bad }])));
    assert.throws(() => result(money({ modelLastRun: bad })));
  }
  for (const [opening, closing, runDays] of [['2024-02-29', '2024-03-01', 1],
    ['2024-03-09', '2024-03-11', 2], ['2024-11-02', '2024-11-04', 2]]) {
    assert.equal(result(fixture([{ ...row, opening, closing, runDays }])).status, 'different');
  }
  for (const knownOn of ['2026-12-25', '2026-03-18', '2026-12-32', '2026-12-26Z', null]) {
    assert.throws(() => result({ ...fixture(), knownOn }));
  }
  for (const change of [{ published: '2026-03-18' }, { verified: '2026-12-25' },
    { snapshot: '2026-12-27' }, { snapshot: '2026-12-25' }]) {
    const q = fixture();
    Object.assign(q.ledger, change);
    assert.throws(() => result(q));
  }
  assert.throws(() => result(money({ modelLastRun: '2026-12-27' })));
  assert.throws(() => result(money({ modelLastRun: '2026-02-29' })));
  assert.equal(result({ ...fixture(), knownOn: '2027-01-01' }).modelDay, '2026-12-26');
});

test('no double counting, deterministic ordering, stable on shuffled input', () => {
  const b = { ...row, slug: 'synthetic-b', id: 'synthetic-b-2024', row: 1 };
  for (const patch of [{ row: row.row }, { id: row.id }, { slug: row.slug }]) {
    assert.throws(() => result(fixture([row, { ...b, ...patch }])));
  }
  const q = fixture([row, b]);
  assert.deepEqual(compareIssues(q).results.map(r => r.row), [1, 2]);
  edit(q, 'commercial', c => { c[row.slug].modelTaxCreditCounted = 400; });
  assert.deepEqual(compareIssues(q).results.map(r => r.row), [2, 1]);
  const expected = compareIssues(q);
  q.ledger.records.reverse();
  assert.deepEqual(compareIssues(q), expected);
});

test('real CLI rejects a fabricated ledger and never reads production files or leaks its contents', t => {
  const root = mkdtempSync(join(tmpdir(), 'test-credit-issues-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts/lib'), { recursive: true });
  mkdirSync(join(root, 'data'));
  // Copy only JS dependencies from this checkout. No data paths link back.
  const script = 'scripts/report-return-evidence.js';
  const q = fixture();
  assert.equal(q.ledger.records[0].slug, 'synthetic-a');
  for (const key of ['shows', 'commercial']) writeFileSync(join(root, 'data', key + '.json'), q[key]);
  function copy(name) {
    const from = new URL('../../' + name, import.meta.url);
    copyFileSync(from, join(root, name));
  }
  for (const f of ['cli-help', 'ny-credit-evidence', 'ny-tax-credit', 'return-evidence', 'broadway-journal',
    'commercial-return-snapshot', 'commercial-designations', 'our-recoup-estimate']) copy('scripts/lib/' + f + '.js');
  copy(script);
  const invoke = args => spawnSync(process.execPath, [script, ...args], {
    cwd: root, input: JSON.stringify(q.ledger), encoding: 'utf8', env: { TZ: 'UTC' },
  });
  const help = invoke(['--help', '--credit-issues']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--credit-issues/);
  assert.doesNotMatch(invoke(['--help']).stdout, /--credit-issues/);
  const flag = '--credit-issues', known = '--known-on=2026-12-26';
  assert.ok(Object.isFrozen(FOCUS));
  // Supplying a synthetic edition in the JSON must never choose a different mapping.
  q.ledger.edition = q.edition;
  assert.equal(invoke([flag, known]).status, 1);
  delete q.ledger.edition;
  q.ledger.archiveSha256 = FOCUS.archiveSha256;
  q.ledger.rowsSha256 = FOCUS.rowsSha256;
  for (const args of [[flag, known], [flag], [flag, flag, known], [flag, known, '--through=2026-12-26'], [known]]) {
    const r = invoke(args);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /^Return check stopped\./);
    assert.doesNotMatch(r.stderr, /synthetic|print this/);
  }
});
