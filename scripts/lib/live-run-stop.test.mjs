// BRO-7738: pins live-run-stop.mjs. The incident shape (edit the Sentry triage script, land, close on unit tests)
// must block; a dispatch of its workflow plus a read of the run, or a direct run of the script, must allow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveEdits, scriptWriteTargets, landedCodeEdit, workflowScriptIndex, stopHookDecision, blockBudget, loadWorkflows, defersProof } from './live-run-stop.mjs';

const ENV = { CLAUDE_CODE_REMOTE: 'true' };
const SAFE = 'Done.\n\nSAFE TO ARCHIVE — all landed';
const W = '/home/user/Broadwayscore/.claude/worktrees/x/';
let n = 0;
const use = (name, input, result = 'ok', isError = false) => { const id = `t${++n}`; return [{ kind: 'assistant_tool_use', name, input, id }, { kind: 'tool_result', tool_use_id: id, content: result, isError }]; };
const edit = (f) => use('Edit', { file_path: W + f, old_string: 'a', new_string: 'b' });
const bash = (command, out = 'ok', err = false) => use('Bash', { command }, out, err);
const land = () => bash('git push origin HEAD:refs/heads/land/x');
const landed = () => [...land(), ...bash('node scripts/lib/wait-for-land.js land/x')];
const unitTests = () => bash('node --test scripts/fixture-job.test.mjs');
const index = workflowScriptIndex({
  'sentry-triage.yml': 'jobs:\n  t:\n    steps:\n      - run: node scripts/fixture-job.js\n',
  'test.yml': '      - run: node scripts/only-in-tests.js\n',
  'other.yml': '      # node scripts/commented-out.js\n      - run: echo hi # scripts/trailing-comment.js\n',
});
const decide = (events, lastMessage = SAFE) => stopHookDecision({ lastMessage, events, env: ENV, index });

test('workflowScriptIndex: direct refs only; test.yml, land.yml and comments do not count', () => {
  assert.deepEqual(index.get('scripts/fixture-job.js'), ['sentry-triage.yml']);
  assert.equal(index.has('scripts/only-in-tests.js'), false);
  assert.equal(index.has('scripts/commented-out.js'), false);
  assert.equal(index.has('scripts/trailing-comment.js'), false);
});

test('the incident: edit triage script, unit tests, land, SAFE TO ARCHIVE -> block naming the file and workflow', () => {
  const d = decide([...edit('scripts/fixture-job.js'), ...unitTests(), ...land()]);
  assert.equal(d.decision, 'block');
  assert.match(d.message, /scripts\/fixture-job\.js \(run by sentry-triage\.yml\)/);
});

test('dispatching the matching workflow after landing and reading the run -> allow', () => {
  const trig = use('mcp__github__actions_run_trigger', { method: 'run_workflow', workflow_id: 'sentry-triage.yml', ref: 'main' });
  const read = use('mcp__github__actions_get', { method: 'get_workflow_run', resource_id: '1' });
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...trig, ...read]).decision, 'allow');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...bash('node scripts/cloud-dispatch.js sentry-triage.yml && node scripts/lib/wait-for-run.sh 1')]).decision, 'allow', 'chained dispatch + wait');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...bash('node scripts/cloud-dispatch.js sentry-triage.yml --wait')]).decision, 'allow', 'the remedy the block message names');
});

test('a dispatch alone, a dispatch of the wrong workflow, or a dispatch before landing does not count', () => {
  const trig = (wf) => use('mcp__github__actions_run_trigger', { workflow_id: wf });
  const read = () => use('mcp__github__actions_get', { resource_id: '1' });
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land(), ...trig('sentry-triage.yml')]).decision, 'block', 'never read the result');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land(), ...trig('vercel-deploy.yml'), ...read()]).decision, 'block', 'wrong workflow');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...trig('sentry-triage.yml'), ...read(), ...land()]).decision, 'block', 'ran the old code');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...use('mcp__github__actions_run_trigger', { workflow_id: 'sentry-triage.yml' }, 'error', true), ...read()]).decision, 'block', 'failed dispatch');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land(), ...trig('sentry-triage.yml'), ...read()]).decision, 'block', 'dispatched before the land merged: old code');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...trig('sentry-triage.yml'), ...use('mcp__github__actions_list', { method: 'list_workflows' })]).decision, 'block', 'listing workflows is not reading the run');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...bash('grep -n cloud-dispatch.js .github/workflows/sentry-triage.yml'), ...read()]).decision, 'block', 'a grep is not a dispatch');
});

