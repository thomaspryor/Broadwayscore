// RULE21 BRO-10455: same-outlet text and published-quote twins, including inherited rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { findSameOutletTwins, settleSameOutletTwin } = require('../../scripts/lib/same-text-across-outlets');
const { publishedTwinFiles, scanSameOutletTwins } = require('../../scripts/lib/same-outlet-twin-scan');

const story = (tag = 'scene') => Array.from({ length: 240 }, (_, i) => `${tag}${i} gives the actors another choice`).join(' ');
const quote = 'This production gives the actors room to make every choice matter.';
const file = (criticName, fullText = story(), extra = {}) => ({
  file: `${(criticName || 'unknown').toLowerCase().replace(/\W+/g, '-')}.json`, outletId: 'paper',
  data: { criticName, fullText, url: `https://paper.example/${criticName || 'unknown'}`, ...extra },
});
const row = (f, extra = {}) => ({ showId: 'demo', outletId: f.outletId, criticName: f.data.criticName, url: f.data.url, ...extra });
const pair = (a, b) => {
  assert.equal(findSameOutletTwins([a, b]).length, 1);
  return settleSameOutletTwin(a, b);
};

test('two names, with the real byline printed in either text', () => {
  const a = file('Ann Able'), b = file('Ben Baker', `By Ann Able\n${story()}`);
  assert.deepEqual(pair(a, b), { copy: b.file, keep: a.file, reason: 'printed-byline' });
  assert.deepEqual(pair(b, a), { copy: b.file, keep: a.file, reason: 'printed-byline' });
});

test('a closing signature settles the name; mentions and photo credits do not', () => {
  const a = file('Ann Able'), b = file('Ben Baker', `${story()}\nAnn Able`);
  assert.equal(pair(a, b).keep, a.file);
  for (const ending of ['\nPhotos by Ann Able', '\nThe director was inspired by Ann Able.', '\nManage Preferences']) {
    assert.equal(pair(a, file('Ben Baker', story() + ending)).copy, null);
  }
});

test('a blank name loses to a real one; placeholder names are also blank', () => {
  for (const name of [null, '', 'Unknown', 'Staff']) {
    const a = file(name), b = file('Ann Able');
    assert.deepEqual(pair(a, b), { copy: a.file, keep: b.file, reason: 'blank-byline' });
  }
});

test('no evidence reports the pair without hiding anything', () => {
  assert.equal(pair(file('Ann Able'), file('Ben Baker')).copy, null);
});

test('separate reviews at one outlet, short text, another outlet and the same name are left alone', () => {
  assert.deepEqual(findSameOutletTwins([file('Ann Able'), file('Ben Baker', story('other'))]), []);
  assert.deepEqual(findSameOutletTwins([file('Ann Able', 'A fine evening'), file('Ben Baker', 'A fine evening')]), []);
  assert.deepEqual(findSameOutletTwins([file('Ann Able'), { ...file('Ben Baker'), outletId: 'other' }]), []);
  assert.deepEqual(findSameOutletTwins([file('Ann Able'), { ...file('Ann Able'), file: 'second.json' }]), []);
});

test('six-word overlap at 0.8 qualifies; below it does not', () => {
  const words = Array.from({ length: 105 }, (_, i) => `word${i}`);
  const a = file('Ann Able', words.join(' '));
  const b = (shared) => file('Ben Baker', [...words.slice(0, shared), ...Array.from({ length: 105 - shared }, (_, i) => `other${i}`)].join(' '));
  assert.equal(findSameOutletTwins([a, b(85)])[0].overlap, 0.8);
  assert.deepEqual(findSameOutletTwins([a, b(84)]), []);
});

test('a published quote catches a twin even without matching full text', () => {
  const a = file('Ann Able'), b = file('Ben Baker', '');
  const files = [a, b].map((f) => ({ ...f, row: row(f, { pullQuote: quote }) }));
  assert.equal(findSameOutletTwins(files)[0].signal, 'published-quote');
  assert.deepEqual(findSameOutletTwins(files.map((f) => ({ ...f, row: { ...f.row, pullQuote: 'A fine show' } }))), []);
  files[1].row.showId = 'other-show';
  assert.deepEqual(findSameOutletTwins(files), []);
});

test('conflicting or third-party printed bylines never fall back to a real name', () => {
  for (const byline of ['Ben Baker', 'Cam Cole']) {
    const a = file('Ann Able', `By Ann Able\n${story()}`), b = file('Ben Baker', `By ${byline}\n${story()}`);
    assert.equal(pair(a, b).reason, 'conflicting-byline');
  }
  assert.equal(pair(file(null, `By Cam Cole\n${story()}`), file('Ann Able')).copy, null);
});

