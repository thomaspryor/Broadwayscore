// BRO-10054: repeated failures of an unattended job start a repair. Replays the
// two real deploy outages of Dec 2026 and pins the workflow wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const W = require('./repeat-failure-watch.js');
const cli = require('../repeat-failure-watch.js');
const pick = require('./cloud-worker-pick.js');
const { explainUnsafeCheckCommand } = require('./check-paths.js');
const { coveredRowTitles, markTrackedReportOnly } = require('./digest-autofix.js');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const REAL = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/deploy-outages-2026-12.json'), 'utf8'));
const MIN = 60000;
const DEPLOY = 'vercel-deploy.yml';
const t = (s) => Date.parse(s);

/** Fake GitHub + Linear over real runs, as they stood at `now`. */
function world(rows, { workflow = DEPLOY, name = 'Deploy to Vercel', cards = [], deploy, compare, limitTo, store = (d) => d } = {}) {
  const calls = { github: 0, linear: 0, wakes: 0 };
  let seq = 100;
  const at = (now) => {
    const seen = rows.filter((r) => t(r[1]) <= now).slice(-100);
    const run = (r) => {
      const done = t(r[2]) <= now;
      return { id: r[0], name, path: `.github/workflows/${workflow}`, created_at: r[1], html_url: `https://x/${r[0]}`, status: done ? 'completed' : 'in_progress', conclusion: done ? r[3] : null };
    };
    const api = async (p) => {
      calls.github++;
      const jobs = /actions\/runs\/([\d.]+)\/jobs/.exec(p);
      if (jobs) {
        const r = rows.find((x) => String(x[0]) === jobs[1]);
        const c = t(r[2]) <= now ? r[4] : null;
        return { jobs: [{ name: 'should-deploy', conclusion: 'success' }, { name: 'deploy', conclusion: c, steps: [{ name: 'Build', conclusion: c }] }] };
      }
      if (p.includes('/compare/')) { if (!compare) throw new Error('compare down'); return compare; }
      const list = seen.map(run);
      if (p.includes('/actions/workflows/')) return { workflow_runs: list };
      const want = /status=(\w+)/.exec(p)[1];
      return { workflow_runs: p.includes('page=2') ? [] : list.filter((r) => r.conclusion === want) };
    };
    const linear = {
      // Like Linear: a card comes back only if a marker is in its stored text.
      listIssuesByProvenance: async ({ descriptionMarkers }) => { calls.linear++; return cards.filter((c) => descriptionMarkers.some((m) => c.description.includes(m))); },
      getTeam: async () => ({ states: { nodes: [{ id: 'cx', type: 'canceled' }] } }),
      createComment: async () => {},
      updateIssue: async (id, { stateId }) => { assert.equal(stateId, 'cx'); cards.find((c) => c.id === id).state = { type: 'canceled' }; },
    };
    const iso = new Date(now).toISOString();
    return {
      now, api, linear, dryRun: false, log: () => {},
      fetchDeploy: async () => { if (!deploy) throw new Error('vercel down'); return deploy; },
      create: async (o) => {
        assert.equal(o.dispatch, true);
        const c = { id: `id${++seq}`, identifier: `BRO-${seq}`, title: o.title, description: store(o.description), createdAt: iso, updatedAt: iso, state: { type: 'unstarted' } };
        cards.push(c);
        if (limitTo) limitTo(cards, c);
        return { issue: c };
      },
      settle: async () => {},
      wake: async () => { calls.wakes++; return { requested: true }; },
    };
  };
  return { at, cards, calls };
}

/** check-streak runs once per failed deploy, just after the job ends. */
async function replay(rows, opts) {
  const w = world(rows, opts);
  const fired = [];
  for (const r of rows.filter((x) => x[4] === 'failure').sort((a, b) => t(a[2]) - t(b[2]))) {
    const [res] = await cli.run([DEPLOY], w.at(t(r[2])));
    if (res.status === 'filed') fired.push(r[2]);
    assert.notEqual(res.status, 'error');
  }
  return { ...w, fired };
}