test('running the edited script itself after the last edit counts; --help, node --check, a failed run or a run before the edit do not', () => {
  const E = () => edit('scripts/fixture-job.js');
  assert.equal(decide([...E(), ...bash('node scripts/fixture-job.js --dry-run'), ...land()]).decision, 'allow', 'dry run on real data');
  assert.equal(decide([...E(), ...bash(`cd ${W} && node ${W}scripts/fixture-job.js | tail -5`), ...land()]).decision, 'allow', 'absolute path');
  assert.equal(decide([...E(), ...bash('node scripts/fixture-job.js --help'), ...land()]).decision, 'block', '--help');
  assert.equal(decide([...E(), ...bash('node --check scripts/fixture-job.js'), ...land()]).decision, 'block', 'syntax check');
  assert.equal(decide([...E(), ...bash('node scripts/fixture-job.js', 'boom', true), ...land()]).decision, 'block', 'errored');
  assert.equal(decide([...bash('node scripts/fixture-job.js'), ...E(), ...land()]).decision, 'block', 'ran before the edit');
  assert.equal(decide([...E(), ...bash("cat <<'X'\nnode scripts/fixture-job.js\nX"), ...land()]).decision, 'block', 'heredoc text is not a run');
  assert.equal(decide([...E(), ...bash('echo node scripts/fixture-job.js'), ...land()]).decision, 'block', 'echo is not a run');
  assert.equal(decide([...E(), ...bash('node scripts/fixture-job.js | tail -3', 'TypeError: x is not a function'), ...land()]).decision, 'block', 'piped failure');
  assert.equal(decide([...E(), ...bash('node --check a.js && node scripts/fixture-job.js --dry-run'), ...land()]).decision, 'allow', 'a check of another file does not void the run');
});

test('out of scope: no land, a non-live file, test.yml, only KEEP OPEN, bypass, not cloud', () => {
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...unitTests()]).decision, 'allow', 'nothing landed');
  assert.equal(decide([...edit('scripts/lib/some-helper.js'), ...land()]).decision, 'allow', 'not run by a workflow directly');
  assert.equal(decide([...edit('.github/workflows/test.yml'), ...land()]).decision, 'allow', 'test.yml runs on the land itself');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land()], 'KEEP OPEN — waiting on the run').decision, 'allow');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land()], 'NO-LIVE-RUN: sends real email to readers\nSAFE TO ARCHIVE — x').decision, 'allow');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land()], 'NO-LIVE-RUN: short\nSAFE TO ARCHIVE — x').decision, 'block', 'reason too short');
  assert.equal(stopHookDecision({ lastMessage: SAFE, events: [...edit('scripts/fixture-job.js'), ...land()], env: {}, index }).decision, 'allow');
});

test('an edited workflow file needs a dispatch of itself; an edit after the last land is not judged', () => {
  assert.equal(decide([...edit('.github/workflows/sentry-triage.yml'), ...land()]).decision, 'block');
  assert.equal(decide([...edit('.github/workflows/sentry-triage.yml'), ...landed(), ...use('mcp__github__actions_run_trigger', { workflow_id: 'sentry-triage.yml' }), ...use('mcp__github__get_job_logs', { run_id: 1 })]).decision, 'allow');
  assert.equal(decide([...land(), ...edit('scripts/fixture-job.js')]).decision, 'allow');
});

test('the chunk starts after the previous SAFE TO ARCHIVE claim', () => {
  const prev = { kind: 'assistant_text', text: 'SAFE TO ARCHIVE — earlier work' };
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land(), prev, ...bash('echo later')]).decision, 'allow');
});

test('rollout: one nudge before the blocking date, two after', () => {
  assert.equal(blockBudget(new Date('2026-11-20T00:00:00Z')), 1);
  assert.equal(blockBudget(new Date('2026-11-25T00:00:00Z')), 2);
});

test('the real repo: triage-sentry.js is indexed under sentry-triage.yml', () => {
  const idx = workflowScriptIndex(loadWorkflows(new URL('../..', import.meta.url).pathname));
  const real = ['scripts', 'triage-sentry.js'].join('/'); // built, so the land preflight does not read it as a test of that script
  assert.ok(idx.get(real)?.includes('sentry-triage.yml'));
});

