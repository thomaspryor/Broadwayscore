// RULE21 BRO-10455: same-outlet text and published-quote twins, including inherited rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
const require = createRequire(import.meta.url);
// Name normalization must not depend on the half-hourly critic registry.
require('../../scripts/lib/critic-registry-reads')._internal.setRaw({ critics: {} });
const { findSameOutletTwins, settleSameOutletTwin, rowsAsFiledNow } = require('../../scripts/lib/same-text-across-outlets');
const { publishedTwinFiles, scanSameOutletTwins: scanTwins } = require('../../scripts/lib/same-outlet-twin-scan');
const { routeSameOutletTwinReport } = require('../../scripts/lib/same-outlet-twin-scan');

// Exercise both production phases with injected services and a fresh detector report.
async function scanSameOutletTwins(options) {
  const result = await scanTwins(options);
  await routeSameOutletTwinReport({ ...options, report: report(result.findings),
    currentRunId: '123', currentRunAttempt: '1', loadLedger: () => ({ conditions: {} }),
    resolveCondition: () => { throw new Error('no open alerts in this fixture'); } });
  return result;
}

// BRO-10570: a byline is a fact on the page. An unresolved pair is worker work, never a question for the owner.
function assertWorkerAlert(alert) {
  assert.doesNotMatch(JSON.stringify(alert), /DECISION NEEDED|owner-judgment/);
  assert.match(alert.hint, /Do not ask the owner/);
}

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

test('BRO-10571: a signature right after the shared passage counts in the middle of a newsletter', () => {
  const a = file('Ann Able');
  const issue = (name, tail = '') => `${story('other')}. Another item.—Cam Cole (Hall)\n${story()}, and it holds.—${name} (Signature Center)\n${story('later')}${tail}`;
  const ann = file('Ann Able', `${story()}, and it holds.`);
  assert.deepEqual(pair(ann, file('Ben Baker', issue('Ann Able'))), { copy: 'ben-baker.json', keep: 'ann-able.json', reason: 'printed-byline' });
  // His signature on another item of the same issue says nothing about this one.
  assert.equal(pair(ann, file('Ben Baker', issue('Cam Cole', '. Not shared with the other copy at all, this one.—Ben Baker (Hall)'))).copy, null);
  assert.equal(pair(a, file('Ben Baker', `${story()} praised by Ann Able in the lobby. ${story('later')}`)).copy, null);
});

test('BRO-10570/10572: a printed archive name alone never hides the copy that has the link and the stars', () => {
  const printed = file('Ann Able', story(), { source: 'theatre-record', url: null }), web = file('Ben Baker', story(), { originalScore: '4/5' });
  assert.equal(pair(printed, web).copy, null);
});

test('BRO-10573: two reviews that only share the site sidebar are not one article', () => {
  const sidebar = Array.from({ length: 2600 }, (_, i) => `side${i}`).join(' ');
  const a = file('Ann Able', `${story('one')} ${sidebar}`), b = file('Ben Baker', `${story('two')} ${sidebar}`);
  assert.deepEqual(findSameOutletTwins([a, b]), []);
  assert.equal(settleSameOutletTwin(a, b).reason, 'distinct-texts');
  const copy = file('Ben Baker', `${story('one')} ${sidebar}`);
  assert.equal(findSameOutletTwins([a, copy]).length, 1, 'a real copy is still found');
  const head = (tag) => Array.from({ length: 200 }, (_, i) => `${tag}${i}`).join(' ');
  assert.equal(findSameOutletTwins([file('Ann Able', `${head('menu')} ${story()}`), file('Ben Baker', `${head('nav')} ${story()}`)]).length, 1,
    'different page headers over one review are still a copy');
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
      routeAlert: async (alert) => { alerts.push(alert); return { dispatchOk: true }; },
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
  };
}