test('Dec 27: 49 failed deploys in a row file one card, inside the first hour', async () => {
  const { fired, cards, calls } = await replay(REAL.dec27);
  assert.equal(fired.length, 1);
  assert.ok(t(fired[0]) < t('2026-12-27T05:00:00Z'), `fired at ${fired[0]} (4:00 PM Sydney is 05:00 UTC)`);
  assert.equal(calls.wakes, 1);
  assert.match(cards[0].title, /^Website updates have not gone live since 2026-12-27 03:/);
});

test('Dec 19: 32 failed deploys in a row file one card', async () => {
  const { fired } = await replay(REAL.dec19);
  assert.equal(fired.length, 1);
});

test('an ordinary day files nothing, on the streak rule or the sweep', async () => {
  const { fired } = await replay(REAL.quiet);
  assert.deepEqual(fired, []);
  const last = REAL.quiet.at(-1);
  const now = t(last[2]) + MIN;
  const w = world(REAL.quiet, { deploy: { createdMs: now - 30 * MIN, sha: 'a' }, compare: { status: 'ahead', files: [{ filename: 'src/app/page.tsx' }] } });
  assert.deepEqual((await cli.sweep(w.at(now))).filter((r) => r.status !== 'ok'), []);
});

test('once a card is open, later failures cost one Linear read and no GitHub calls', async () => {
  const now = t(REAL.dec27.filter((r) => r[4] === 'failure')[20][2]);
  const w = world(REAL.dec27);
  await cli.run([DEPLOY], w.at(now));
  Object.assign(w.calls, { github: 0, linear: 0 });
  const [r] = await cli.run([DEPLOY], w.at(now + MIN));
  assert.equal(r.status, 'covered');
  assert.deepEqual([w.calls.github, w.calls.linear], [0, 1]);
});

test('gate-only green runs do not hide a streak, and do not end one', () => {
  const at = (i, outcome) => ({ id: i, at: i * MIN, outcome });
  assert.equal(W.jobOutcome([{ name: 'deploy', conclusion: 'skipped' }], 'deploy'), null);
  assert.equal(W.jobOutcome([{ name: 'should-deploy', conclusion: 'success' }], 'deploy'), null);
  assert.equal(W.currentStreak([at(1, 'success'), at(2, 'failure'), at(3, null), at(4, 'failure')]).count, 2);
});

test('a closed card: old failures never refile, four new ones do', async () => {
  const fails = REAL.dec27.filter((r) => r[4] === 'failure');
  const w = world(REAL.dec27);
  await cli.run([DEPLOY], w.at(t(fails[10][2])));
  const [card] = w.cards;
  card.state = { type: 'completed' };
  card.completedAt = card.updatedAt = fails[20][2];
  assert.equal((await cli.run([DEPLOY], w.at(t(fails[21][2]))))[0].status, 'ok');
  assert.equal((await cli.run([DEPLOY], w.at(t(fails[30][2]))))[0].status, 'filed');
});

test('an old quiet card from another outage does not cover this one; one from this outage does', () => {
  const token = W.buildCard({ kind: 'streak', workflow: DEPLOY, since: 0, count: 4, url: 'u' }).description;
  const card = (createdAt, updatedAt) => [{ identifier: 'BRO-1', description: token, createdAt, updatedAt, state: { type: 'started' } }];
  const now = t('2026-12-27T05:00:00Z');
  const finding = { since: t('2026-12-25T00:00:00Z') };
  assert.equal(W.coveringCard(W.cardState(card('2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z'), DEPLOY), finding, now), null);
  assert.ok(W.coveringCard(W.cardState(card('2026-12-25T01:00:00Z', '2026-12-25T01:00:00Z'), DEPLOY), finding, now));
  assert.ok(W.coveringCard(W.cardState(card('2026-12-01T00:00:00Z', '2026-12-27T04:00:00Z'), DEPLOY), finding, now));
  assert.equal(W.cardState(card('2026-12-25T01:00:00Z', '2026-12-25T01:00:00Z'), 'other.yml').open.length, 0);
});