// Owner 2026-11-18: sessions say "we'll know tomorrow if it works" instead of forcing a dry run now.
const DEFERS = [
  "We'll know tomorrow if it works.",
  'We will know in 2 days whether the digest fires.',
  "I'll confirm after the next scheduled run.",
  "You'll see it in tomorrow's email.",
  'It should show up once the nightly cron runs.',
  "We'll find out tonight when the job fires.",
  'Once the next run fires, the new card format will appear.',
  "When tomorrow's run happens we'll see the counts.",
  "I'll know in a few hours if the fix held.",
  'RECHECK-AFTER: 2026-11-20',
  "We'll know on Friday whether it fired.",
  "I'll find out in the morning.",
  'Proof comes with tomorrow\'s 6am run.',
  "Once the cron runs tonight we'll know.",
  'This will be verified by tonight\'s scheduled job.',
  'We will be able to tell tomorrow.',
];
const NOT_DEFERS = [
  'It ran just now and printed 12 rows.',
  'We know it works: the dispatched run succeeded.',
  'The cron runs every 30 minutes; I dispatched it and read the log.',
  'Tomorrow is opening night for the show.',
  'KEEP OPEN — waiting on the land run',
  'I will check the docs next week for the API change.',
  "This should tell the poller to skip tomorrow's shows.",
  'The script will confirm the venue and then skip shows opening tomorrow.',
  "I'll see you tomorrow.",
  'A session that says "we\'ll know tomorrow if it works" is now stopped.',
  'When the next cron runs it will pick up the new file (dispatched and verified above).',
  'The card carries a RECHECK-AFTER stamp from an older session.',
  'Example deferral, quoted:\n```\nWe will know tomorrow.\n```',
];
test('WAIT_TO_SEE_RE: catches "we will know later" phrasings and not plain mentions of time', () => {
  for (const t of DEFERS) assert.ok(defersProof(t), `should catch: ${t}`);
  for (const t of NOT_DEFERS) assert.ok(!defersProof(t), `should not catch: ${t}`);
});

test('deferring proof to a later run is judged even without SAFE TO ARCHIVE', () => {
  const ev = [...edit('scripts/fixture-job.js'), ...landed()];
  assert.equal(decide(ev, "Landed. We'll know tomorrow if it works.\n\nKEEP OPEN — waiting on tomorrow's run").decision, 'block');
  assert.match(decide(ev, "We'll know tomorrow.\nKEEP OPEN — x").message, /dry-run now/);
  const ran = [...ev, ...bash('node scripts/fixture-job.js --dry-run')];
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...bash('node scripts/fixture-job.js --dry-run'), ...landed()], "We'll also see it in tomorrow's run.\nKEEP OPEN — x").decision, 'allow', 'ran it now: a later mention is fine');
  assert.ok(ran.length);
  assert.equal(decide([...edit('scripts/lib/some-helper.js'), ...landed()], "We'll know tomorrow.\nKEEP OPEN — x").decision, 'allow', 'nothing a workflow runs was landed');
});

test('a bypass that only says "it runs on a schedule" is refused; a real reason is accepted', () => {
  const ev = [...edit('scripts/fixture-job.js'), ...landed()];
  for (const why of ['cron-only job, runs at 6am', 'scheduled workflow, will run tomorrow', 'only runs nightly on the schedule', 'next run will exercise it']) {
    assert.equal(decide(ev, `NO-LIVE-RUN: ${why}\nSAFE TO ARCHIVE — x`).decision, 'block', why);
  }
  assert.equal(decide(ev, 'NO-LIVE-RUN: sends real email to 4,000 readers, no dry-run mode\nSAFE TO ARCHIVE — x').decision, 'allow');
  for (const why of ['sends the nightly digest email to 4,000 real subscribers', 'spends ~$40 of paid API calls; runs on all 800 reviews', 'scheduled broadcast to the real audience']) {
    assert.equal(decide(ev, `NO-LIVE-RUN: ${why}\nSAFE TO ARCHIVE — x`).decision, 'allow', `money/email reason with a schedule word: ${why}`);
  }
  assert.equal(decide(ev, 'NO-LIVE-RUN: cron-only job, runs at 6am daily\nNO-LIVE-RUN: sends real email to 4,000 readers\nSAFE TO ARCHIVE — x').decision, 'allow', 'a refused bypass does not hide a valid one in the same message');
  const early = { kind: 'assistant_text', text: 'NO-LIVE-RUN: cron-only job, runs at 6am daily' };
  assert.equal(decide([...ev, early], 'NO-LIVE-RUN: sends real email to 4,000 readers\nSAFE TO ARCHIVE — x').decision, 'allow', 'nor one in an earlier message');
});

