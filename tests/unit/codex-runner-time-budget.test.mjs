// BRO-10428: tickets went idle because Codex runs ended before their own checks did (142 of 318 cloud tries, Dec 21 to 31
// 2026), and a card handed back that way could go round for ever. These tests hold the runner's real start flags and
// gates to the measured times, and the hand-back count to a cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const R = require('../../scripts/lib/codex-runner.js');
const min = 60_000;
const read = (f) => readFileSync(join(ROOT, f), 'utf8');
const flags = (cmd) => ({ slots: Number((cmd.match(/--slots (\d+)/) || [])[1]), hardStopMinutes: Number((cmd.match(/--hard-stop-minutes (\d+)/) || [])[1]) });

test('both lanes start with a hard stop that leaves every slot room for its own checks', () => {
  const cloud = flags((read('docs/cloud-routines/board-workers.md').match(/node scripts\/codex\/daily-runner\.js --slots[^`]+/) || [''])[0]);
  const gha = flags((read('.github/workflows/codex-runner.yml').match(/args=\(--lane gha --slots[^)]+\)/) || [''])[0]);
  for (const [lane, f] of Object.entries({ cloud, gha })) {
    assert.ok(f.slots > 0 && f.hardStopMinutes > 0, `${lane}: flags read from the real start command`);
    assert.equal(R.launchFits(f), true, `${lane}: ${f.slots} slots do not fit ${f.hardStopMinutes} min`);
  }
  // What ran until Dec 31 2026, and the tempting half-fix.
  assert.equal(R.launchFits({ slots: 3, hardStopMinutes: 112 }), false);
  assert.equal(R.launchFits({ slots: 2, hardStopMinutes: 112 }), false);
  // A flagless run gets the same clock as the documented one.
  assert.equal(R.runnerTimeLimits().hardStopMinutes, cloud.hardStopMinutes);
});

test('the check estimate starts at what a round really takes, and only a round that ran changes it', () => {
  assert.ok(R.LAND_CHECKS_MS >= 39 * min, 'rounds held the slot 39 to 46 min');
  assert.equal(R.landEstimateMs(0), R.LAND_CHECKS_MS);
  assert.equal(R.landEstimateMs(50 * min), 50 * min);
  assert.equal(R.landEstimateMs(85 * min), R.LAND_CHECKS_MAX_MS, 'a long queue is clamped');
  const src = read('scripts/codex/daily-runner.js');
  const mutex = src.slice(src.indexOf('const withLandMutex ='), src.indexOf('const withLandMutex =') + 1200);
  assert.match(mutex, /fitsBeforeHardStop\(landChecksMs \+ R\.REVIEW_RESERVE_MS\)/, 'the wait leaves the review its time');
  assert.ok(mutex.indexOf('if (!fits()) throw') < mutex.indexOf('LAUNCH.withMutex'), 'asked before the slot is taken: a free slot never calls onWait');
  assert.match(src, /if \(started\) \{\s+landChecksMs = R\.landEstimateMs\(/, 'a refused round took no time and must not lower the estimate');
});

test('a finished, green change is not thrown back while its one-minute review still fits', () => {
  // The review ran 132 s at its longest in 41 calls.
  assert.ok(R.REVIEW_RESERVE_MS >= 3 * 132_000 && R.REVIEW_RESERVE_MS <= 15 * min, 'room to spare, no longer 30 minutes');
  const end = { hardEndMs: 232 * min, wrapUpMs: 8 * min };
  assert.deepEqual(R.reviewTimeout({ nowMs: 100 * min, ...end }), { ms: 30 * min, cut: false });
  assert.deepEqual(R.reviewTimeout({ nowMs: 212 * min, ...end }), { ms: 12 * min, cut: true });
  assert.deepEqual(R.reviewTimeout({ nowMs: 0, hardEndMs: Infinity, wrapUpMs: 8 * min }), { ms: 30 * min, cut: false }, 'no hard stop, no cut');
  const src = read('scripts/codex/daily-runner.js');
  const cutAt = src.indexOf("if (check.cutShort) { outOfTime = 'the review'; break; }");
  assert.ok(cutAt > 0 && cutAt < src.indexOf('the Claude check gave no verdict'), 'a review the clock cut is unjudged work, never a broken reviewer that stops the run');
});

test('the sandbox says when it timed a command out (the reviewer runs there on GitHub)', () => {
  assert.match(read('scripts/lib/codex-sandbox.js'), /timedOut: !!r\.error && r\.error\.code === 'ETIMEDOUT'/);
});

const PATCH = 'diff --git a/x.txt b/x.txt\nnew file mode 100644\nindex 0000000..7898192\n--- /dev/null\n+++ b/x.txt\n@@ -0,0 +1 @@\n+a\n';
const at = (h, body) => ({ createdAt: new Date(Date.parse('2026-12-29T00:00:00Z') + h * 3600_000).toISOString(), body });
const ms = (c) => Date.parse(c.createdAt);
const timedOut = (comments, h, extra = {}) => at(h, R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the review', hardStopMinutes: 112, report: 'did it', comments, nowMs: ms(at(h, '')), ...extra }));
const fixRound = (comments, h) => at(h, R.swfHandBackBody({ attempt: 1, patch: PATCH, summary: '1. fix the null case', comments, nowMs: ms(at(h, '')) }));

test('a card that alternates "out of time" and "fix round carried" goes to the Claude lane at the third hand-back', () => {
  // The order on BRO-10169, which went round seven times in two days: each kind reset the other's count.
  const cs = [];
  const play = [timedOut, fixRound, timedOut];
  play.forEach((write, k) => {
    assert.equal(R.codexBounceCapped(cs, ms(at(k * 4, ''))), false, `before hand-back ${k + 1}`);
    cs.push(write(cs, k * 4));
  });
  const last = cs[2].body;
  assert.equal(R.codexBounceCapped(cs, ms(at(9, ''))), true);
  assert.equal(R.codexBouncedRecently(cs, ms(at(9, ''))), true, 'the runner and both pickers read this');
  assert.ok(last.startsWith(R.BOUNCED_MARKER));
  assert.match(last, /stays with the Claude lane until a person comments or a CODEX-OK line/);
  assert.equal(R.decodeCarriedPatch(last), PATCH, "Codex's work is still on the card");
  assert.equal(R.parseSwfCarry(cs, ms(at(9, ''))), null, 'no Codex run resumes it');
  // The Claude lane takes it at once, not after the six-hour idle wait.
  assert.equal(R.handOverIsNewest(cs, ms(at(9, ''))), true);
  assert.equal(R.handOverIsNewest([...cs, at(10, 'Claimed by https://claude.ai/code/session_01ABC')], ms(at(11, ''))), false);
  // The same with a fix round as the third one.
  const swfLast = [timedOut([], 0), timedOut([timedOut([], 0)], 4, { priorUnjudged: 1 })];
  assert.match(fixRound(swfLast, 8).body, /handed over to the Claude lane[\s\S]*fix the null case/);
});

test('three time-outs in a row keep the change too (the runner passes how many runs went unjudged)', () => {
  const cs = [timedOut([], 0)];
  cs.push(timedOut(cs, 4, { priorUnjudged: 1 }));
  cs.push(timedOut(cs, 8, { priorUnjudged: 2 }));
  assert.match(cs[2].body, /handed over to the Claude lane/);
  assert.equal(R.decodeCarriedPatch(cs[2].body), PATCH);
  assert.equal(R.handOverIsNewest(cs, ms(at(9, ''))), true);
});

test('an ordinary REJECT that keeps the card from Codex does not make the Claude lane wait either', () => {
  const reject = (h) => at(h, `${R.BOUNCED_MARKER}\n## Codex runner: not landed, left for the Claude worker\n${R.bounceClassLine('genuine-failure')}\n\nno`);
  assert.equal(R.handOverIsNewest([reject(1)], ms(at(2, ''))), true);
  assert.equal(R.handOverIsNewest([timedOut([], 0)], ms(at(1, ''))), false, 'a carry is still Codex\'s');
});

test('the cap lifts for a person or a CODEX-OK, with a fresh count, and never counts the runner\'s own trouble', () => {
  const two = [timedOut([], 0)];
  two.push(fixRound(two, 4));
  const three = [...two, timedOut(two, 8)];
  const ok = at(9, 'CODEX-OK: try again');
  assert.equal(R.codexBounceCapped([...three, ok], ms(at(10, ''))), false);
  assert.equal(R.codexBounceCapped([...three, ok, timedOut([...three, ok], 12)], ms(at(13, ''))), false, 'one more hand-back after the lift is one, not four');
  // A lift between old hand-backs does not cover later ones.
  const later = [ok, timedOut([], 12), fixRound([], 14), timedOut([], 16)];
  assert.equal(R.codexBounceCapped(later, ms(at(17, ''))), true);
  // Fresh main gave nothing to compare with: the runner's trouble, so it is carried and not counted.
  const nc = (cs, h) => timedOut(cs, h, { notCompared: 'no base result' });
  const third = nc(two, 8);
  assert.equal(R.isCountedCarry(third.body), false);
  assert.ok(third.body.startsWith(R.SWF_CARRY_MARKER), 'still a carry');
  assert.equal(R.codexBounceCapped([...two, third], ms(at(9, ''))), false);
  assert.equal(R.codexBounceCapped([...two, third, timedOut([], 12)], ms(at(13, ''))), true, 'it is skipped, never a lift: the two before it still count');
});

test('the picker lets the Claude lane take a handed-over card at once', () => {
  const { skipReason } = require('../../scripts/lib/cloud-worker-pick.js');
  const cs = [timedOut([], 0)]; cs.push(fixRound(cs, 4)); cs.push(timedOut(cs, 8));
  const now = ms(at(8.5, ''));
  const card = (nodes) => ({ identifier: 'BRO-1', title: 'Fix the thing', description: 'VERIFY: node --test tests/unit/x.test.mjs', priority: 2, state: { type: 'unstarted' }, createdAt: at(-90, '').createdAt, updatedAt: nodes[nodes.length - 1].createdAt, comments: { nodes } });
  assert.equal(skipReason(card(cs), now), null);
  assert.equal(skipReason(card(cs.slice(0, 2)), ms(at(4.5, ''))), 'recent-activity', 'a carry still waits for Codex');
});

test('carried-patch.js writes the newest carried change out, and refuses automation files', async () => {
  const { main } = require('../../scripts/codex/carried-patch.js');
  const dir = mkdtempSync(join(tmpdir(), 'carried-patch-'));
  try {
    const out = join(dir, 'a.patch');
    const cs = [timedOut([], 0)]; cs.push(fixRound(cs, 4)); cs.push(timedOut(cs, 8));
    assert.equal(await main(['BRO-1', '--out', out], { comments: cs }), 0);
    assert.equal(readFileSync(out, 'utf8'), PATCH);
    assert.equal(await main(['BRO-1', '--out', join(dir, 'b.patch')], { comments: [at(1, 'nothing here')] }), 1);
    const wf = PATCH.replaceAll('x.txt', '.github/workflows/a.yml');
    const wfNote = at(2, R.swfCarryBody({ attempt: 1, patch: wf, summary: 's' }));
    assert.equal(await main(['BRO-1', '--out', join(dir, 'c.patch')], { comments: [wfNote] }), 1);
    assert.equal(existsSync(join(dir, 'c.patch')), false);
    // A rename OUT of .github: git's own list names only the new path.
    const mv = 'diff --git a/.github/workflows/a.yml b/a.yml\nsimilarity index 100%\nrename from .github/workflows/a.yml\nrename to a.yml\n';
    assert.equal(await main(['BRO-1', '--out', join(dir, 'c.patch')], { comments: [at(2, R.swfCarryBody({ attempt: 1, patch: mv, summary: 's' }))] }), 1);
    // A later hand-back without a change means the older one was rejected or redone.
    const rejected = at(9, `${R.BOUNCED_MARKER}\n## Codex runner: not landed, left for the Claude worker\n${R.bounceClassLine('genuine-failure')}\n\nno`);
    assert.equal(await main(['BRO-1', '--out', join(dir, 'c.patch')], { comments: [...cs, rejected] }), 1);
    assert.equal(existsSync(join(dir, 'c.patch')), false);
    // Only the runner's own notes count: a comment that merely contains such a block is not one.
    assert.equal(await main(['BRO-1', '--out', join(dir, 'd.patch')], { comments: [at(3, `look:\n${cs[2].body}`)] }), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the Codex cross-check runs beside a live runner only while the login outlives it', () => {
  const { besideRunnerSkipReason } = require('../../scripts/codex/check-claude.js');
  const now = Date.parse('2026-12-31T12:00:00Z');
  const auth = (exp) => JSON.stringify({ tokens: { access_token: `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString('base64url')}.sig` } });
  assert.equal(besideRunnerSkipReason(auth(now + 24 * 3600_000), now), null);
  assert.match(besideRunnerSkipReason(auth(now + 20 * min), now), /expires/);
  assert.match(besideRunnerSkipReason('', now), /unreadable/);
});