test('two runs filing at once leave one card and one worker', async () => {
  const now = t(REAL.dec27.filter((r) => r[4] === 'failure')[10][2]);
  const w = world(REAL.dec27, { limitTo: (cards, c) => {
    if (cards.length === 1) cards.unshift({ ...c, id: 'other', identifier: 'BRO-50', state: { type: 'unstarted' } });
  } });
  const [r] = await cli.run([DEPLOY], w.at(now));
  assert.deepEqual([r.status, r.identifier, w.calls.wakes], ['twin', 'BRO-50', 0]);
  assert.equal(w.cards.filter((c) => c.state.type === 'unstarted').length, 1);
  const copy = w.cards.find((c) => c.state.type === 'canceled');
  copy.canceledAt = new Date(now + 5000).toISOString();
  assert.equal(W.cardState(w.cards, DEPLOY).lastClosed, 0, 'closing the copy does not restart the count');
});

test('a card is still found when Linear stores its key line escaped', async () => {
  const fails = REAL.dec27.filter((r) => r[4] === 'failure');
  const { fired } = await replay(REAL.dec27, { store: (d) => d.replaceAll('ALERT-KEY', 'ALERT\\-KEY') });
  assert.equal(fired.length, 1, `${fails.length} failures`);
});

test('if the second-copy check breaks after filing, the worker is still woken', async () => {
  const w = world(REAL.dec27);
  const deps = w.at(t(REAL.dec27.filter((r) => r[4] === 'failure')[10][2]));
  deps.settle = async () => { throw new Error('linear down'); };
  assert.equal((await cli.run([DEPLOY], deps))[0].status, 'filed');
  assert.equal(w.calls.wakes, 1);
});

test('an outage longer than the history read is still the same outage', async () => {
  const rows = Array.from({ length: 45 }, (_, i) => {
    const at = new Date(t('2026-12-20T00:00:00Z') + i * 60 * MIN).toISOString();
    return [i + 1, at, at, 'failure', 'failure'];
  });
  const w = world(rows);
  await cli.run([DEPLOY], w.at(t(rows[5][2])));
  const [r] = await cli.run([DEPLOY], w.at(t(rows[44][2])));
  assert.deepEqual([r.status, w.cards.length], ['covered', 1], 'quiet for 39 h, 45 failures, one card');
  const late = world(rows);
  await cli.run([DEPLOY], late.at(t(rows[44][2])));
  assert.match(late.cards[0].title, /or earlier$/);
});

test('a job that fails on every one of 100 rapid runs is caught despite the short span', () => {
  const rapid = Array.from({ length: 100 }, (_, i) => ({ id: i, at: i * 0.5 * MIN, outcome: 'failure' }));
  assert.equal(W.streakFinding('x.yml', rapid, { now: 50 * MIN }), null);
  assert.ok(W.streakFinding('x.yml', rapid, { now: 50 * MIN, full: true }));
});

// audit-provisional-venues.yml failed 8 daily runs in a row (158 h) unseen.
const daily = (n, conclusion = 'failure') => Array.from({ length: n }, (_, i) => {
  const at = new Date(t('2026-12-14T09:00:00Z') + i * 24 * 60 * MIN).toISOString();
  return [i + 1, at, at, conclusion, conclusion];
});
const live = (now) => ({ deploy: { createdMs: now - 30 * MIN, sha: 'a' }, compare: { status: 'identical', files: [] } });

test('a daily job is caught on its 6th failed day, though only one failure is recent', async () => {
  for (const [days, want] of [[5, 'ok'], [6, 'filed']]) {
    const rows = daily(days);
    const now = t(rows.at(-1)[2]) + MIN;
    const [r] = await cli.sweep(world(rows, { workflow: 'audit-provisional-venues.yml', name: 'Audit', ...live(now) }).at(now));
    assert.equal(r.status, want, `${days} days`);
  }
});

test('a burst that is over within the hour is left alone; a stopped job is too', () => {
  const burst = Array.from({ length: 8 }, (_, i) => ({ id: i, at: i * 7 * MIN, outcome: 'failure' }));
  assert.equal(W.streakFinding('publish-show-refresh.yml', burst, { now: 60 * MIN }), null);
  const slow = burst.map((a) => ({ ...a, at: a.at * 3 }));
  assert.ok(W.streakFinding('publish-show-refresh.yml', slow, { now: 180 * MIN }));
  assert.equal(W.streakFinding('publish-show-refresh.yml', slow, { now: 180 * MIN + 25 * 60 * MIN }), null);
});