test('a shell edit of a live script counts as an edit (sed -i, redirect); a read does not', () => {
  assert.equal(decide([...bash("sed -i 's/a/b/' scripts/fixture-job.js"), ...landed()]).decision, 'block', 'sed -i');
  assert.equal(decide([...bash('cat > scripts/fixture-job.js <<EOF\nx\nEOF'), ...landed()]).decision, 'block', 'redirect');
  assert.equal(decide([...bash("sed -n 1,5p scripts/fixture-job.js"), ...landed()]).decision, 'allow', 'sed -n only reads');
  // BRO-8026: a path named only inside a heredoc body is text, not an edited file.
  assert.equal(decide([...bash('cat > scripts/lib/unlisted-helper.js <<EOF\n// see scripts/fixture-job.js\nEOF'), ...landed()]).decision, 'allow', 'heredoc body mentioning a live script');
  assert.equal(decide([...bash('cat > scripts/fixture-job.js <<EOF\n// see scripts/lib/unlisted-helper.js\nEOF'), ...landed()]).decision, 'block', 'the redirect target still counts');
  assert.equal(decide([...bash("sed -i 's/a/b/' scripts/fixture-job.js"), ...bash('node scripts/fixture-job.js --dry-run'), ...landed()]).decision, 'allow', 'then ran it');
});

// BRO-7738 live test (scenario A, 2026-11-18): the first SAFE TO ARCHIVE was blocked by [VE:ROOTCAUSE], which runs
// before [VE:LIVERUN] in verify-edits.sh. The blocked claim then counted as the chunk boundary, so every retry read
// "nothing landed in this chunk" and live-run never fired. A claim a Stop hook blocked must not start a new chunk.
test('a SAFE TO ARCHIVE claim another Stop hook blocked does not reset the chunk', () => {
  const feedback = (tag) => ({ kind: 'user_text', text: `Stop hook feedback:\n[command hook 2]: BLOCKED: x\n[VE:${tag}]`, synthetic: true });
  const claim = (t) => ({ kind: 'assistant_text', text: `${t}\n\nSAFE TO ARCHIVE — comment added and landed, tests pass` });
  const work = [...edit('scripts/fixture-job.js'), ...landed()];
  const blockedTwice = [...work, claim('Marker A is on main.'), feedback('ROOTCAUSE'), claim('NO-ROOT-CAUSE: test marker'), feedback('RETROCOV')];
  const retry = 'NO-ROOT-CAUSE: test marker\nNO-RETRO: gate test\n\nSAFE TO ARCHIVE — comment added and landed, tests pass';
  assert.equal(decide(blockedTwice, retry).decision, 'block', 'retry after other gates blocked: still judged on the landed edit');
  assert.equal(decide([...blockedTwice, ...bash('node scripts/fixture-job.js --dry-run')], retry).decision, 'allow', 'then running it clears it');
  // An accepted claim (no feedback after it, the next turn started) still closes the chunk.
  const accepted = [...work, claim('Done.'), { kind: 'user_text', text: 'thanks, now look at the homepage' }, ...bash('echo later')];
  assert.equal(decide(accepted).decision, 'allow', 'an accepted claim still starts a new chunk');
});

test('BRO-7738 review: the chunk key holds across a refused retry, so the nudge budget is per chunk', () => {
  const feedback = (tag) => ({ kind: 'user_text', text: `Stop hook feedback:\n[command hook 2]: BLOCKED: x\n[VE:${tag}]`, synthetic: true });
  const claim = (t) => ({ kind: 'assistant_text', text: `${t}\n\nSAFE TO ARCHIVE — x`, messageId: `m-${t}` });
  const base = [...edit('scripts/other.js'), ...landed(), claim('accepted'), { kind: 'user_text', text: 'next task please' }, ...edit('scripts/fixture-job.js'), ...landed()];
  const first = decide(base, 'try1\nSAFE TO ARCHIVE — x');
  const retry = decide([...base, claim('try1'), feedback('LIVERUN')], 'try2\nSAFE TO ARCHIVE — x');
  assert.equal(first.decision, 'block');
  assert.equal(retry.decision, 'block');
  assert.equal(retry.chunkKey, first.chunkKey, 'same chunk key, so main() sees the spent budget');
  assert.equal(first.chunkKey, 'm-accepted');
});

test('BRO-7738 review: feedback text must be the synthetic hook turn; a quoting compaction summary or owner text is not', () => {
  const claim = { kind: 'assistant_text', text: 'x\n\nSAFE TO ARCHIVE — earlier' };
  const work = [...edit('scripts/fixture-job.js'), ...landed(), claim];
  const summary = { kind: 'user_text', text: 'This session is being continued from a previous conversation. Stop hook feedback: [VE:LIVERUN]', synthetic: true };
  const typed = { kind: 'user_text', text: 'Stop hook feedback: just kidding', synthetic: false };
  assert.equal(decide([...work, summary]).decision, 'allow', 'a summary is not a refusal: the earlier claim stands');
  assert.equal(decide([...work, typed]).decision, 'allow', 'owner-typed text cannot forge a refusal');
  const midTurn = { kind: 'user_text', text: 'also check X', midTurn: true, synthetic: false };
  const fb = { kind: 'user_text', text: 'Stop hook feedback:\n[VE:ROOTCAUSE]', synthetic: true };
  assert.equal(decide([...work, midTurn, fb]).decision, 'block', 'a mid-turn owner note before the feedback does not hide it');
});

