// BRO-7152: the opening-night live watch makes one pass per run; its repeat passes come from
// press-night-watchdog.yml, which records a pass line every 30 min on the routine-log ledger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pass = require('./lib/opening-night-watch-pass.js');
const ledger = require('./lib/routine-log-ledger.js');
const MIN = 60000;

test('the pass title is the routine-log title the scheduled task uses, so both land on one ledger entry', () => {
  assert.equal(pass.ledgerTitle('2026-12-10'), 'Opening-night watch 2026-12-10');
  assert.equal(ledger.isRoutineLogTitle(pass.ledgerTitle('2026-12-10')), true);
  assert.throws(() => pass.ledgerTitle('2026-12-1'));
  assert.throws(() => pass.ledgerTitle(undefined));
});

test('a pass is due on the first tick, then every 30 minutes, not every 10-minute tick', () => {
  const t0 = Date.parse('2026-12-11T03:00:00Z');
  assert.equal(pass.passDue(NaN, t0), true);
  assert.equal(pass.passDue(t0, t0 + 10 * MIN), false);
  assert.equal(pass.passDue(t0, t0 + 20 * MIN), false);
  assert.equal(pass.passDue(t0, t0 + 30 * MIN), true);
  // Over a 3h watch ticking every 10 min this gives at least three passes 30 min apart (card acceptance).
  let last = NaN; const posted = [];
  for (let m = -90; m <= 180; m += 10) { const now = t0 + m * MIN; if (pass.passDue(last, now)) { posted.push(m); last = now; } }
  assert.ok(posted.length >= 3, `passes at ${posted}`);
  for (let i = 1; i < posted.length; i++) assert.equal(posted[i] - posted[i - 1], 30);
});

// Drives the decision the watchdog loop runs (shouldPost + afterPost), tick by tick.
function simulate({ ticks, outcomeFor = () => 'ok', posting = true }) {
  let st = { lastPassMs: NaN, passN: 0 }; const posts = [];
  ticks.forEach((m, i) => {
    const last = i === ticks.length - 1; const now = m * MIN;
    if (!pass.shouldPost({ posting, lastPassMs: st.lastPassMs, nowMs: now, last })) return;
    const outcome = outcomeFor(m, st.passN + 1);
    posts.push({ m, n: st.passN + 1, outcome, last });
    st = pass.afterPost(st, outcome, now);
  });
  return posts;
}

test('real ticks drift past 10 min: passes stay 30-40 min apart and the last tick always posts a final pass', () => {
  const ticks = []; for (let m = -90; m <= 180; m += 10.7) ticks.push(m);
  const posts = simulate({ ticks });
  const ok = posts.filter((p) => !p.last);
  assert.ok(ok.length >= 3);
  for (let i = 1; i < ok.length; i++) { const gap = ok[i].m - ok[i - 1].m; assert.ok(gap >= 30 && gap < 41, `gap ${gap}`); }
  assert.equal(posts.at(-1).last, true, 'final pass posted');
  assert.deepEqual(posts.map((p) => p.n), posts.map((_, i) => i + 1), 'numbers have no gaps');
});

test('a failed post retries next tick under the same number; a timed-out one is not re-posted (it may have landed)', () => {
  const ticks = [0, 10, 20, 30, 40, 50, 60];
  const failed = simulate({ ticks, outcomeFor: (m) => (m === 0 ? 'failed' : 'ok') });
  assert.deepEqual(failed.map((p) => [p.m, p.n]), [[0, 1], [10, 1], [40, 2], [60, 3]]);
  const timedOut = simulate({ ticks, outcomeFor: (m) => (m === 0 ? 'timeout' : 'ok') });
  assert.deepEqual(timedOut.map((p) => [p.m, p.n]), [[0, 1], [30, 2], [60, 3]]);
  assert.deepEqual(simulate({ ticks, posting: false }), [], 'dry run, --once, --now or no key: nothing posts');
});

test('a pass line names the show, night, counts, waiting reviews and actions; the final one says it stopped', () => {
  const row = { at: '2026-12-11T03:40:00.000Z', sinceEmbargoMin: 40, found: 12, live: 10, pending: ['nytimes:score:15m', 'variety:deploy:5m'], pipelineActive: true };
  const text = pass.formatPass({ showId: 'some-show-2026', night: '2026-12-10', n: 2, row, actions: ['score: dispatched'], notes: ['lane: off'] });
  assert.match(text, /^WATCHDOG PASS 2: some-show-2026 2026-12-10/);
  assert.match(text, /\+40 min from the embargo/);
  assert.match(text, /found: 12\. Live on the site: 10\. Still waiting: nytimes:score:15m, variety:deploy:5m/);
  assert.match(text, /Pipeline running: yes\. Actions: score: dispatched/);
  assert.doesNotMatch(text, /DROPPED/);
  assert.match(pass.formatPass({ showId: 's', night: '2026-12-10', n: 3, row: { ...row, pending: [], dropped: ['nytimes'] } }), /Still waiting: none\.\nDROPPED after scoring.*: nytimes\./);
  const fin = pass.formatPass({ showId: 's', night: '2026-12-10', n: 7, row: { ...row, sinceEmbargoMin: -5, pending: [], pipelineActive: false }, final: true });
  assert.match(fin, /WATCHDOG PASS 7 \(final\)/);
  assert.match(fin, /-5 min from the embargo/);
  assert.match(fin, /Still waiting: none/);
  assert.match(fin, /has stopped/);
});

test('the watchdog records passes and only on live runs (structure: repeats live outside the cloud session)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'press-night-watchdog.js'), 'utf8');
  assert.match(src, /require\('\.\/lib\/opening-night-watch-pass'\)/);
  // The loop runs the decision the simulations above test, not its own copy.
  assert.match(src, /watchPass\.shouldPost\(\{ posting: passPosting/);
  assert.match(src, /pass = watchPass\.afterPost\(pass, outcome, nowMs\)/);
  assert.match(src, /recordRoutineLog\(/);
  assert.match(src, /const liveRun = !dryRun && !once && !arg\('now'\)/);
  const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'press-night-watchdog.yml'), 'utf8');
  assert.match(wf, /LINEAR_API_KEY: \$\{\{ secrets\.LINEAR_API_KEY \}\}/);
});

test('the watch record says one pass per run, with no in-session sleep loop', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'cloud-routines', 'opening-night-watch.md'), 'utf8');
  assert.match(doc, /One pass per run \(BRO-7152\)/);
  assert.doesNotMatch(doc, /repeats passes until 02:00/);
  assert.doesNotMatch(doc, /`sleep 1800`/);
});