test('candidates skip workflows another route owns, and every exclusion names a real workflow and a reason', () => {
  const run = (f) => ({ path: `.github/workflows/${f}@refs/heads/main`, created_at: '2026-12-27T00:00:00Z' });
  assert.deepEqual(W.candidates([run('test.yml'), run('gitleaks.yml'), run('gitleaks.yml')], t('2026-12-27T01:00:00Z')), ['gitleaks.yml']);
  for (const [f, why] of Object.entries(W.EXCLUDED)) {
    assert.ok(fs.existsSync(path.join(ROOT, '.github/workflows', f)), f);
    assert.ok(why.length > 15, f);
  }
});

test('live site age: files on proof only', () => {
  const now = 1e12;
  const d = (min) => ({ createdMs: now - min * MIN, sha: 'a' });
  const site = ['src/app/page.tsx'];
  assert.equal(W.staleFinding(null, site, { now }), null);
  assert.equal(W.staleFinding(d(89), site, { now }), null);
  assert.equal(W.staleFinding(d(91), site, { now }).kind, 'stale');
  assert.equal(W.staleFinding(d(200), ['docs/x.md'], { now }), null);
  assert.equal(W.staleFinding(d(200), null, { now }), null, 'an unknown diff is not evidence');
  assert.ok(W.staleFinding(d(241), null, { now }));
  assert.equal(W.staleFinding(d(300), site, { now, after: now - 60 * MIN }), null, 'a card closed an hour ago gets time to ship');
});

test('a sweep with hung deploys (no failures at all) still files one card', async () => {
  const now = t('2026-12-27T12:00:00Z');
  const w = world([], { deploy: { createdMs: now - 120 * MIN, sha: 'a' }, compare: { status: 'ahead', files: [{ filename: 'src/app/page.tsx' }] } });
  assert.deepEqual((await cli.sweep(w.at(now))).map((r) => r.status), ['filed']);
  assert.deepEqual((await cli.sweep(w.at(now + MIN))).map((r) => r.status), ['covered']);
});

test('lookups that fail file nothing', async () => {
  const now = t('2026-12-27T12:00:00Z');
  assert.deepEqual(await cli.sweep(world([]).at(now)), [], 'Vercel unknown');
  const noCompare = world([], { deploy: { createdMs: now - 120 * MIN, sha: 'a' } });
  assert.deepEqual(await cli.sweep(noCompare.at(now)), [], 'compare unknown');
  const w = world(REAL.dec27);
  const deps = w.at(t(REAL.dec27.at(-1)[2]));
  deps.api = async () => { throw new Error('rate limited'); };
  assert.equal((await cli.run([DEPLOY], deps))[0].status, 'error');
  assert.equal(w.cards.length, 0);
});

const CASES = [
  W.buildCard({ kind: 'streak', workflow: DEPLOY, since: 0, count: 4, url: 'https://x/1' }, { name: 'Deploy to Vercel', failedSteps: [{ job: 'deploy', step: "Guard — PACKAGED function size under Vercel's 250 MB limit" }] }),
  W.buildCard({ kind: 'stale', workflow: DEPLOY, since: 0, seenAt: 1e12, ageMin: 120, pending: 'src/app/page.tsx' }),
  W.buildCard({ kind: 'streak', workflow: 'gitleaks.yml', since: 0, count: 6, url: 'https://x/2' }, { name: 'Secret Scan (gitleaks)', failedSteps: [{ job: 'scan', step: 'Scan working tree (code paths)' }] }),
];

test('a worker takes the card at once, also after Linear escapes it', () => {
  for (const card of CASES) {
    assert.equal(pick.startNowUnpickableReason({ ...card, priority: 1, mode: 'dispatch' }), null);
    const now = t('2026-12-27T05:00:00Z');
    const issue = (description) => ({ identifier: 'BRO-1', title: card.title, description, priority: 1, createdAt: new Date(now - 1000).toISOString(), state: { type: 'unstarted' } });
    assert.equal(pick.isStartNow(issue(card.description), now), true);
    const escaped = card.description.split('\n').map((l) => (l.includes('`') ? l : l.replace(/([-._[\]()])/g, '\\$1'))).join('\n');
    assert.equal(W.cardState([{ ...issue(escaped), updatedAt: issue('').createdAt }], card.description.includes('gitleaks') ? 'gitleaks.yml' : DEPLOY).open.length, 1);
    assert.equal(pick.isStartNow(issue(escaped.replaceAll('\\-NOW', '-NOW').replaceAll('\\-READY', '-READY').replaceAll('START\\-', 'START-')), now), true);
  }
});