test('BRO-7738 ship-check: a dispatch read before a later land does not prove the file (that land may carry its edit)', () => {
  const fb = { kind: 'user_text', text: 'Stop hook feedback:\n[VE:ROOTCAUSE]', synthetic: true };
  const trig = use('mcp__github__actions_run_trigger', { workflow_id: 'sentry-triage.yml' });
  const read = use('mcp__github__actions_get', { resource_id: '1' });
  const ev = [...edit('scripts/fixture-job.js'), ...landed(), ...trig, ...read, { kind: 'assistant_text', text: 'SAFE TO ARCHIVE — a' }, fb, ...edit('scripts/lib/some-helper.js'), ...landed()];
  assert.equal(decide(ev, 'retry\nSAFE TO ARCHIVE — b').decision, 'block', 'strict: re-dispatch after the last land');
  assert.equal(decide([...ev, ...bash('node scripts/fixture-job.js --dry-run')], 'retry\nSAFE TO ARCHIVE — b').decision, 'allow', 'or run it directly');
});

// BRO-7790: two session-side gaps the daily landed-change proof audit's reviews named.
const index2 = workflowScriptIndex({ 'a.yml': 'run: node scripts/fixture-job.js\n', 'b.yml': 'run: node scripts/mailer-job.js\n' });
const decide2 = (events, lastMessage = SAFE) => stopHookDecision({ lastMessage, events, env: ENV, index: index2 });

test('BRO-7790: a run whose whole output is a usage banner is not a run', () => {
  const E = () => edit('scripts/fixture-job.js');
  assert.equal(decide([...E(), ...bash('node scripts/fixture-job.js', 'usage: fixture-job.js --show=ID [--dry-run]\n'), ...land()]).decision, 'block', 'usage banner only');
  assert.equal(decide([...E(), ...bash('node scripts/fixture-job.js', 'Usage:\n  node scripts/fixture-job.js --show=ID\n\nOptions:\n  --dry-run  print only\n'), ...land()]).decision, 'block', 'multi-line help');
  assert.equal(decide([...E(), ...bash('node scripts/fixture-job.js --show=x', 'Checked 12 shows, 0 problems'), ...land()]).decision, 'allow', 'a real report');
});

test('BRO-7790: NO-LIVE-RUN is per file; a bare one covers only a single-file chunk', () => {
  const ev = [...edit('scripts/fixture-job.js'), ...edit('scripts/mailer-job.js'), ...land()];
  const bare = 'NO-LIVE-RUN: sends real email to 4,000 readers\nSAFE TO ARCHIVE — x';
  assert.equal(decide2(ev, bare).decision, 'block', 'a bare bypass no longer excuses a second live file');
  const one = 'NO-LIVE-RUN: scripts/mailer-job.js: sends real email to 4,000 readers\nSAFE TO ARCHIVE — x';
  const d = decide2(ev, one);
  assert.equal(d.decision, 'block', 'the other file still needs a run');
  assert.match(d.reason, /fixture-job\.js/);
  assert.doesNotMatch(d.reason, /mailer-job\.js/);
  assert.equal(decide2([...ev, ...bash('node scripts/fixture-job.js --dry-run', 'Checked 3 rows')], one).decision, 'allow', 'bypass for one file + a run of the other');
  assert.equal(decide2(ev, 'NO-LIVE-RUN: scripts/mailer-job.js: runs on cron at 6am daily\nNO-LIVE-RUN: scripts/fixture-job.js: sends real email to readers\nSAFE TO ARCHIVE — x').decision, 'block', 'a schedule-only per-file reason is refused');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land()], bare).decision, 'allow', 'single live file: bare bypass still works');
});

// ─── BRO-7994: outside-setting class ─────────────────────────────────────────
const say = (text) => [{ kind: 'assistant_text', text }];
const NOW = new Date('2026-11-21T12:00:00Z');
const decideAt = (events, lastMessage = SAFE) => stopHookDecision({ lastMessage, events, env: ENV, index, now: NOW });
const oneTap = () => [...edit('src/lib/google-one-tap.ts'), ...say('Gotchas: the Google web client must list both origins. Not checkable from a cloud session.'), ...landed()];

