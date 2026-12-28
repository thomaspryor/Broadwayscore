// BRO-10027. On Dec 26 2026 the Codex runner landed 6 cards and gave up on 15; 12 of those 15
// were turned back by one of two land checks that had nothing to do with the card:
//   1. a unit test that failed only inside the runner's own worktree (.claude/worktrees/codex-runner),
//   2. the live-data marker rule, which the runner prompt never told Codex about.
// These tests pin both fixes and the alarm that now names a check turning back several cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const R = require('../../scripts/lib/codex-runner.js');
const H = require('../../scripts/lib/codex-lane-health.js');
const alarm = require('../../scripts/codex-lane-alarm.js');
const { MARKER } = require('../../scripts/lib/live-data-paths.js');

const HOUR = 3600_000;
const NOW = Date.parse('2026-12-30T12:00:00Z'); // after FLOORS.repeatRejectLiveFromMs
const PARITY = 'tests/unit/codex-parity.test.mjs::a Codex prompt does not go to the Claude owner-message spool or debug log';
const LANE = 'lint-workflows::live-data-lane';

/** Land's check report and the runner's REJECT on it, the way daily-runner.js builds them. */
function landReject(failures, gate = 'unit-tests-node') {
  const landFails = `${gate}: exit 1 on both — ${failures.length} new, 11 pre-existing, 0 fixed\n${failures.map(R.landFailureLine).join('\n')}`;
  return { verdict: 'REJECT', text: `The checks land runs (node unit batch, scripts/lib tests, lint-workflows audits) ${R.LAND_CHECKS_HEADING}:\n${landFails}`, landFailures: R.landFailureNamesIn(landFails) };
}
/** A hand-back note built by the runner's own writers. legacy: as notes were written before the names line existed. */
function note({ failures = [], report = 'Codex said it was done.', check = landReject(failures), bounceClass = 'out-of-time', legacy = false } = {}) {
  return R.bounceTodoNote({ bounceClass, why: 'Codex ran out of time.', summary: R.handBackFindings({ report, verdict: check.verdict, checkText: check.text, landFailures: legacy ? null : check.landFailures }) });
}

// ---------------------------------------------------------------- reading the notes back

test('the failures a hand-back note lists are read back by name, from the real writers', () => {
  const body = note({ failures: [
    { file: 'tests/unit/codex-parity.test.mjs', name: 'a Codex prompt does not go to the Claude owner-message spool or debug log [testCodeFailure]', payload: "+ actual - expected\n\n+ []\n- [\n-   'debug'\n- ]" },
    { file: 'lint-workflows', name: 'live-data-lane' },
    { file: 'scripts/lib/a.test.mjs', name: 'slow one [testTimeoutFailure]' },
  ] });
  assert.deepEqual(R.landFailureNames(body), [PARITY, LANE, 'scripts/lib/a.test.mjs::slow one']);
  assert.match(body, /^<!-- codex-land-failures: \[.*\] -->$/m);
});

test('a long failure list keeps every name, though the note shows only the tail of the check text', () => {
  const failures = Array.from({ length: 8 }, (_, i) => ({ file: `tests/unit/t${i}.test.mjs`, name: `case ${i} [testCodeFailure]`, payload: 'x'.repeat(600) }));
  const body = note({ failures });
  assert.ok(!body.includes('- tests/unit/t0.test.mjs::case 0'), 'the first failures are cut from the visible block');
  assert.deepEqual(R.landFailureNames(body), failures.map((f, i) => `tests/unit/t${i}.test.mjs::case ${i}`));
});

test('a name that could close the comment early, or holds odd characters, survives the round trip', () => {
  const names = ['tests/unit/a.test.mjs::renders a --> b', 'src/app/[slug]/page.test.tsx::it\'s "quoted" \\ and ]] -->'];
  const mark = R.landFailuresMark(names);
  assert.equal((mark.match(/-->/g) || []).length, 1, 'only the comment\'s own closing');
  assert.deepEqual(R.landFailureNames(`${R.BOUNCED_MARKER}\n${mark}`), names);
  assert.equal(R.landFailuresMark([]), '');
  assert.equal(R.landFailuresMark(null), '');
  assert.deepEqual(R.landFailureNames(`${R.BOUNCED_MARKER}\n<!-- codex-land-failures: [not json] -->`), []);
});