// RULE21: a quote is an alert signal, never proof against two distinct full texts.
for (const evidence of ['printed-byline', 'page-author', 'blank-byline']) {
  test(`RULE21: distinct texts sharing a quote cannot hide a review via ${evidence}`, async () => {
    const a = file('Ann Able', evidence === 'printed-byline' ? `By Ann Able\n${story()}` : story());
    const b = file(evidence === 'blank-byline' ? null : 'Ben Baker', story('independent'));
    for (const files of [[a, b], [b, a]]) {
      const f = fixture({ demo: files }, files.map((v) => row(v, { pullQuote: quote })));
      try {
        const result = await scanSameOutletTwins({ ...f.options,
          readPageAuthor: async ({ url }) => url === a.data.url ? 'Ann Able' : null });
        assert.equal(result.findings.length, 1);
        assert.equal(result.findings[0].signal, 'published-quote');
        assert.ok(result.findings[0].overlap !== null && result.findings[0].overlap < 0.8);
        assert.equal(result.findings[0].copy, null);
        assert.equal(result.written, 0);
        assert.deepEqual(f.writes, []);
        assert.equal(f.alerts.length, 1);
        assert.equal(result.pageReads, 0, 'contradictory full texts need no author fetch');
      } finally { f.cleanup(); }
    }
  });
}

test('RULE21: quote-only pairs with missing or short text still settle on evidence', async () => {
  for (const text of ['', 'A short excerpt.']) {
    const a = file('Ann Able', `By Ann Able\n${story()}`), b = file('Ben Baker', text);
    const f = fixture({ demo: [a, b] }, [row(a, { pullQuote: quote }), row(b, { pullQuote: quote })]);
    try {
      const result = await scanSameOutletTwins(f.options);
      assert.equal(result.findings[0].overlap, null);
      assert.equal(result.findings[0].reason, 'printed-byline');
      assert.deepEqual(f.writes, ['demo/ben-baker.json']);
    } finally { f.cleanup(); }
  }
});

for (const inherited of [false, true]) {
  for (const scenario of ['different current names', 'same current name', 'same published names']) {
    test(`RULE21: current file credits govern ${scenario}, inherited=${inherited}`, async () => {
      const a = file('Ann Able'), b = file('Ben Baker');
      // Keep the old filename and URL when a naming job updates the credit in place.
      if (scenario === 'same current name') b.data.criticName = 'Ann Able';
      const rows = [row(a, { criticName: 'Unknown' }), row(b, {
        criticName: scenario === 'same published names' ? 'Unknown' : 'Ben Baker',
        ...(inherited ? { inheritedFromShowId: 'earlier' } : {}),
      })];
      const f = fixture(inherited ? { demo: [a], earlier: [b] } : { demo: [a, b] }, rows);
      try {
        const result = await scanSameOutletTwins(f.options);
        assert.equal(result.written, 0);
        assert.deepEqual(f.writes, []);
        if (scenario === 'same current name') {
          assert.deepEqual(result.findings, []);
          assert.deepEqual(f.alerts, []);
        } else {
          assert.equal(result.findings.length, 1);
          assert.equal(result.findings[0].copy, null);
          assert.deepEqual(result.findings[0].critics, ['Ann Able', 'Ben Baker']);
          assert.match(f.alerts[0].description, /Ann Able[\s\S]*Ben Baker/);
          assert.doesNotMatch(f.alerts[0].description, /Unknown/);
          if (inherited) assert.equal(result.findings[0].b, 'earlier/ben-baker.json');
        }
      } finally { f.cleanup(); }
    });
  }
}

test('RULE21: settlement uses the current name and falls back only for a placeholder file credit', async () => {
  for (const current of ['Ann Able', 'Staff', null]) {
    const a = file(current, `By Ann Able\n${story()}`), b = file('Ben Baker');
    const f = fixture({ demo: [a, b] }, [row(a, { criticName: current === 'Ann Able' ? 'Old Name' : 'Ann Able' }), row(b)]);
    try {
      const refreshedRows = rowsAsFiledNow([a, b], f.options.rows);
      assert.equal(refreshedRows[0].criticName, 'Ann Able');
      const result = await scanSameOutletTwins({ ...f.options, rows: refreshedRows });
      assert.equal(result.findings[0].reason, 'printed-byline');
      assert.deepEqual(result.findings[0].critics, ['Ann Able', 'Ben Baker']);
      assert.deepEqual(f.writes, ['demo/ben-baker.json']);
    } finally { f.cleanup(); }
  }
});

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
    assertWorkerAlert(f.alerts[0]);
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