test('BRO-7994 incident: One Tap landed, admitted unverifiable, 0 events 3 min later, SAFE TO ARCHIVE -> block', () => {
  const events = [...oneTap(), ...use('mcp__0646a38c__exec', { command: 'query' }, '{"results":[[0]]}'),
    ...say('LIVE-CHECK: 0 One Tap events 3 minutes after go-live, no errors'),
    ...say('Paused. RECHECK-AFTER: 2026-12-21\nVERIFY: `test -f src/lib/google-one-tap.ts`')];
  const d = decideAt(events);
  assert.equal(d.decision, 'block');
  assert.match(d.chunkKey, /:outside$/);
  assert.match(d.message, /src\/lib\/google-one-tap\.ts/);
  assert.match(d.message, /more than 7 days/);
});

test('BRO-7994: a short recheck with a real acceptance command passes; test -f does not', () => {
  const ok = say('RECHECK-AFTER: 2026-11-23\nVERIFY: `node scripts/check-alert-condition-absent.js --key-b64 b25lLXRhcA`');
  assert.equal(decideAt([...oneTap(), ...ok]).decision, 'allow');
  const hollow = say('RECHECK-AFTER: 2026-11-23\nVERIFY: `test -f src/lib/google-one-tap.ts`');
  assert.equal(decideAt([...oneTap(), ...hollow]).decision, 'block');
});

test('BRO-7994: LIVE-CHECK counts only when the number is in a live read taken after the land', () => {
  const claim = say('LIVE-CHECK: 6 One Tap sign-ins completed since go-live');
  const read = use('mcp__0646a38c__exec', { command: 'query' }, '{"results":[["one_tap_success", 6]]}');
  assert.equal(decideAt([...oneTap(), ...read, ...claim]).decision, 'allow');
  assert.equal(decideAt([...oneTap(), ...claim]).decision, 'block', 'no read at all');
  assert.equal(decideAt([...oneTap(), ...bash('echo "6 sign-ins"', '6 sign-ins'), ...claim]).decision, 'block', 'echo is not a read');
  const before = [...edit('src/lib/google-one-tap.ts'), ...say('Not checkable from a cloud session.'), ...read, ...landed(), ...claim];
  assert.equal(decideAt(before).decision, 'block', 'read before the land');
});

test('BRO-7994: owner handed a manual outside-site step after a landed src change -> block; bypass and kill switch allow', () => {
  const msg = 'Shipped.\nYou need to: in Google Cloud Console, add both site addresses on the sign-in settings.\n\nSAFE TO ARCHIVE — landed';
  const ev = [...edit('src/lib/google-one-tap.ts'), ...landed()];
  assert.equal(decideAt(ev, msg).decision, 'block');
  assert.equal(decideAt([...ev, ...say('NO-OUTSIDE-SETTING: the console change only renames the app, sign-in works without it')], msg).decision, 'allow');
  assert.equal(stopHookDecision({ lastMessage: msg, events: ev, env: { ...ENV, OUTSIDE_SETTING_STOP_DISABLE: '1' }, index, now: NOW }).decision, 'allow');
});

test('BRO-7994: no outside trigger, or only tests edited, or nothing landed -> allow', () => {
  assert.equal(decideAt([...edit('src/lib/google-one-tap.ts'), ...landed()]).decision, 'allow');
  assert.equal(decideAt([...edit('src/lib/google-one-tap.test.ts'), ...say('Not checkable from a cloud session.'), ...landed()]).decision, 'allow');
  assert.equal(decideAt([...edit('src/lib/google-one-tap.ts'), ...say('Not checkable from a cloud session.')]).decision, 'allow');
});

// BRO-7511 what-else: real runs behind a wrapper (timeout 300, FOO=1, nohup, nice -n) were read as "not run live".
test('a wrapper before the interpreter still counts as a direct run; text that mentions one does not', () => {
  const ev = [...edit('scripts/fixture-job.js'), ...landed()];
  for (const c of ['timeout 300 node scripts/fixture-job.js --x', 'FOO=1 node scripts/fixture-job.js', 'nohup node scripts/fixture-job.js &',
    'timeout -k 5 300 node scripts/fixture-job.js', 'nice -n 10 node scripts/fixture-job.js', 'cd x && env A=1 time node scripts/fixture-job.js', 'timeout 300 env FOO=1 node scripts/fixture-job.js']) {
    assert.equal(decide([...ev, ...bash(c)]).decision, 'allow', c);
  }
  for (const c of ['echo timeout 300 node scripts/fixture-job.js', 'timeout 300 node scripts/fixture-job.js --help', 'grep node scripts/fixture-job.js']) {
    assert.equal(decide([...ev, ...bash(c)]).decision, 'block', c);
  }
});

