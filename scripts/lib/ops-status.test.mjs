// BRO-8693: owner status snapshot builders. Unknown must never read as fine,
// a failed section keeps its last good data, and the CLI never logs card titles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ops = require('./ops-status.js');
const { CODE_PATHS } = require('./should-deploy-gate.js');
const cli = require('../ops-status-snapshot.js');

const NOW = new Date('2026-12-02T12:00:00Z');
const BACKSTOP = 3 * 3600;

test('site: up to date only when code AND data are known clean', () => {
  const dep = { sha: 'abc', ageSec: 600 };
  assert.equal(ops.buildSite({ deploy: dep, codeState: 'clean', dataState: 'clean', backstopSec: BACKSTOP }).state, 'current');
  for (const [codeState, dataState] of [['error', 'clean'], ['clean', 'error'], ['clean', null], [null, 'clean']]) {
    assert.equal(ops.buildSite({ deploy: dep, codeState, dataState, backstopSec: BACKSTOP }).state, 'unknown', `${codeState}/${dataState}`);
  }
});

test('site: missing deploy info is unknown, never current', () => {
  assert.equal(ops.buildSite({ deploy: null, codeState: 'clean', dataState: 'clean', backstopSec: BACKSTOP }).state, 'unknown');
  assert.equal(ops.buildSite({ deploy: { sha: null, ageSec: 5 }, codeState: 'clean', dataState: 'clean', backstopSec: BACKSTOP }).state, 'unknown');
});

test('site: waiting vs stuck uses the deploy backstop plus an hour', () => {
  assert.equal(ops.buildSite({ deploy: { sha: 'a', ageSec: 3600 }, codeState: 'clean', dataState: 'dirty', backstopSec: BACKSTOP }).state, 'waiting');
  assert.equal(ops.buildSite({ deploy: { sha: 'a', ageSec: BACKSTOP + 3601 }, codeState: 'dirty', codeFilesWaiting: 2, dataState: 'clean', backstopSec: BACKSTOP }).state, 'stuck');
});

test('code state from compare: only website code paths count', () => {
  assert.deepEqual(ops.codeStateFromCompare({ status: 'identical', files: [] }, CODE_PATHS), { state: 'clean', files: 0 });
  assert.deepEqual(ops.codeStateFromCompare({ status: 'ahead', files: [{ filename: 'scripts/x.js' }, { filename: '.github/workflows/a.yml' }] }, CODE_PATHS), { state: 'clean', files: 0 });
  assert.deepEqual(ops.codeStateFromCompare({ status: 'ahead', files: [{ filename: 'src/app/page.tsx' }, { filename: 'package.json' }, { filename: 'scripts/x.js' }] }, CODE_PATHS), { state: 'dirty', files: 2 });
  assert.equal(ops.codeStateFromCompare(null, CODE_PATHS).state, 'error');
  // 300 listed files with no site code may be a truncated list: can't tell.
  const many = Array.from({ length: 300 }, (_, i) => ({ filename: `scripts/f${i}.js` }));
  assert.equal(ops.codeStateFromCompare({ status: 'ahead', files: many }, CODE_PATHS).state, 'error');
});

test('code state from the tree diff: clean/dirty pass through, anything else is unknown', () => {
  assert.deepEqual(ops.codeStateFromTreeDiff({ result: 'clean', files: [] }), { state: 'clean', files: 0 });
  assert.deepEqual(ops.codeStateFromTreeDiff({ result: 'dirty', files: ['src/a.tsx', 'package.json'] }), { state: 'dirty', files: 2 });
  assert.deepEqual(ops.codeStateFromTreeDiff({ result: 'dirty', files: [] }), { state: 'dirty', files: 1 });
  for (const d of [{ result: 'error', files: [] }, null, {}]) assert.equal(ops.codeStateFromTreeDiff(d).state, 'error');
});