const report = (sameOutletTwins, extra = {}) => ({
  sameOutletTwins, fullScan: true, dryRun: false, runId: '123', runAttempt: '1', ...extra,
});
const unresolved = {
  showId: 'demo', outletId: 'paper', a: 'demo/ann.json', b: 'demo/ben.json',
  critics: ['Ann Able', 'Ben Baker'], signal: 'text', copy: null, reason: 'no-byline-evidence',
};
const conditionKey = 'same-outlet-twins:demo/ann.json|demo/ben.json';
function routerFixture() {
  const alerts = [], resolved = [];
  return {
    alerts, resolved,
    options: {
      currentRunId: '123', currentRunAttempt: '1',
      routeAlert: async (alert) => { alerts.push(alert); return { dispatchOk: true }; },
      loadLedger: () => ({ conditions: {
        [conditionKey]: { status: 'open' },
        'another-check:demo': { status: 'open' },
        'same-outlet-twins:already-closed': { status: 'resolved' },
      } }),
      resolveCondition: (key) => { resolved.push(key); return true; },
    },
  };
}

test('RULE21: a complete current-run report resolves only twin alerts that went green', async () => {
  for (const findings of [[], [{ ...unresolved, copy: unresolved.b, keep: unresolved.a, reason: 'printed-byline' }]]) {
    const f = routerFixture();
    await routeSameOutletTwinReport({ ...f.options, report: report(findings) });
    assert.deepEqual(f.resolved, [conditionKey]);
    assert.deepEqual(f.alerts, []);
  }
});

test('RULE21: absent, stale, partial and dry-run reports cannot route or resolve', async () => {
  const never = () => { throw new Error('unexpected router side effect'); };
  const options = { currentRunId: '123', currentRunAttempt: '1', routeAlert: never, resolveCondition: never, loadLedger: never };
  for (const value of [null, {}, report([], { runId: 'old' }), report([], { runAttempt: '2' }),
    report([], { fullScan: false }), report([], { dryRun: true }), report(null)]) {
    await routeSameOutletTwinReport({ ...options, report: value });
  }
  await routeSameOutletTwinReport({ ...options, report: report([]), dryRun: true });
  await routeSameOutletTwinReport({ ...options, report: report([]), currentRunId: undefined });
});

test('RULE21: unresolved inherited pairs route once, remain open and retry failed delivery', async () => {
  const f = routerFixture();
  const findings = [unresolved, { ...unresolved, showId: 'later', a: unresolved.b, b: unresolved.a }];
  const options = { ...f.options, report: report(findings) };
  await assert.rejects(routeSameOutletTwinReport({ ...options, routeAlert: async () => ({ dispatchOk: false }) }), /alert.*failed/i);
  assert.deepEqual(f.resolved, []);
  await routeSameOutletTwinReport(options);
  assert.equal(f.alerts.length, 1);
  assert.equal(f.alerts[0].conditionKey, conditionKey);
  assertWorkerAlert(f.alerts[0]);
  assert.deepEqual(f.resolved, []);
});