test('BRO-9138: node flags with a separate value (--import tsx --require x) still count as a direct run', () => {
  const ev = [...edit('scripts/fixture-job.js'), ...landed()];
  assert.equal(decide([...ev, ...bash('node --import tsx --require /lab/h.cjs scripts/fixture-job.js --x')]).decision, 'allow');
  assert.equal(decide([...ev, ...bash('node --import tsx --check scripts/fixture-job.js')]).decision, 'block');
});

test('a wrapped cloud-dispatch of the workflow counts as a dispatch', () => {
  const ev = [...edit('.github/workflows/sentry-triage.yml'), ...landed()];
  assert.equal(decide([...ev, ...bash('timeout 600 node scripts/cloud-dispatch.js sentry-triage.yml --wait')]).decision, 'allow');
});

test('landedCodeEdit reads edited paths from shell code, not heredoc bodies (BRO-8026 class guard)', () => {
  const ev = (c) => [{ kind: 'x' }, { kind: 'assistant_tool_use', name: 'Bash', input: { command: c } }, { kind: 'x' }];
  assert.equal(landedCodeEdit(ev('cat > scripts/lib/a.test.mjs <<EOF\n// see scripts/lib/real-code.js\nEOF'), 0, 2), null, 'heredoc body path is text');
  assert.equal(landedCodeEdit(ev('cat > scripts/lib/real-code.js <<EOF\nx\nEOF'), 0, 2), 'scripts/lib/real-code.js', 'redirect target counts');
});

test('script writes (python/node, quoted args with spaces) still count as edits (BRO-8026 review regression guard)', () => {
  const py = "python3 -c \"open('scripts/fixture-job.js', 'w').write(x)\"";
  const nd = "node -e \"require('fs').writeFileSync('scripts/fixture-job.js', s)\"";
  const pyHere = "python3 - <<'EOF'\nopen('scripts/fixture-job.js', 'w').write(x)\nEOF";
  for (const c of [py, nd, pyHere]) assert.equal(decide([...bash(c), ...landed()]).decision, 'block', c.slice(0, 30));
});

// BRO-8548: the BRO-8543 worker dispatched rebuild-fast.yml and read the runs through `gh api` (the only gh surface a
// cloud session has) and the gate still listed the file as "not run live". Built from that transcript shape.
test('BRO-8548: a gh api dispatch of the matching workflow plus a gh api read of its run -> allow', () => {
  const dispatch = bash('gh api -X POST repos/thomaspryor/Broadwayscore/actions/workflows/sentry-triage.yml/dispatches -f ref=main', '');
  const jobs = bash('gh api repos/thomaspryor/Broadwayscore/actions/runs/46407379449/jobs --jq ".jobs[].conclusion"', 'success');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...dispatch, ...jobs]).decision, 'allow');
});

test('BRO-8548: a gh api dispatch of a DIFFERENT workflow, or a dispatch with no run read, or before the land, still blocks', () => {
  const other = bash('gh api -X POST repos/o/r/actions/workflows/unrelated.yml/dispatches -f ref=main', '');
  const mine = bash('gh api -X POST repos/o/r/actions/workflows/sentry-triage.yml/dispatches -f ref=main', '');
  const read = bash('gh api repos/o/r/actions/runs/123/jobs', 'success');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...other, ...read]).decision, 'block');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...landed(), ...mine]).decision, 'block');
  assert.equal(decide([...edit('scripts/fixture-job.js'), ...land(), ...mine, ...read]).decision, 'block');
});

test('BRO-8548 review: a GET of /dispatches, an echo of the form, and a rerun/cancel do not count', () => {
  const get = bash('gh api repos/o/r/actions/workflows/sentry-triage.yml/dispatches', '');
  const echo = bash('echo gh api -X POST repos/o/r/actions/workflows/sentry-triage.yml/dispatches repos/o/r/actions/runs/1', '');
  const read = bash('gh api repos/o/r/actions/runs/123/jobs', 'success');
  const rerun = bash('gh api -X POST repos/o/r/actions/runs/123/rerun', '');
  const mine = bash('gh api -X POST repos/o/r/actions/workflows/sentry-triage.yml/dispatches -f ref=main', '');
  const base = [...edit('scripts/fixture-job.js'), ...landed()];
  assert.equal(decide([...base, ...get, ...read]).decision, 'block');
  assert.equal(decide([...base, ...echo]).decision, 'block');
  assert.equal(decide([...base, ...mine, ...rerun]).decision, 'block');
  assert.equal(decide([...base, ...bash('gh api -X POST repos/o/r/actions/workflows/sentry-triage.yml/dispatches -f ref=main', ''), ...bash('gh api repos/o/r/actions/runs/$RUN_ID/jobs', 'success')]).decision, 'allow');
});