test('reviews: last N days by publish date, grouped by show, bad dates skipped', () => {
  const reviews = [
    { showId: 's1', outlet: 'NYT', publishDate: '2026-12-01' },
    { showId: 's1', outlet: 'Vulture', publishDate: '2026-11-29' },
    { showId: 's2', outlet: 'Variety', publishDate: '2026-11-20' },
    { showId: 's2', outlet: 'Post', publishDate: '2026-10' },
    { showId: 's3', outlet: 'Future', publishDate: '2026-12-09' },
    { showId: 's4', outlet: 'Blog' },
    { showId: 's1', outlet: 'Roundup', publishDate: '2026-12-01', isRoundupArticle: true },
    { showId: 's1', outlet: 'Wrong', publishDate: '2026-12-01', wrongProduction: true },
  ];
  const r = ops.buildReviews(reviews, [{ id: 's1', title: 'Show One' }, { id: 's2', title: 'Show Two' }], NOW);
  assert.equal(r.total, 2);
  assert.deepEqual(r.shows.map((s) => [s.show, s.count]), [['Show One', 2]]);
});

const BOARD = {
  open: 3,
  answeredCheck: 'full',
  categories: [
    { key: 'waiting-owner', label: 'Waiting on your answer', exclusive: 2, byPriority: { urgent: 0, high: 1 } },
    { key: 'being-worked', label: 'Being worked on now', exclusive: 1, byPriority: { urgent: 0, high: 0 } },
    { key: 'paused', label: 'Paused', exclusive: 0, byPriority: { urgent: 0, high: 0 } },
  ],
  cards: [
    { identifier: 'BRO-1', title: 'SECRET-TITLE-ONE', url: 'https://linear.app/x/1', priority: 3, category: 'waiting-owner' },
    { identifier: 'BRO-2', title: 'SECRET-TITLE-TWO', url: 'https://linear.app/x/2', priority: 2, category: 'waiting-owner' },
    { identifier: 'BRO-3', title: 'SECRET-TITLE-THREE', url: 'https://linear.app/x/3', priority: 3, category: 'being-worked' },
  ],
  flow: { created: 4, done: 5 },
};

test('board: counts, urgent-first lists, empty categories dropped, no card ids carried', () => {
  const b = ops.buildBoard(BOARD);
  assert.equal(b.waitingOnYou, 2);
  assert.deepEqual(b.waitingOnYouCards.map((c) => c.title), ['SECRET-TITLE-TWO', 'SECRET-TITLE-ONE']);
  assert.equal(b.categories.length, 2);
  assert.ok(!JSON.stringify(b).includes('BRO-'), 'card identifiers are not shown to the owner');
  assert.throws(() => ops.buildBoard({}));
});

test('runs: unknown workflow lookups stay unknown, never "worked"', () => {
  const r = ops.buildRuns([{ path: '.github/workflows/land.yml', status: 'in_progress', run_started_at: '2026-12-02T11:00:00Z' }, { name: 'BRO-77 thing', path: '.github/workflows/zzz.yml', status: 'queued' }], {
    'vercel-deploy.yml': { status: 'completed', conclusion: 'success', updated_at: '2026-12-02T11:00:00Z' },
    'test.yml': null,
  });
  assert.equal(r.runningCount, 1);
  assert.equal(r.queuedCount, 1);
  assert.ok(!JSON.stringify(r.active).includes('BRO-77'));
  const by = Object.fromEntries(r.key.map((k) => [k.name, k.result]));
  assert.equal(by['Publishing the website'], 'worked');
  assert.equal(by['Automatic tests'], 'never ran');
  assert.equal(by['Landing finished work'], 'unknown');
});

test('merge: a failed section keeps the previous good data with its own time', () => {
  const prev = { sections: { board: { ok: true, observedAt: '2026-12-01T00:00:00Z', data: { waitingOnYou: 9 } } } };
  const fresh = { board: { ok: false, error: 'Linear down' }, site: ops.section({ state: 'current' }, NOW), runs: ops.section({}, NOW), reviews: ops.section({ total: 1, days: 4 }, NOW) };
  const s = ops.buildSnapshot(fresh, prev, NOW);
  assert.equal(s.sections.board.ok, false);
  assert.equal(s.sections.board.observedAt, '2026-12-01T00:00:00Z');
  assert.equal(s.sections.board.data.waitingOnYou, 9);
  assert.equal(s.sections.site.observedAt, NOW.toISOString());
  assert.equal(ops.shouldWrite({ board: { ok: false }, site: { ok: false }, runs: { ok: false }, reviews: { ok: false } }), false);
});