test('the card carries a check the board accepts, judged on the deploy job for deploys', () => {
  for (const card of CASES) {
    const cmd = /^VERIFY: (.+)$/m.exec(card.description)[1];
    assert.equal(explainUnsafeCheckCommand(cmd).ok, true, cmd);
    assert.equal(cmd.includes('--job=deploy'), !card.description.includes('gitleaks'));
    assert.equal(cmd.includes('--since='), card.description.includes('minutes old'), 'a stale site needs a deploy after filing');
  }
});

test('the morning digest sees its rows for this job as tracked, not as new work', () => {
  const covered = coveredRowTitles([{ identifier: 'BRO-1', description: CASES[0].description }]);
  for (const row of ['Deploy to Vercel', "Workflow repeat-failure: Deploy to Vercel / deploy / Guard — PACKAGED function size under Vercel's 250 MB limit"]) {
    assert.equal(markTrackedReportOnly([{ title: `BSC Daily: ${row}`, state: 'needs-card' }], null, covered)[0].state, 'tracked', row);
  }
});

// ── Wiring ──────────────────────────────────────────────────────────────────
const load = (f) => yaml.load(fs.readFileSync(path.join(ROOT, '.github/workflows', f), 'utf8'));

test('deploys and landings both run the watcher with what it needs', () => {
  const streak = load(DEPLOY).jobs['check-streak'];
  assert.match(streak.if, /failure\(\)/);
  const step = streak.steps.find((s) => /repeat-failure-watch\.js --only=vercel-deploy\.yml/.test(s.run || ''));
  const land = load('land.yml').jobs.land.steps.find((s) => /node scripts\/repeat-failure-watch\.js/.test(s.run || ''));
  assert.match(land.if, /!cancelled\(\)/);
  assert.equal(land['continue-on-error'], true);
  for (const s of [step, land]) {
    for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'LINEAR_API_KEY']) assert.ok(s.env[k], k);
    assert.equal(s.env.BOARD_WORKER_WAKE_ENABLED, 'true');
  }
  assert.ok(land.env.VERCEL_TOKEN);
});

/** Steps that, after a failure, look at other runs to decide whether to speak, and the notices that obey them. */
function mutedNotices(wf) {
  const out = [];
  for (const [id, job] of Object.entries(wf.jobs || {})) {
    const looks = new Set((job.steps || []).filter((s) => s.id && /failure\(\)/.test(s.if || '') && /listWorkflowRuns|actions\/workflows\/[^\s"']+\/runs|gh run list/.test(`${s.run || ''}${(s.with && s.with.script) || ''}`)).map((s) => s.id));
    for (const s of job.steps || []) {
      if (!String(s.uses || '').endsWith('/notify-failure')) continue;
      const by = [...String(s.if || '').matchAll(/steps\.([\w-]+)\./g)].map((m) => m[1]).filter((x) => looks.has(x));
      if (by.length) out.push(`${id} / ${s.name} (muted by ${by.join(', ')})`);
    }
  }
  return out;
}

test('no workflow silences its failure notice because another run is queued', () => {
  const bad = { jobs: { d: { steps: [{ id: 'check-newer', if: 'failure()', with: { script: 'github.rest.actions.listWorkflowRuns({})' } }, { name: 'N', if: "failure() && steps.check-newer.outputs.skip_alert != 'true'", uses: './.github/actions/notify-failure' }] } } };
  assert.equal(mutedNotices(bad).length, 1, 'the check sees the shape that hid the Dec 27 outage');
  const dir = path.join(ROOT, '.github/workflows');
  const files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(files.length > 100);
  assert.deepEqual(files.flatMap((f) => mutedNotices(load(f)).map((m) => `${f}: ${m}`)), [],
    'during an outage a newer run is always queued, so this mutes every notice (BRO-10054)');
});