test('the runner hands the full failing-check list to the note, and only for a land-check rejection', () => {
  const src = readFileSync(join(ROOT, 'scripts/codex/daily-runner.js'), 'utf8');
  // The one place a land-check rejection is built carries the names, taken from the uncut report.
  const built = src.split('\n').filter((l) => /check = \{ verdict: 'REJECT'/.test(l) && l.includes('R.LAND_CHECKS_HEADING'));
  assert.equal(built.length, 1);
  assert.match(built[0], /landFailures: R\.landFailureNamesIn\(landFails\)/);
  // No other rejection (blocked, held, build failure, reviewer) sets them.
  const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.equal((code.match(/landFailures:/g) || []).length, 2, 'one where the rejection is built, one where the note is written');
  assert.match(src, /R\.handBackFindings\(\{ report, verdict: check\.verdict, checkText: check\.text, landFailures: check\.landFailures \}\)/);
});

test('a note written before the names line existed is still read from its check block', () => {
  const failures = [{ file: 'lint-workflows', name: 'live-data-lane' }, { file: 'tests/unit/t.test.mjs', name: 'x [testCodeFailure]' }];
  const body = note({ failures, legacy: true });
  assert.doesNotMatch(body, /codex-land-failures/);
  assert.deepEqual(R.landFailureNames(body, { legacy: true }), [LANE, 'tests/unit/t.test.mjs::x']);
  // The alarm never reads that way: an old note carries no names for it.
  assert.deepEqual(R.landFailureNames(body), []);
});

test('a failures line quoted inside Codex\'s report or the check text is never read as this card\'s', () => {
  const quoted = '<!-- codex-land-failures: ["tests/unit/other.test.mjs::from an earlier note"] -->';
  const reviewer = { verdict: 'REJECT', text: `Wrong fix.\n${quoted}` };
  // No land failure on this card: the quoted line must not invent one.
  assert.deepEqual(R.landFailureNames(note({ report: `Earlier note said:\n${quoted}`, check: reviewer })), []);
  // A real land failure on this card: its own line wins over the quoted one.
  const body = note({ report: `Earlier note said:\n${quoted}`, failures: [{ file: 'lint-workflows', name: 'live-data-lane' }] });
  assert.deepEqual(R.landFailureNames(body), [LANE]);
  assert.equal((body.match(/^<!-- codex-land-failures: /gm) || []).length, 1);
});

test('a card with hundreds of new failures keeps the first hundred names', () => {
  const failures = Array.from({ length: 150 }, (_, i) => ({ file: `tests/unit/t${i}.test.mjs`, name: 'x' }));
  const got = R.landFailureNames(note({ failures }));
  assert.equal(got.length, 100);
  assert.equal(got[99], 'tests/unit/t99.test.mjs::x');
});

test('a failure line quoted in Codex\'s own report, or in any other comment, is not counted', () => {
  assert.deepEqual(R.landFailureNames(note({ report: '- tests/unit/x.test.mjs::something I broke earlier', failures: [] })), []);
  // A reviewer's own REJECT that quotes a test by name is not land turning the card back.
  const reviewer = { verdict: 'REJECT', text: `The fix is wrong. It breaks:\n- ${PARITY}\n- ${LANE}` };
  assert.deepEqual(R.landFailureNames(note({ check: reviewer })), []);
  assert.deepEqual(R.landFailureNames(note({ check: reviewer, legacy: true }), { legacy: true }), []);
  // A long reviewer verdict is cut to its tail ("..." first), like a long land report: still not counted.
  const long = { verdict: 'REJECT', text: `${'The fix is wrong. '.repeat(200)}\n- ${PARITY}\n- ${LANE}` };
  assert.match(note({ check: long }), /### Independent check \(REJECT\)\n```\n\.\.\./);
  assert.deepEqual(R.landFailureNames(note({ check: long })), []);
  assert.deepEqual(R.landFailureNames(`A worker note\n\n### Independent check (REJECT)\n\`\`\`\n- ${LANE}\n\`\`\``), []);
  assert.deepEqual(R.landFailureNames(''), []);
  assert.deepEqual(R.landFailureNames(null), []);
  // A SHIP note has the block but no failure lines.
  assert.deepEqual(R.landFailureNames(R.bounceTodoNote({ bounceClass: 'ui-approval', why: 'UI.', summary: R.handBackFindings({ report: 'r', verdict: 'SHIP', checkText: 'Looks right.\n- one bullet\n- another: with a colon' }) })), []);
});

test('the same test failing by timeout or by assertion is one check', () => {
  const a = R.landFailureNames(note({ failures: [{ file: 'tests/unit/t.test.mjs', name: 'x [testCodeFailure]' }] }));
  const b = R.landFailureNames(note({ failures: [{ file: 'tests/unit/t.test.mjs', name: 'x [testTimeoutFailure]' }] }));
  assert.deepEqual(a, b);
});

// ---------------------------------------------------------------- the alarm rule

const hb = (hoursAgo, card, names) => ({ ms: NOW - hoursAgo * HOUR, card, names });

test('one check turning back three different cards in a day is named; two cards, or one card three times, is not', () => {
  const three = [hb(1, 'BRO-1', [PARITY]), hb(5, 'BRO-2', [PARITY, LANE]), hb(20, 'BRO-3', [PARITY])];
  const got = H.repeatRejections({ nowMs: NOW, handBacks: three });
  assert.equal(got.length, 1);
  // A failing test is counted by its file (BRO-10173); the full name is kept in names.
  assert.equal(got[0].name, 'tests/unit/codex-parity.test.mjs');
  assert.deepEqual(got[0].names, [PARITY]);
  assert.deepEqual(got[0].cards, ['BRO-1', 'BRO-2', 'BRO-3']);
  assert.deepEqual(H.repeatRejections({ nowMs: NOW, handBacks: three.slice(0, 2) }), []);
  assert.deepEqual(H.repeatRejections({ nowMs: NOW, handBacks: [hb(1, 'BRO-1', [PARITY]), hb(2, 'BRO-1', [PARITY]), hb(3, 'BRO-1', [PARITY])] }), []);
});

test('the rule looks back 24 hours and goes quiet once the newest such note is over 6 hours old', () => {
  const old = [hb(1, 'BRO-1', [LANE]), hb(5, 'BRO-2', [LANE]), hb(25, 'BRO-3', [LANE])];
  assert.deepEqual(H.repeatRejections({ nowMs: NOW, handBacks: old }), [], 'the third card is outside the window');
  const stale = [hb(7, 'BRO-1', [LANE]), hb(8, 'BRO-2', [LANE]), hb(9, 'BRO-3', [LANE])];
  assert.deepEqual(H.repeatRejections({ nowMs: NOW, handBacks: stale }), [], 'fixed six hours ago: nothing new to card');
  // A note dated after "now" belongs to a later evaluation (confirmedBreaches re-runs an hour back).
  assert.deepEqual(H.repeatRejections({ nowMs: NOW, handBacks: [hb(-1, 'BRO-1', [LANE]), hb(1, 'BRO-2', [LANE]), hb(2, 'BRO-3', [LANE])] }), []);
});

test('every repeating check is a breach, most cards first; at most three such cards are open at once', () => {
  const names = ['a::1', 'b::2', 'c::3', 'd::4', 'e::5'];
  const handBacks = [];
  names.forEach((n, i) => { for (let c = 0; c < 3 + i; c++) handBacks.push(hb(1, `BRO-${c}`, [n])); });
  const got = H.repeatRejections({ nowMs: NOW, handBacks });
  assert.deepEqual(got.map((g) => g.name), ['e::5', 'd::4', 'c::3', 'b::2', 'a::1']);
  assert.equal(new Set(got.map((g) => g.slug)).size, 5);
  assert.match(got[0].slug, /^e-5-[0-9a-f]{8}$/);
  assert.match(H.checkSlug('tests/unit/café.test.mjs::Señor Évita'), /^tests-unit-cafe-test-mjs-senor-evita-[0-9a-f]{8}$/);
  // The health function emits all five, so a card already filed for the least busy one is never
  // read as healthy and closed while its check still turns cards back.
  const breaches = H.codexLaneHealth({ nowMs: NOW, handBacks }).breaches.filter(H.isRepeatRejection);
  assert.equal(breaches.length, 5);
  const other = { lane: 'cloud', cls: 'silent', why: 'x' };
  const slugOf = (n) => `${H.REPEAT_REJECTION}${H.checkSlug(n)}`;
  // Nothing filed yet: the three busiest get a card this run.
  assert.deepEqual(H.repeatRejectionCardCap([other, ...breaches], () => false, 0).map((b) => b.cls), ['silent', slugOf('e::5'), slugOf('d::4'), slugOf('c::3')]);
  // a::1 already has an open card: it is kept (refreshed), and two more fill the remaining slots.
  assert.deepEqual(H.repeatRejectionCardCap(breaches, (b) => b.cls === slugOf('a::1'), 1).map((b) => b.cls), [slugOf('e::5'), slugOf('d::4'), slugOf('a::1')]);
  // Three already open (one of them for a check that is quiet this hour): no new card next hour either.
  assert.deepEqual(H.repeatRejectionCardCap(breaches, (b) => [slugOf('e::5'), slugOf('d::4')].includes(b.cls), 3).map((b) => b.cls), [slugOf('e::5'), slugOf('d::4')]);
  // Other classes are never capped.
  assert.deepEqual(H.repeatRejectionCardCap([other, { lane: 'mac', cls: 'silent', why: 'z' }], () => false, 9).length, 2);
});

test('a repeat-rejection card closes on its own source; the cards\' VERIFY fails on unread hand-back notes', () => {
  const repeatKey = `codex-lane:codex:${H.REPEAT_REJECTION}lint-workflows-live-data-lane-95177ea6`;
  // Git unreadable (a shallow checkout), hand-backs readable: the repeat card may close, a lane card may not.
  assert.equal(H.conditionSourceReadable(repeatKey, { unknown: ['git landings'], handBacksReadable: true }), true);
  assert.equal(H.conditionSourceReadable('codex-lane:cloud:silent', { unknown: ['git landings'], handBacksReadable: true }), false);
  // Hand-backs unreadable: the repeat card stays open, a lane card with every other source readable may close.
  assert.equal(H.conditionSourceReadable(repeatKey, { unknown: [], handBacksReadable: false }), false);
  assert.equal(H.conditionSourceReadable('codex-lane:cloud:silent', { unknown: [], handBacksReadable: false }), true);
  // --strict (VERIFY).
  assert.equal(H.strictExitCode({ confirmed: [], unknown: ['git landings'], handBacksReadable: true, unknownOk: true }), 0);
  assert.equal(H.strictExitCode({ confirmed: [], unknown: ['git landings'], handBacksReadable: true, unknownOk: false }), 1);
  assert.equal(H.strictExitCode({ confirmed: [], unknown: [], handBacksReadable: false, unknownOk: true }), 1);
  assert.equal(H.strictExitCode({ confirmed: [{ lane: 'codex', cls: 'x' }], unknown: [], handBacksReadable: true, unknownOk: true }), 1);
});

test('the trust ladder does not restart its clean clock for a repeat rejection, and still reads unknown as unknown', () => {
  const stop = { lane: 'cloud', cls: 'silent', why: 'x' };
  const repeat = { lane: 'codex', cls: `${H.REPEAT_REJECTION}lint-workflows-live-data-lane-95177ea6`, why: 'y' };
  assert.deepEqual(H.breachesForTrustLadder({ unknown: [], confirmed: [stop, repeat] }), [stop]);
  assert.deepEqual(H.breachesForTrustLadder({ unknown: [], confirmed: [repeat] }), []);
  assert.deepEqual(H.breachesForTrustLadder({ confirmed: [] }), []);
  assert.equal(H.breachesForTrustLadder({ unknown: ['git landings'], confirmed: [] }), null);
  assert.equal(H.breachesForTrustLadder(null), null);
  assert.equal(H.breachesForTrustLadder(undefined), null);
});

test('lane health: a repeat rejection is a codex breach, confirmed only on two hourly checks in a row', () => {
  const handBacks = [hb(0.5, 'BRO-1', [PARITY]), hb(3, 'BRO-2', [PARITY]), hb(4, 'BRO-3', [PARITY])];
  const now = H.codexLaneHealth({ nowMs: NOW, handBacks });
  const b = now.breaches.find((x) => x.cls.startsWith('repeat-rejection:'));
  assert.ok(b, JSON.stringify(now.breaches));
  assert.equal(b.lane, 'codex');
  assert.match(b.why, /3 different cards .* turned back by the same check, tests\/unit\/codex-parity\.test\.mjs \[a Codex prompt /);
  // The third card arrived half an hour ago, so an hour ago there were only two: first hour, not confirmed.
  const repeats = (r) => r.filter((x) => x.cls.startsWith('repeat-rejection:'));
  assert.equal(repeats(H.confirmedBreaches({ nowMs: NOW, handBacks }).confirmed).length, 0);
  assert.equal(repeats(H.confirmedBreaches({ nowMs: NOW + HOUR, handBacks }).confirmed).length, 1);
});

test('lane health: the hand-back notes are advisory (not passed: nothing; unreadable: a fact, never "unknown")', () => {
  const base = { nowMs: NOW, landed: [], summaries: [], ghRuns: [] };
  const without = H.codexLaneHealth(base);
  assert.equal('repeatRejections' in without.facts, false);
  const unreadable = H.codexLaneHealth({ ...base, handBacks: null });
  assert.equal(unreadable.facts.repeatRejections, 'hand-back notes unreadable');
  assert.deepEqual(unreadable.unknown, without.unknown);
  assert.deepEqual(unreadable.breaches, without.breaches);
});

test('lane health: before the arming time the finding is reported as a fact and files nothing', () => {
  const before = H.FLOORS.repeatRejectLiveFromMs - HOUR;
  const handBacks = [1, 2, 3].map((i) => ({ ms: before - i * HOUR, card: `BRO-${i}`, names: [LANE] }));
  const r = H.codexLaneHealth({ nowMs: before, handBacks });
  assert.deepEqual(r.facts.repeatRejections, [`3 cards: ${LANE}`]);
  assert.equal(r.breaches.some((x) => x.cls.startsWith('repeat-rejection:')), false);
});

test('the alarm reads the notes through the Linear comment reader, and an unreadable read is null', async () => {
  const seen = [];
  const list = async (q) => { seen.push(q); return [{ createdAt: '2026-12-30T11:00:00Z', issue: { identifier: 'BRO-7' }, body: note({ failures: [{ file: 'lint-workflows', name: 'live-data-lane' }] }) }, { createdAt: 'not a date', issue: null, body: 'x' }]; };
  assert.deepEqual(await alarm.readHandBacks({ nowMs: NOW, list }), [{ ms: Date.parse('2026-12-30T11:00:00Z'), card: 'BRO-7', names: [LANE] }]);
  assert.equal(seen[0].text, R.BOUNCED_MARKER);
  assert.equal(seen[0].sinceIso, new Date(NOW - 48 * HOUR).toISOString());
  assert.equal(await alarm.readHandBacks({ nowMs: NOW, list: async () => { throw new Error('Linear is down'); } }), null);
});

test('the card for a repeat rejection says the lane is running and what to check first', () => {
  const [r] = H.repeatRejections({ nowMs: NOW, handBacks: [hb(1, 'BRO-1', [LANE]), hb(2, 'BRO-2', [LANE]), hb(3, 'BRO-3', [LANE])] });
  const breach = H.codexLaneHealth({ nowMs: NOW, handBacks: [hb(1, 'BRO-1', [LANE]), hb(2, 'BRO-2', [LANE]), hb(3, 'BRO-3', [LANE])] }).breaches.find((x) => x.cls === `repeat-rejection:${r.slug}`);
  const card = alarm.alertCard(breach);
  assert.match(card.title, /one check keeps turning back different cards: lint-workflows::live-data-lane/);
  assert.doesNotMatch(card.title, /not working/);
  assert.match(card.hint, /\.claude\/worktrees\/codex-runner/);
  assert.match(card.hint, /runner-prompt\.md/);
  // Every other class keeps the lane-stopped card.
  assert.match(alarm.alertCard({ lane: 'cloud', cls: 'silent', why: 'no summary for 5h' }).title, /^Codex cloud lane is not working \(silent\)/);
});

// ---------------------------------------------------------------- cause 1: a test that depends on where it runs

/** The repo reached through a path of the given shape, the way Codex starts the adapter. */
function shapedRoots(t) {
  const dir = mkdtempSync(join(tmpdir(), 'codex-shapes-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  mkdirSync(join(dir, '.claude', 'worktrees'), { recursive: true });
  const roots = { session: join(dir, 'session'), runner: join(dir, '.claude', 'worktrees', 'codex-runner') };
  for (const root of Object.values(roots)) symlinkSync(ROOT, root, 'dir');
  return roots;
}

test('the adapter can be reached through a runner-shaped path, so a test can cover both profiles from any checkout', (t) => {
  const roots = shapedRoots(t);
  const profile = (root) => spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', '-e',
    `process.stdout.write(String(require(${JSON.stringify(join(root, 'scripts/codex/hook-adapter.js'))}).isRunnerProfile()))`], { encoding: 'utf8', timeout: 30000 });
  assert.equal(profile(roots.runner).stdout, 'true');
  assert.equal(profile(roots.session).stdout, 'false');
});

// The adapter does nothing for these events in the runner profile, so a test that starts it from
// its own checkout for one of them passes everywhere except inside the runner's worktree, where
// the runner's land checks run. Such a test must reach the adapter through shaped paths instead.
// This pin reads literals only: an event passed in a variable is not seen here, and the lane
// alarm above (one check turning back several cards) is what catches that within a day.
test('no test starts the hook adapter for a session event except through a shaped path', () => {
  const adapterSrc = readFileSync(join(ROOT, 'scripts/codex/hook-adapter.js'), 'utf8');
  const toolEvents = /const TOOL_EVENTS = new Set\(\[([^\]]+)\]\)/.exec(adapterSrc);
  assert.ok(toolEvents, 'hook-adapter.js still names its TOOL_EVENTS');
  const tool = new Set(toolEvents[1].split(',').map((x) => x.trim().replace(/['"]/g, '')));
  assert.ok(tool.has('PreToolUse') && !tool.has('UserPromptSubmit'));
  const offendersIn = (src) => {
    const out = [];
    if (!src.includes('hook-adapter.js')) return out;
    for (const m of src.matchAll(/['"]--event['"]\s*,\s*['"](\w+)['"]/g)) {
      // Shaped starts pass --preserve-symlinks-main just before the adapter path.
      if (!tool.has(m[1]) && !src.slice(Math.max(0, m.index - 300), m.index).includes('--preserve-symlinks-main')) out.push(m[1]);
    }
    return out;
  };
  // The pin itself: the old form is caught whether the path is inline or held in a variable.
  assert.deepEqual(offendersIn("spawnSync(process.execPath, [join(ROOT, 'scripts/codex/hook-adapter.js'), '--event', 'UserPromptSubmit'], {})"), ['UserPromptSubmit']);
  assert.deepEqual(offendersIn("const a = join(ROOT, 'scripts/codex/hook-adapter.js');\nspawnSync('node', [a, '--event', 'Stop'])"), ['Stop']);
  assert.deepEqual(offendersIn("spawnSync('node', [join(ROOT, 'scripts/codex/hook-adapter.js'), '--event', 'PreToolUse'])"), []);
  assert.deepEqual(offendersIn("spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', join(root, 'scripts/codex/hook-adapter.js'), '--event', 'UserPromptSubmit'])"), []);
  const offenders = [];
  for (const dir of ['tests/unit', 'tests/live', 'scripts/lib', 'scripts/tests', 'scripts']) {
    for (const f of readdirSync(join(ROOT, dir))) {
      if (!/\.test\.[cm]?[jt]sx?$/.test(f) || `${dir}/${f}` === 'tests/unit/codex-recurring-rejections.test.mjs') continue;
      for (const ev of offendersIn(readFileSync(join(ROOT, dir, f), 'utf8'))) offenders.push(`${dir}/${f}: ${ev}`);
    }
  }
  assert.deepEqual(offenders, [], 'start the adapter through a shaped path (see codex-parity.test.mjs "a Codex prompt does not go to...")');
});

// ---------------------------------------------------------------- cause 2: a rule Codex was never told

test('the runner prompt tells Codex the live-data rule and the command that checks it', () => {
  const prompt = readFileSync(join(ROOT, 'scripts/codex/runner-prompt.md'), 'utf8');
  assert.ok(prompt.includes(`// ${MARKER} <why>`), 'the marker, spelled as scripts/lib/live-data-paths.js spells it');
  assert.ok(prompt.includes('lint-workflows::live-data-lane'), 'the check named the way a hand-back note names it');
  const cmd = /`(node scripts\/live-data-lane\.js [^`]+)`/.exec(prompt);
  assert.ok(cmd, 'a runnable self-check command');
  // Every flag the prompt tells Codex to pass still exists in the script.
  const lane = readFileSync(join(ROOT, 'scripts/live-data-lane.js'), 'utf8');
  const flags = cmd[1].match(/--[a-z-]+/g);
  assert.deepEqual(flags, ['--verify-changed', '--refuse-undeclared', '--files']);
  for (const flag of flags) assert.ok(lane.includes(`'${flag}`) || lane.includes(`"${flag}`), `${flag} is still an option of scripts/live-data-lane.js`);
});