test('two separately signed reviews stay visible even when a quote was copied between them', () => {
  const a = file('Ann Able', `By Ann Able\n${story()}`), b = file('Ben Baker', `By Ben Baker\n${story('other')}`);
  const files = [a, b].map((f) => ({ ...f, row: row(f, { pullQuote: quote }) }));
  assert.equal(findSameOutletTwins(files)[0].signal, 'published-quote');
  assert.equal(settleSameOutletTwin(...files).copy, null);
});

function fixture(filesByShow, rows) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'same-outlet-twins-'));
  for (const [show, files] of Object.entries(filesByShow)) {
    fs.mkdirSync(path.join(root, show), { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(root, show, f.file), JSON.stringify(f));
  }
  const alerts = [], writes = [];
  return {
    root, alerts, writes,
    options: {
      rows, dryRun: false,
      loadFiles: (show) => fs.existsSync(path.join(root, show)) ? fs.readdirSync(path.join(root, show)).map((name) => JSON.parse(fs.readFileSync(path.join(root, show, name), 'utf8'))) : [],
      readPageAuthor: async () => null,
      writeReview: (name, data) => { writes.push(name); fs.writeFileSync(path.join(root, name), JSON.stringify({ data })); return true; },
      routeAlert: async (alert) => { alerts.push(alert); },
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

test('the writer marks only the loser wrongAttribution and keeps all other fields', async () => {
  const a = file('Ann Able', `By Ann Able\n${story()}`), b = file('Ben Baker', story(), { assignedScore: 71 });
  const f = fixture({ demo: [a, b, file('Cam Cole', story('independent'))] }, [row(a), row(b)]);
  try {
    const result = await scanSameOutletTwins(f.options);
    assert.equal(result.written, 1);
    assert.deepEqual(f.writes, ['demo/ben-baker.json']);
    const data = JSON.parse(fs.readFileSync(path.join(f.root, f.writes[0]), 'utf8')).data;
    assert.equal(data.wrongAttribution, true);
    assert.equal(data.assignedScore, 71);
    assert.match(data.wrongAttributionReason, /demo\/ann-able.json; printed-byline/);
    assert.equal(f.alerts.length, 0);
  } finally { f.cleanup(); }
});

test('unresolved pairs route one stable owner-alert-router card naming both files, without writes', async () => {
  const a = file('Ann Able'), b = file('Ben Baker');
  const f = fixture({ demo: [a, b] }, [row(a), row(b)]);
  try {
    const result = await scanSameOutletTwins(f.options);
    assert.equal(result.findings.length, 1);
    assert.deepEqual(f.writes, []);
    assert.equal(f.alerts.length, 1);
    assert.equal(f.alerts[0].disposition, 'auto');
    assert.equal(f.alerts[0].verify.line, 'VERIFY: owner-judgment');
    assert.match(f.alerts[0].description, /Ann Able[\s\S]*Ben Baker/);
    const key = f.alerts[0].conditionKey;
    await scanSameOutletTwins({ ...f.options, rows: [row(b), row(a)] });
    assert.equal(f.alerts[1].conditionKey, key, 'router can deduplicate across runs and row order');
  } finally { f.cleanup(); }
});

test('an inherited published row is matched in the earlier run folder', async () => {
  const a = file('Ann Able', ''), b = file('Ben Baker', '');
  const f = fixture({ demo: [a], earlier: [b] }, [row(a, { pullQuote: quote }), row(b, { inheritedFromShowId: 'earlier', pullQuote: quote })]);
  try {
    const records = publishedTwinFiles(f.options.rows, f.options.loadFiles).get('demo');
    assert.deepEqual(records.map((r) => r.file), ['demo/ann-able.json', 'earlier/ben-baker.json']);
    const result = await scanSameOutletTwins(f.options);
    assert.equal(result.findings[0].signal, 'published-quote');
    assert.match(f.alerts[0].description, /earlier\/ben-baker.json/);
  } finally { f.cleanup(); }
});

test('page authors precede blank-name fallback and conflicting pages stay visible', async () => {
  for (const [author, expected] of [['Ann Able', 'page-author'], ['Cam Cole', 'conflicting-byline'], [null, 'blank-byline']]) {
    const a = file(null), b = file('Ann Able');
    const f = fixture({ demo: [a, b] }, [row(a), row(b)]);
    try {
      const result = await scanSameOutletTwins({ ...f.options, readPageAuthor: async () => author });
      assert.equal(result.findings[0].reason, expected);
      assert.equal(f.writes.length, expected === 'conflicting-byline' ? 0 : 1);
    } finally { f.cleanup(); }
  }
});

test('printed evidence wins without fetching; dry runs never write, fetch or alert', async () => {
  const a = file('Ann Able', `By Ann Able\n${story()}`), b = file('Ben Baker');
  const f = fixture({ demo: [a, b] }, [row(a), row(b)]);
  try {
    const never = () => { throw new Error('unexpected side effect'); };
    const result = await scanSameOutletTwins({ ...f.options, dryRun: true, readPageAuthor: never, writeReview: never, routeAlert: never });
    assert.equal(result.findings[0].reason, 'printed-byline');
    assert.equal(result.pageReads, 0);
    assert.equal(result.written, 0);
    await scanSameOutletTwins({ ...f.options, readPageAuthor: never });
  } finally { f.cleanup(); }
});

test('protected and unmatched files are reported without mutation', async () => {
  const a = file('Ann Able', `By Ann Able\n${story()}`), b = file(null);
  const f = fixture({ demo: [a, b] }, [row(a), row(b)]);
  try {
    assert.equal((await scanSameOutletTwins({ ...f.options, canFlag: () => false })).findings[0].reason, 'protected-review');
    const result = await scanSameOutletTwins({ ...f.options, loadFiles: () => [], rows: [row(a, { pullQuote: quote }), row(b, { pullQuote: quote })] });
    assert.equal(result.findings[0].reason, 'source-file-unmatched');
    assert.deepEqual(f.writes, []);
  } finally { f.cleanup(); }
});

test('failed page reads stay reportable, and a refused write cannot claim a flag', async () => {
  const a = file(null), b = file('Ann Able');
  const f = fixture({ demo: [a, b] }, [row(a), row(b)]);
  try {
    const result = await scanSameOutletTwins({ ...f.options,
      readPageAuthor: async () => { throw new Error('page unavailable'); }, writeReview: () => false });
    assert.equal(result.written, 0);
    assert.equal(result.findings[0].reason, 'write-held');
    assert.equal(f.alerts.length, 1);
  } finally { f.cleanup(); }
});

test('the same source pair inherited onto another show still routes only one card', async () => {
  const a = file('Ann Able'), b = file('Ben Baker');
  const rows = [row(a), row(b), row(a, { showId: 'later', inheritedFromShowId: 'demo' }), row(b, { showId: 'later', inheritedFromShowId: 'demo' })];
  const f = fixture({ demo: [a, b] }, rows);
  try {
    const result = await scanSameOutletTwins(f.options);
    assert.equal(result.findings.length, 2);
    assert.equal(result.pageReads, 2, 'same URLs are read once');
    assert.equal(f.alerts.length, 1);
  } finally { f.cleanup(); }
});

test('unmatched pair alert keys survive row reordering', async () => {
  const a = file('Ann Able'), b = file('Ben Baker');
  const rows = [row(a, { pullQuote: quote }), row(b, { pullQuote: quote })];
  const f = fixture({}, rows);
  try {
    await scanSameOutletTwins(f.options);
    await scanSameOutletTwins({ ...f.options, rows: [...rows].reverse() });
    assert.equal(f.alerts[0].conditionKey, f.alerts[1].conditionKey);
  } finally { f.cleanup(); }
});

test('three conflicting pair decisions cannot hide every copy', async () => {
  const files = [file('Ann Able'), file('Ben Baker'), file('Cam Cole')];
  const f = fixture({ demo: files }, files.map((v) => row(v)));
  try {
    const result = await scanSameOutletTwins({ ...f.options, readPageAuthor: async ({ url }) => url.endsWith('Ann Able') ? 'Ben Baker' : null });
    assert.ok(result.written < files.length);
    const removed = new Set(f.writes);
    assert.ok(result.findings.filter((p) => p.copy).every((p) => !removed.has(p.keep)));
  } finally { f.cleanup(); }
});

test('page reads are cached and bounded at ten URLs per run', async () => {
  const filesByShow = {}, rows = [];
  for (let i = 0; i < 8; i++) {
    const files = [file(`Ann Able${i}`), file(`Ben Baker${i}`)];
    filesByShow[`show${i}`] = files;
    rows.push(...files.map((f) => row(f, { showId: `show${i}` })));
  }
  const f = fixture(filesByShow, rows);
  try {
    let calls = 0;
    const result = await scanSameOutletTwins({ ...f.options, readPageAuthor: async () => { calls++; return null; } });
    assert.equal(calls, 10);
    assert.equal(result.pageReads, 10);
    assert.equal(f.alerts.length, 8);
  } finally { f.cleanup(); }
});