test('document: render and parse round-trip; junk parses to null', () => {
  const s = ops.buildSnapshot({ board: ops.section(ops.buildBoard(BOARD), NOW) }, null, NOW);
  assert.deepEqual(ops.parseDocument(ops.renderDocument(s)), s);
  assert.equal(ops.parseDocument('no json here'), null);
  assert.equal(ops.parseDocument('```json\n{bad\n```'), null);
  assert.equal(ops.parseDocument(null), null);
});

test('summary never says "up to date" when the site section failed', () => {
  const line = ops.summaryLine({ site: { ok: false, data: { state: 'current' } }, board: { ok: false }, reviews: { ok: false } });
  assert.match(line, /Can.t tell/);
});

test('plainError strips links and bearer tokens', () => {
  assert.equal(ops.plainError(new Error('fail at https://api.x.com/a?token=1 with Bearer abc123')), 'fail at [link] with Bearer [hidden]');
});

test('CLI: the log never contains a card title (public Actions logs)', async () => {
  const lines = [];
  const errs = [];
  const origErr = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  let written = null;
  const graphql = async (q, v) => {
    if (/issues\(/.test(q)) throw new Error('GraphQL: card "SECRET-TITLE-ONE" failed');
    if (/documents\(/.test(q)) return { documents: { nodes: [{ id: 'doc1', title: 'x', content: '' }] } };
    if (/documentUpdate/.test(q)) { written = v.input.content; return { documentUpdate: { success: true } }; }
    throw new Error('unexpected query');
  };
  // Board fails (unexpected Linear query), site fails (no Vercel token); jobs succeed
  // with a private-looking name that must reach the document but never the log.
  const gh = async () => ({ workflow_runs: [{ name: 'SECRET-TITLE-ONE', path: '.github/workflows/zzz.yml', status: 'in_progress' }] });
  const savedToken = process.env.VERCEL_TOKEN;
  delete process.env.VERCEL_TOKEN;
  try {
    // Reviews are injected so this test never reads the live core data files.
    const code = await cli.main([], { graphql, now: NOW, gh, log: (m) => lines.push(m), reviewsSource: () => ops.buildReviews([], [], NOW) });
    assert.equal(code, 0);
  } finally {
    console.error = origErr;
    if (savedToken !== undefined) process.env.VERCEL_TOKEN = savedToken;
  }
  const all = [...lines, ...errs].join('\n');
  assert.ok(written && written.includes('```json'), 'document was written');
  assert.ok(written.includes('SECRET-TITLE-ONE'), 'private text reaches the document');
  assert.ok(!all.includes('SECRET-TITLE-ONE'), 'private text never reaches the log');
  assert.ok(!/https?:\/\//.test(all), 'no links in the log');
  assert.ok(!all.includes('"sections"'), 'snapshot JSON is not logged');
});

test('runs: a run queued for hours is stuck, not waiting (GitHub ghost, BRO-8967)', () => {
  const now = Date.parse('2026-12-08T06:00:00Z');
  const r = ops.buildRuns([
    { path: '.github/workflows/vercel-deploy.yml', status: 'queued', created_at: '2026-12-07T19:16:01Z' },
    { path: '.github/workflows/zzz.yml', status: 'queued', created_at: '2026-12-08T05:55:00Z' },
    { path: '.github/workflows/land.yml', status: 'in_progress', created_at: '2026-12-08T05:50:00Z' },
  ], {}, now);
  assert.equal(r.runningCount, 1);
  assert.equal(r.queuedCount, 1);
  assert.equal(r.stuckCount, 1);
  assert.ok(r.active.some((a) => a.status.startsWith('stuck')));
});