// BRO-7330 (BRO-7315 false positive): a python heredoc that edits one file and only MENTIONS another path in a test fixture string.
test('liveEdits: a path that only appears inside a python heredoc fixture string is not an edit', () => {
  const cmd = "python3 - <<'PY'\np='scripts/lib/review-coverage.mjs'\ns=open(p).read()\nopen(p,'w').write(s.replace('a','b'))\nt='''node scripts/fixture-job.js --show=hamilton-2015'''\nPY";
  const edits = liveEdits(bash(cmd), -1, index).map((x) => x.file);
  assert.deepEqual(edits, [], 'fixture-only path must not count as edited');
  const real = "python3 - <<'PY'\np='scripts/fixture-job.js'\nopen(p,'w').write('x')\nPY";
  assert.deepEqual(liveEdits(bash(real), -1, index).map((x) => x.file), ['scripts/fixture-job.js'], 'a real write target still counts');
});

test('liveEdits: mixed live and non-live writes both resolve; ./ paths work; shell-level sed -i counts while a fixture string does not', () => {
  const mixed = "python3 - <<'PY'\nopen('scripts/fixture-job.js','w').write('x')\nopen('data/other.json','w').write('y')\nPY";
  assert.ok(liveEdits(bash(mixed), -1, index).some((x) => x.file === 'scripts/fixture-job.js'), 'live write kept beside a non-live one');
  const dot = "node -e \"require('fs').writeFileSync('./scripts/fixture-job.js','x')\"";
  assert.deepEqual(liveEdits(bash(dot), -1, index).map((x) => x.file), ['scripts/fixture-job.js'], './ prefix resolved');
  const sed = "sed -i 's/a/b/' scripts/fixture-job.js && python3 - <<'PY'\nt='''scripts/lib/review-coverage.mjs'''\nopen('notes.txt','w').write(t)\nPY";
  assert.deepEqual(liveEdits(bash(sed), -1, index).map((x) => x.file), ['scripts/fixture-job.js'], 'sed target counts, fixture string does not');
});

test('liveEdits: a write target the parser cannot read falls back to the broad reading (a missed edit is worse than a spurious one)', () => {
  const dyn = "python3 - <<'PY'\nimport os\nopen(os.path.join('x','f'),'w').write('z')\nPY\nsed -i 's/a/b/' scripts/fixture-job.js";
  assert.ok(liveEdits(bash(dyn), -1, index).some((x) => x.file === 'scripts/fixture-job.js'), 'unreadable target does not hide a named live path');
});

// BRO-7330 review (Codex + Claude reviewers): every write form the parser cannot fully read must give null (broad reading), never a partial list.
test('scriptWriteTargets: unreadable or unusual writes next to a readable one return null, readable ones return targets', () => {
  const nul = [
    "open('/tmp/a','w'); open(os.path.join(d,'scripts/x.js'),'w')",
    "open('/tmp/a','w'); open(f\"scripts/{x}.js\",'w')",
    "open('/tmp/a','w')\nfor f in fs: open(f,'w')",
    "writeFileSync('/tmp/a','x'); writeFileSync(path.join(d,'scripts/x.js'),'y')",
    "open('/tmp/a','w'); shutil.copy('/tmp/a','scripts/x.js')",
    "fs.writeFileSync('/tmp/a','x'); fs.copyFileSync('/tmp/a','scripts/x.js')",
    "open('/tmp/a','w'); subprocess.run(['sed','-i','s/a/b/','scripts/x.js'])",
    "for p in ['scripts/x.js']: open(p,'w'); open('notes.txt','w')",
  ];
  for (const c of nul) assert.equal(scriptWriteTargets(c), null, c);
  assert.deepEqual(scriptWriteTargets("open('scripts/x.js','r+').write('x')"), ['scripts/x.js'], 'r+ is a write');
  assert.deepEqual(scriptWriteTargets("open('scripts/x.js','rb+')"), ['scripts/x.js'], 'rb+ is a write');
  assert.deepEqual(scriptWriteTargets("open('scripts/x.js').read(); open('notes.txt','w').write('x')"), ['notes.txt'], 'a read is not a write');
  assert.equal(scriptWriteTargets("print('hi')"), null);
  assert.deepEqual(scriptWriteTargets("p='scripts/y.js'\nopen(p,'w')"), ['scripts/y.js']);
  assert.deepEqual(scriptWriteTargets("Path('scripts/z.js').write_text('x')"), ['scripts/z.js']);
});