test('RULE21: detector report reaches the credentialed post-rebuild caller even with no drops', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'twin-handoff-'));
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  try {
    const scripts = path.join(root, 'scripts'), dataDir = path.join(root, 'data');
    const showDir = path.join(dataDir, 'review-texts/demo');
    fs.mkdirSync(scripts); fs.mkdirSync(showDir, { recursive: true });
    fs.symlinkSync(path.join(repo, 'scripts/lib'), path.join(scripts, 'lib'));
    for (const script of ['detect-syndicated-duplicates.js', 'analyze-rebuild-drops.js']) {
      fs.copyFileSync(path.join(repo, 'scripts', script), path.join(scripts, script));
    }
    const files = [file('Ann Able', ''), file('Ben Baker', '')];
    for (const f of files) fs.writeFileSync(path.join(showDir, f.file), JSON.stringify({
      ...f.data, showId: 'demo', outletId: 'paper', url: null, pullQuote: quote,
      assignedScore: 70, llmScore: { score: 70 }, contentTier: 'excerpt',
    }));
    fs.writeFileSync(path.join(dataDir, 'shows.json'), JSON.stringify({ shows: [{
      id: 'demo', title: 'Demo', category: 'regional', openingDate: '2026-01-01',
    }] }));
    const rows = files.map((f) => row(f, { url: null, pullQuote: quote, assignedScore: 70 }));
    fs.writeFileSync(path.join(dataDir, 'reviews.json'), JSON.stringify({ reviews: rows }));
    const events = path.join(root, 'router-events.jsonl');
    const key = 'same-outlet-twins:demo/ann-able.json|demo/ben-baker.json';
    const preload = path.join(root, 'router-fixture.cjs');
    fs.writeFileSync(preload, `
      const fs = require('fs');
      require(${JSON.stringify(path.join(repo, 'scripts/lib/critic-registry-reads.js'))})._internal.setRaw({ critics: {} });
      require(${JSON.stringify(path.join(repo, 'scripts/lib/same-outlet-twin-scan.js'))}).readTwinPageAuthor = async () => null;
      const log = event => fs.appendFileSync(${JSON.stringify(events)}, JSON.stringify(event) + '\\n');
      const id = require.resolve(${JSON.stringify(path.join(repo, 'scripts/lib/owner-alert-router.js'))});
      require.cache[id] = { exports: {
        routeAlert: async alert => { log({ alert }); return { dispatchOk: true }; },
        loadLedger: () => ({ conditions: { [${JSON.stringify(key)}]: { status: 'open' } } }),
        resolveCondition: key => { log({ resolve: key }); return true; },
      } };
    `);
    const env = { ...process.env, BSC_DATA_ROOT: root, SHOWS_JSON_PATH: path.join(dataDir, 'shows.json'),
      GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' };
    const run = (name, args = []) => {
      const r = spawnSync(process.execPath, ['--require', preload, path.join(scripts, name), ...args], { env, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return r;
    };
    run('detect-syndicated-duplicates.js');
    assert.equal(fs.existsSync(events), false, 'the detector has no alert delivery side effects');
    const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, 'audit/syndicated-duplicates.json')));
    assert.equal(snapshot.sameOutletTwins.length, 1);
    assert.equal(snapshot.runId, '123');
    assert.equal(snapshot.runAttempt, '1');
    assert.equal(snapshot.fullScan, true);
    assert.equal(snapshot.dryRun, false);
    run('analyze-rebuild-drops.js', ['--dry-run']);
    assert.equal(fs.existsSync(events), false);
    assert.match(run('analyze-rebuild-drops.js').stdout, /No significant drops/);
    let logged = fs.readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(logged.length, 1);
    assert.equal(logged[0].alert.conditionKey, key);
    fs.writeFileSync(path.join(dataDir, 'reviews.json'), JSON.stringify({ reviews: rows.slice(0, 1) }));
    run('detect-syndicated-duplicates.js');
    run('analyze-rebuild-drops.js');
    logged = fs.readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(logged[1], { resolve: key });
    // The naming caller runs --show before the published list is rebuilt. Exercise
    // both that path and the full scan with the stale row still saying Unknown.
    for (const sameName of [false, true]) {
      const named = files.map((f) => ({ ...f, data: { ...f.data,
        showId: 'demo', outletId: 'paper', criticName: sameName ? 'Ann Able' : f.data.criticName,
        fullText: story(), assignedScore: 70, llmScore: { score: 70 }, contentTier: 'complete',
      } }));
      const staleRows = named.map((f, i) => row(f, { criticName: i === 0 ? 'Unknown' : 'Ben Baker', assignedScore: 70 }));
      fs.writeFileSync(path.join(dataDir, 'reviews.json'), JSON.stringify({ reviews: staleRows }));
      for (const args of [[], ['--show=demo']]) {
        for (const f of named) fs.writeFileSync(path.join(showDir, f.file), JSON.stringify(f.data));
        const result = run('detect-syndicated-duplicates.js', args);
        assert.match(result.stdout, new RegExp(`Same-outlet twins: ${sameName ? 0 : 1}; flagged: 0;`));
        for (const f of named) assert.notEqual(JSON.parse(fs.readFileSync(path.join(showDir, f.file))).wrongAttribution, true);
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});
