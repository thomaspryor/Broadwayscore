// BRO-5359: review-coverage.mjs — a /ship-check only counts when its reviewers really ran.
// Run: node --test scripts/lib/review-coverage.test.mjs
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
import { walkTranscript } from './transcript-scan.mjs';
import { evaluateCoverage, evaluateChain, stampReceipt, isSkepticReviewCall, landGateDecision, stopHookDecision, findRuns, findSessionTranscript } from './review-coverage.mjs';
import { checkReviewCoverage } from './land-preflight.mjs';
import { landPushTargets } from './push-command.mjs';

// The fixtures below predate the skeptic reviewer (BRO-7839); keep them judging the two original reviewers.
// The skeptic requirement has its own dated tests at the end of this file.
process.env.REVIEW_COVERAGE_SKEPTIC_FROM = '9999-12-31';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI = path.join(ROOT, 'scripts', 'lib', 'review-coverage.mjs');

let n = 0;
const tool = (name, input) => ({ kind: 'assistant_tool_use', name, input, id: `t${++n}` });
const res = (u, content = 'Findings: no blockers, three suggestions listed below.', isError = false) => ({ kind: 'tool_result', tool_use_id: u.id, content, isError });
const skill = (s = 'ship-check') => tool('Skill', { skill: s });
const agent = (prompt = 'Review this diff for correctness and design problems. '.repeat(8)) => tool('Agent', { subagent_type: 'review-panelist', prompt });
const curl = () => tool('Bash', { command: 'curl -s https://api.openai.com/v1/chat/completions -H "Authorization: Bearer $K" -d @/tmp/x' });
const ev = (...pairs) => pairs.flatMap((u) => [u, res(u)]);
const CLOUD = { CLAUDE_CODE_REMOTE: 'true' };
const text = (t) => ({ kind: 'assistant_text', text: t });
const TESTED = text('\u2501\u2501\u2501 TESTED \u2501\u2501\u2501\nReal data: yes');
const LENSES = text('LENSES:\n1. Pattern: grepped x -> clean\n2. Edges: read y -> empty\n3. User impact: z -> empty\n4. Data: q -> spark\n5. Compounding: w -> empty');
const roadmap = () => tool('mcp__Linear__list_issues', { query: 'fantasy' });
// did-it-work (with its TESTED block) then a fully covered ship-check
const fullChain = () => [...ev(skill('did-it-work')), TESTED, ...ev(skill(), agent(), curl())];

test('no ship-check run: incomplete', () => {
  const c = evaluateCoverage(ev(tool('Bash', { command: 'ls' })));
  assert.equal(c.ran, false);
  assert.equal(c.complete, false);
});

test('skill call alone (the reported failure): incomplete, names both missing reviewers', () => {
  const c = evaluateCoverage(ev(skill()));
  assert.equal(c.ran, true);
  assert.equal(c.complete, false);
  assert.equal(c.missing.length, 2);
});

test('only the external reviewer ran (gpt mini only): still incomplete', () => {
  const c = evaluateCoverage(ev(skill(), curl()));
  assert.equal(c.complete, false);
  assert.match(c.missing[0], /review-panelist/);
});

test('review-panelist plus external reviewer after the skill: complete, with evidence', () => {
  const c = evaluateCoverage(ev(skill(), agent(), curl()));
  assert.equal(c.complete, true);
  assert.match(c.evidence.outputsHash, /^[0-9a-f]{64}$/);
  assert.ok(c.evidence.invocationId);
  assert.equal(c.evidence.checks.length, 2);
});

// BRO-5430: a real ship-check call was not counted because an apostrophe in its heredoc prompt
// paired with a later quote and erased `$(curl`; and a heredoc that only WROTE a curl line counted.
test('apostrophes in heredoc prompts or quoted strings do not hide a real curl; heredoc text is not a call', () => {
  const covered = (command) => evaluateCoverage(ev(skill(), agent(), tool('Bash', { command }))).complete;
  const heredocPrompt = [
    'P=$(mktemp /tmp/p.XXXXXX); {',
    "cat <<'PROMPT_HEAD'",
    "Find what's brittle. It's a review.",
    "And one more apostrophe: don't.",
    'PROMPT_HEAD',
    'git diff origin/main..HEAD',
    '} > $P',
    'RESP=$(curl -s https://api.openai.com/v1/chat/completions -H "Content-Type: application/json" -d "$(jq -n --rawfile u $P \'{model:"m"}\')")',
    'echo "$RESP" | jq -r .choices[0].message.content',
  ].join('\n');
  assert.equal(covered(heredocPrompt), true, 'odd apostrophes in a heredoc prompt');
  assert.equal(covered('X="it\'s"; RESP=$(curl -s "https://api.openai.com/v1/chat/completions" -d "don\'t")'), true, 'apostrophes inside double quotes around curl');
  assert.equal(covered("cat <<'PROMPT_HEAD' > /tmp/p\nwhat's here\nPROMPT_HEAD\ncat /tmp/p | codex exec --sandbox read-only"), true, 'codex exec after a heredoc');
  const writesOnly = "cat > /tmp/probe.mjs <<'EOF'\nconst x = `curl -s https://api.openai.com/v1/chat/completions -d @b`;\nEOF\nnode /tmp/probe.mjs";
  assert.equal(covered(writesOnly), false, 'a curl line inside a heredoc body is data, not a call');
  // Accepted limit (header): a review run by `bash <<EOF` is not counted.
  assert.equal(covered("bash <<'EOF'\ncurl -s https://api.openai.com/v1/chat/completions -d @x\nEOF"), false);
});

test('codex exec counts as the external reviewer; code-review counts as a strong run', () => {
  const codex = tool('Bash', { command: 'cat p | codex exec --sandbox read-only -C "$PWD"' });
  assert.equal(evaluateCoverage(ev(skill('code-review'), agent(), codex)).complete, true);
});

test('reviewers launched BEFORE the skill call do not count', () => {
  assert.equal(evaluateCoverage(ev(agent(), curl(), skill())).complete, false);
});

test('a grep for the host, or a curl that errored, is not a review', () => {
  const grep = tool('Bash', { command: 'grep -rn api.openai.com scripts/' });
  assert.equal(evaluateCoverage(ev(skill(), agent(), grep)).complete, false);
  const [s, a, bad] = [skill(), agent(), curl()];
  assert.equal(evaluateCoverage([s, res(s), a, res(a), bad, res(bad, 'HTTP 401', true)]).complete, false);
});

test('an Agent call that never got a result does not count', () => {
  const a = agent();
  const s = skill();
  assert.equal(evaluateCoverage([s, res(s), a, ...ev(curl())]).complete, false);
});

test('failed Skill call plus reading the command file by hand counts as the run', () => {
  const s = skill();
  const read = tool('Read', { file_path: '/x/.claude/commands/ship-check.md' });
  const events = [s, res(s, 'Unknown skill: ship-check', true), read, res(read), ...ev(agent(), curl())];
  assert.equal(findRuns(events).length, 1);
  assert.equal(evaluateCoverage(events).complete, true);
  assert.equal(findRuns([s, res(s, 'Unknown skill', true)]).length, 0);
});

test('typed slash command counts as a run', () => {
  const typed = { kind: 'user_text', text: '<command-name>/ship-check</command-name>' };
  assert.equal(evaluateCoverage([typed, ...ev(agent(), curl())]).complete, true);
});

test('land gate: allow / skip / block matrix', () => {
  const full = ev(skill(), agent(), curl());
  const thin = ev(skill());
  const base = { command: 'git push origin HEAD:refs/heads/land/x', gatedLines: 200, budget: 30, env: CLOUD };
  assert.equal(landGateDecision({ ...base, events: full }).decision, 'allow');
  assert.equal(landGateDecision({ ...base, events: thin }).decision, 'block');
  assert.match(landGateDecision({ ...base, events: thin }).message, /review-panelist/);
  assert.equal(landGateDecision({ ...base, events: thin, gatedLines: 30 }).decision, 'skip');
  assert.equal(landGateDecision({ ...base, events: null }).decision, 'skip');
  assert.equal(landGateDecision({ ...base, events: thin, env: {} }).decision, 'skip');
  assert.equal(landGateDecision({ ...base, events: thin, env: { ...CLOUD, SHIP_CHECK_LAND_GATE_DISABLE: '1' } }).decision, 'skip');
  assert.equal(landGateDecision({ ...base, events: thin, command: `${base.command} # NO-SHIP-CHECK: reviewers cannot run here` }).decision, 'allow');
  assert.equal(landGateDecision({ ...base, events: thin, command: `${base.command} # NO-SHIP-CHECK: short` }).decision, 'block');
});

test('checkReviewCoverage: blocks a thin review, ignores NO-LAND-PREFLIGHT, passes a full one', () => {
  const cmd = 'git push origin HEAD:refs/heads/land/bro-1-x';
  const targets = landPushTargets(cmd);
  assert.equal(targets.length, 1);
  const stats = { files: [], totalLines: 120 };
  const run = (command, events) => checkReviewCoverage({ command, cwd: ROOT, targets: landPushTargets(command), env: CLOUD, seams: { events, stats, noLog: true } });
  assert.equal(run(cmd, ev(skill())).decision, 'block');
  assert.equal(run(`${cmd} # NO-LAND-PREFLIGHT: rebase is known to conflict here`, ev(skill())).decision, 'block');
  assert.equal(run(cmd, ev(skill(), agent(), curl())).decision, 'allow');
  assert.equal(checkReviewCoverage({ command: cmd, cwd: ROOT, targets, env: {}, seams: { events: ev(skill()), stats, noLog: true } }), null);
});

test('walkTranscript surfaces is_error on tool results', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'boom', is_error: true }, { type: 'tool_result', tool_use_id: 'b', content: 'fine' }] } }) + '\n');
  const [a, b] = walkTranscript(file);
  assert.equal(a.isError, true);
  assert.equal(b.isError, false);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('CLI on a real JSONL transcript: thin run exits 3 and --record refuses; missing file exits 2', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
  const file = path.join(dir, 's.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(
    file,
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', id: 's1', input: { skill: 'ship-check' } }] } }) +
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'Launching skill' }] } }),
  );
  const r = spawnSync('node', [CLI, `--transcript=${file}`, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout).complete, false);
  const rec = spawnSync('node', [CLI, '--record', `--transcript=${file}`], { encoding: 'utf8' });
  assert.equal(rec.status, 3);
  assert.match(rec.stderr, /NOT recording a pass/);
  assert.equal(spawnSync('node', [CLI, `--transcript=${dir}/nope.jsonl`], { encoding: 'utf8' }).status, 2);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('findSessionTranscript locates <home>/.claude/projects/*/<id>.jsonl', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-home-'));
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'p1'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'p1', 'abc.jsonl'), '');
  assert.ok(findSessionTranscript('abc', home).endsWith('p1/abc.jsonl'));
  assert.equal(findSessionTranscript('zzz', home), null);
  assert.equal(findSessionTranscript('', home), null);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('stop hook decision: only a SAFE TO EXIT after an uncovered ship-check blocks', () => {
  const thin = ev(skill());
  const full = fullChain();
  const done = 'All landed.\n\nSAFE TO EXIT';
  const d = (o) => stopHookDecision({ lastMessage: done, events: thin, env: CLOUD, ...o }).decision;
  assert.equal(d({}), 'block');
  assert.equal(d({ events: full }), 'allow');
  assert.equal(d({ lastMessage: 'Working.\n\nNOT SAFE TO EXIT' }), 'allow');
  const dwiThin = [...ev(skill('did-it-work')), TESTED, ...thin]; // chain fine, ship-check reviewers missing
  assert.equal(d({ events: dwiThin }), 'block');
  assert.equal(d({ events: dwiThin, lastMessage: 'No review needed.\nNO-SHIP-CHECK: reviewers cannot run in this container\n\nSAFE TO EXIT' }), 'allow');
  assert.equal(d({ lastMessage: 'NO-SHIP-CHECK: reviewers cannot run in this container\n\nSAFE TO EXIT' }), 'block', 'one bypass must not waive did-it-work');
  assert.equal(d({ lastMessage: 'NO-SHIP-CHECK: short\n\nSAFE TO EXIT' }), 'block');
  assert.equal(d({ events: ev(tool('Bash', { command: 'ls' })) }), 'allow', 'no strong run: verify-edits asks for the review itself');
  // BRO-6020: SAFE TO ARCHIVE is the current claim (legacy SAFE TO EXIT stays an alias); the hold verdicts never block.
  assert.equal(d({ lastMessage: 'All landed.\n\nSAFE TO ARCHIVE — done.' }), 'block');
  assert.equal(d({ lastMessage: 'All landed.\n\n**SAFE TO ARCHIVE** — done.' }), 'block');
  assert.equal(d({ lastMessage: 'All landed.\n\n- SAFE TO ARCHIVE — done.' }), 'block', 'a bullet must not skip the gate');
  assert.equal(d({ lastMessage: 'All landed.\n\n• SAFE TO ARCHIVE — done.' }), 'block');
  assert.equal(d({ lastMessage: 'Working.\n\nKEEP OPEN — CI still running.' }), 'allow');
  assert.equal(d({ lastMessage: 'DECISION NEEDED: x\n\nACTION NEEDED FROM YOU — answer it.' }), 'allow');
  assert.equal(d({ events: null }), 'allow');
  assert.equal(d({ env: {} }), 'allow');
  assert.equal(d({ env: { ...CLOUD, SHIP_CHECK_COVERAGE_DISABLE: '1' } }), 'allow');
});

test('verify-edits.sh (the Stop hook wired in every cloud container) runs the gate: exit 2 for a thin run, 0 for a full one, 3 blocks then lets go', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-stop-'));
  const row = (type, content) => JSON.stringify({ type, message: { content } }) + '\n';
  const use1 = (id, name, input) => row('assistant', [{ type: 'tool_use', name, id, input }]);
  const out1 = (id, c) => row('user', [{ type: 'tool_result', tool_use_id: id, content: c }]);
  const thin = path.join(dir, 'thin.jsonl');
  const full = path.join(dir, 'full.jsonl');
  const base = use1('s1', 'Skill', { skill: 'ship-check' }) + out1('s1', 'ok');
  fs.writeFileSync(thin, base);
  const dwi = use1('d1', 'Skill', { skill: 'did-it-work' }) + out1('d1', 'ok') + row('assistant', [{ type: 'text', text: '\u2501\u2501\u2501 TESTED \u2501\u2501\u2501' }]);
  fs.writeFileSync(full, dwi + base + use1('a1', 'Agent', { subagent_type: 'review-panelist', prompt: 'Review the diff carefully for wedge risks and silent failures. '.repeat(6) }) + out1('a1', 'Findings: nothing blocking in the diff, two warnings.') + use1('b1', 'Bash', { command: 'curl -s https://api.openai.com/v1/chat/completions -d @/tmp/req.json' }) + out1('b1', 'Findings: the gate fails open on a missing transcript, which is fine.'));
  const hook = path.join(ROOT, '.claude', 'hooks', 'verify-edits.sh');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-home-')); // defeats the Mac-master self-skip
  const run = (tr) => spawnSyncStdinFile('bash', [hook], { input: JSON.stringify({ transcript_path: tr, session_id: 'rc-test', last_assistant_message: 'Done.\n\nSAFE TO EXIT' }), encoding: 'utf8', env: { ...process.env, ...CLOUD, HOME: fakeHome, TMPDIR: dir, SHIP_CHECK_COVERAGE_DISABLE: '' } });
  const runs = [run(thin), run(thin), run(thin), run(thin)];
  const codes = runs.map((r) => r.status);
  assert.match(runs[0].stderr, /\[VE:RCOV\]\s*$/, 'a block ends with its countable tag (BRO-7315)');
  assert.deepEqual(codes.slice(0, 3), [2, 2, 2], 'blocks three times');
  assert.match(run(thin).stderr, /^(?:(?!BLOCKED \(BRO-5359\)).)*$/s, 'after its budget the review-coverage gate stops blocking (other verify-edits gates may still speak)');
  assert.doesNotMatch(run(full).stderr, /BRO-5359/, 'a fully covered chain is not blocked by this gate');
  const first = run(thin);
  assert.ok(first.status === 0 || first.status === 2);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(fakeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('verify-edits.sh keeps the review-coverage call (a Mac-master sync must not silently drop it)', () => {
  const src = fs.readFileSync(path.join(ROOT, '.claude', 'hooks', 'verify-edits.sh'), 'utf8');
  assert.match(src, /review-coverage\.mjs" --stop-hook/);
  assert.match(src, /CLAUDE_CODE_REMOTE:-\}" = "true"/);
  const st = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8'));
  assert.ok(st.hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command)).some((c) => c.includes('verify-edits.sh')), 'verify-edits.sh is registered as a Stop hook');
});

test('code-review is trusted: it neither needs the reviewers nor resets an earlier full ship-check', () => {
  assert.equal(evaluateCoverage(ev(skill('code-review'))).complete, true);
  assert.equal(evaluateCoverage(ev(skill(), agent(), curl(), skill('code-review'))).complete, true);
  assert.equal(evaluateCoverage(ev(skill(), skill('code-review'))).complete, true, 'a later code-review covers a thin ship-check');
});

test('cheap fakes do not count as the reviewers', () => {
  const run = (a, b) => evaluateCoverage(ev(skill(), a, b)).complete;
  const echo = tool('Bash', { command: 'echo curl https://api.openai.com/v1/chat/completions -d x' });
  const models = tool('Bash', { command: 'curl -s https://api.openai.com/v1/models' });
  assert.equal(run(agent(), echo), false, 'echo is not a call');
  assert.equal(run(agent(), models), false, 'a models listing is not a review');
  assert.equal(run(agent('say ok'), curl()), false, 'a one-word prompt is not a review');
  const empty = tool('Bash', { command: 'curl -s https://api.openai.com/v1/chat/completions -d @/tmp/x' });
  assert.equal(evaluateCoverage([...ev(skill(), agent()), empty, res(empty, 'null')]).complete, false, 'null response');
  assert.equal(evaluateCoverage([...ev(skill(), agent()), empty, res(empty, '{"error":{"message":"bad key"}}')]).complete, false, 'error payload');
  const multi = tool('Bash', { command: 'echo key; P=$(mktemp)\ncurl -s https://api.openai.com/v1/chat/completions -H "Authorization: Bearer $K" -d "$(jq -n x)" | jq -r .a' });
  assert.equal(run(agent(), multi), true, 'the skill\'s real multi-line command counts');
});

test('stop hook: bold SAFE TO EXIT is matched; the 10-char message bypass is documented behavior', () => {
  const thin = ev(skill());
  assert.equal(stopHookDecision({ lastMessage: 'Done.\n\n**SAFE TO EXIT**', events: thin, env: CLOUD }).decision, 'block');
});

test('finish chain: did-it-work must have run and done something (a command, or its TESTED block)', () => {
  const noDwi = ev(skill(), agent(), curl());
  assert.match(evaluateChain(noDwi).join('|'), /did-it-work was never run/);
  // Hollow: invoked, then straight into the next skill. The ship-check's own curl must not count for it.
  assert.match(evaluateChain([...ev(skill('did-it-work')), ...noDwi]).join('|'), /invoked but ran nothing/);
  assert.match(evaluateChain([...ev(skill('did-it-work')), text('All good, it works.'), ...noDwi]).join('|'), /invoked but ran nothing/, 'prose alone is not a run');
  // BRO-7315: a real command in the did-it-work window passes without the TESTED header (the header check was
  // the second-largest Stop-block source and only ever fired on sessions that had run the skill).
  const ran = tool('Bash', { command: 'node scripts/validate-data.js --show=hamilton-2015' });
  assert.deepEqual(evaluateChain([...ev(skill('did-it-work'), ran), text('It works on three shows.'), ...noDwi]), []);
  assert.match(evaluateChain([...ev(skill('did-it-work')), tool('Read', { file_path: 'x.js' }), ...noDwi]).join('|'), /invoked but ran nothing/, 'reading a file is not running it');
  // Looking, listing and git are not running the thing (ship-check review P1).
  for (const c of ['echo ok', 'git status && git diff --stat', 'ls -la scripts | head -3', 'cd scripts; cat x.js | grep -c foo', 'FOO=1 git log -1', 'sed -n 1,9p x.mjs | cut -c1-80; grep -rl x scripts | sort | uniq | head -3']) {
    assert.match(evaluateChain([...ev(skill('did-it-work'), tool('Bash', { command: c })), ...noDwi]).join('|'), /invoked but ran nothing/, c);
  }
  for (const c of ['cd scripts && node query.js "SELECT 1"', 'FEATURES=x npm run build 2>&1 | tail -5', 'python3 - <<EOF\nprint(1)\nEOF', 'git status; npx playwright test']) {
    assert.deepEqual(evaluateChain([...ev(skill('did-it-work'), tool('Bash', { command: c })), ...noDwi]), [], c);
  }
  // The window closes at the next skill however it starts: typed, or the read-the-skill-file fallback.
  const typedNext = [...ev(skill('did-it-work')), { kind: 'user_text', text: '<command-name>/ship-check</command-name>' }, ...ev(ran, agent(), curl())];
  assert.match(evaluateChain(typedNext).join('|'), /invoked but ran nothing/, 'a command after a typed /ship-check belongs to ship-check');
  const failedShip = skill();
  const fallbackNext = [...ev(skill('did-it-work')), failedShip, res(failedShip, 'Unknown skill: ship-check', true), ...ev(tool('Read', { file_path: '/repo/.claude/commands/ship-check.md' }), ran, agent(), curl())];
  assert.match(evaluateChain(fallbackNext).join('|'), /invoked but ran nothing/, 'a command after the ship-check fallback read belongs to ship-check');
  // did-it-work itself opened through the fallback: the cat of its own file is not the run's command.
  const failedDwi = skill('did-it-work');
  const catDwi = tool('Bash', { command: 'cat .claude/commands/did-it-work.md' });
  assert.match(evaluateChain([failedDwi, res(failedDwi, 'Unknown skill: did-it-work', true), catDwi, res(catDwi), ...noDwi]).join('|'), /invoked but ran nothing/);
  assert.deepEqual(evaluateChain([failedDwi, res(failedDwi, 'Unknown skill: did-it-work', true), catDwi, res(catDwi), ...ev(ran), ...noDwi]), []);
  assert.deepEqual(evaluateChain(fullChain()), []);
  assert.deepEqual(evaluateChain(noDwi, { lastMessage: 'NO-DID-IT-WORK: pure hook revert, nothing to run\n\nSAFE TO EXIT' }), []);
});

test('finish chain: a hollow /what-else (one lens, no board search) is flagged', () => {
  const base = fullChain();
  const hollow = [...base, ...ev(skill('what-else')), text('LENSES:\n1. Pattern: found cousins')];
  const p = evaluateChain(hollow).join('|');
  assert.match(p, /never searched the Linear board/);
  // BRO-7315: the shape of the printed lens list is not policed any more (16 of 75 sampled Stop blocks,
  // every one on a session that had run /what-else). The board search is the substance check that stays.
  assert.doesNotMatch(p, /lens lines/);
  assert.deepEqual(evaluateChain([...base, ...ev(skill('what-else')), roadmap(), res(roadmap()), text('Checked five angles, one card filed.')]), []);
  const good = [...base, ...ev(skill('what-else')), roadmap(), res(roadmap()), LENSES];
  const early = [...base, roadmap(), res(roadmap()), ...ev(skill('what-else')), LENSES];
  assert.match(evaluateChain(early).join('|'), /never searched the Linear board/, 'a search before /what-else started does not count');
  const cardLookup = [...base, ...ev(skill('what-else')), LENSES, tool('Bash', { command: 'node scripts/linear-brain.js get BRO-1' }), tool('mcp__Linear__get_issue', { id: 'BRO-1' })];
  assert.match(evaluateChain(cardLookup).join('|'), /never searched the Linear board/, 'fetching one card is not a board search');
  assert.deepEqual(evaluateChain(good), []);
  const viaCli = [...base, ...ev(skill('what-else')), LENSES, tool('Bash', { command: 'node scripts/linear-brain.js find "fantasy"' })];
  assert.deepEqual(evaluateChain(viaCli), [], 'the linear-brain.js find form of the board search (Mac) counts too');
  const oldRoadmap = [...base, ...ev(skill('what-else')), LENSES, tool('mcp__github__issue_read', { method: 'get', owner: 'thomaspryor', repo: 'broadway-scorecard-data', issue_number: 1 }), tool('Bash', { command: 'gh issue view 1 --repo thomaspryor/broadway-scorecard-data --json body' })];
  assert.match(evaluateChain(oldRoadmap).join('|'), /never searched the Linear board/, 'the retired GitHub roadmap read no longer counts');
});

test('finish chain: a Linear close-out posted before the last landing is flagged', () => {
  const done = tool('Bash', { command: 'node scripts/linear-brain.js update BRO-1 --state Done --comment x' });
  const land = tool('Bash', { command: 'git push origin HEAD:refs/heads/land/bro-1-x' });
  const base = fullChain();
  assert.match(evaluateChain([...base, done, res(done), land, res(land)]).join('|'), /close-out was posted before the last landing/);
  assert.deepEqual(evaluateChain([...base, land, res(land), done, res(done)]), []);
  assert.deepEqual(evaluateChain([...base, done, res(done), land, res(land)], { lastMessage: 'NO-WRAP-UP: closed by hand after the landing\n\nSAFE TO EXIT' }), []);
});

// RULE21 (BRO-7626): quoted prose can span lines; flags still belong to one command.
test('finish chain: multiline Linear close-outs count in either flag order (BRO-7626)', () => {
  const comment = `"$(cat <<'EOF'\nOutcome: both changes landed.\nIt's verified.\nEOF\n)"`;
  const commands = [
    `node scripts/linear-brain.js update BRO-7621 --comment ${comment} --state Done`,
    `node scripts/linear-brain.js update BRO-7623 --state="Done" --comment ${comment}`,
    `node scripts/linear-session.js report --summary ${comment} --issue=BRO-7626 --status 'done'`,
    `node scripts/linear-session.js report --status=done --summary ${comment} --issue=BRO-7626`,
    'node scripts/linear-brain.js update BRO-7621 --comment "first line\nsecond line" --state=Done',
    'node scripts/linear-brain.js update BRO-7621 \\\n--comment checked \\\n--state Done',
    `bash -c 'node scripts/linear-brain.js update BRO-7621 --state Done'`,
    `bash -e -c 'node scripts/linear-brain.js update BRO-7621 --state Done'`,
    'if true; then node scripts/linear-brain.js update BRO-7621 --state Done; fi',
    'for x in a; do node scripts/linear-brain.js update BRO-7621 --state Done; done',
    '{ node scripts/linear-brain.js update BRO-7621 --state Done; }',
    'env MODE=test timeout 30 node --no-warnings scripts/linear-brain.js update BRO-7621 --state Done',
  ];
  for (const command of commands) {
    const done = tool('Bash', { command });
    const early = tool('Bash', { command: 'node scripts/linear-brain.js update BRO-7621 --state Done' });
    const land = tool('Bash', { command: 'git push origin HEAD:refs/heads/land/bro-7621' });
    const beforeLand = [...fullChain(), ...ev(done, land)];
    assert.match(evaluateChain(beforeLand).join('|'), /close-out was posted before/, command);
    const afterLand = [...fullChain(), ...ev(early, land, done)];
    assert.deepEqual(evaluateChain(afterLand), [], command);
    assert.equal(stopHookDecision({ events: afterLand, lastMessage: 'SAFE TO ARCHIVE', env: CLOUD }).decision, 'allow', command);
  }
});

test('finish chain: only an actual Done flag on the Linear command closes it (BRO-7626)', () => {
  const base = [...fullChain(), ...ev(
    tool('Bash', { command: 'node scripts/linear-brain.js update BRO-7621 --state Done' }),
    tool('Bash', { command: 'git push origin HEAD:refs/heads/land/bro-7621' }),
  )];
  const commands = [
    `node scripts/linear-brain.js update BRO-7621 --comment "Example: --state Done"`,
    // blocked, not paused: a paused report after the landing is itself a close-out (BRO-8072)
    `node scripts/linear-session.js report --status=blocked --summary "Example: --status done"`,
    `node scripts/linear-brain.js update BRO-7621 --comment "$(cat <<'EOF'\nExample: --state Done\nEOF\n)"`,
    `cat <<'EOF'\nnode scripts/linear-brain.js update BRO-7621 --state Done\nEOF`,
    'echo node scripts/linear-brain.js update BRO-7621 --state Done',
    '# node scripts/linear-brain.js update BRO-7621 --state Done',
    'node scripts/linear-brain.js update BRO-7621 --comment checked; echo --state Done',
    'node scripts/linear-session.js report --summary checked\necho --status done',
    'node scripts/linear-brain.js update BRO-7621 --state DoneLater',
    'node scripts/linear-brain.js update BRO-7621 --state Done --state "In Progress"',
    `node -e 'console.log("node scripts/linear-brain.js update BRO-7621 --state Done")'`,
    'node --check scripts/linear-brain.js update BRO-7621 --state Done',
    `bash -n -c 'node scripts/linear-brain.js update BRO-7621 --state Done'`,
  ];
  for (const command of commands) {
    assert.match(evaluateChain([...base, ...ev(tool('Bash', { command }))]).join('|'), /close-out was posted before/, command);
  }
});

test('stop hook: a TESTED block that only exists in the closing message (not yet flushed) counts', () => {
  const base = [...ev(skill('did-it-work')), ...ev(skill(), agent(), curl()), ...ev(skill('what-else')), roadmap(), res(roadmap())];
  const closing = '\u2501\u2501\u2501 TESTED \u2501\u2501\u2501\n```\nLENSES:\n1. a: b\n2. a: b\n3. a: b\n4. a: b\n5. a: b\n```\n\nSAFE TO EXIT';
  assert.equal(stopHookDecision({ lastMessage: closing, events: base, env: CLOUD }).decision, 'allow');
  assert.equal(stopHookDecision({ lastMessage: 'Done.\n\nSAFE TO EXIT', events: base, env: CLOUD }).decision, 'block');
});

test('general-purpose reviewer accepted when it has a real review prompt; a build is required only for src/ diffs', () => {
  const gp = tool('Agent', { subagent_type: 'general-purpose', prompt: 'Please review this diff for bugs and design problems in the changed files. '.repeat(5) });
  assert.equal(evaluateCoverage(ev(skill(), gp, curl())).complete, true);
  const chatty = tool('Agent', { subagent_type: 'general-purpose', prompt: 'Tell me a long story about theatre. '.repeat(10) });
  assert.equal(evaluateCoverage(ev(skill(), chatty, curl())).complete, false, 'a long prompt that is not a review does not count');
  const build = tool('Bash', { command: 'NEXT_PUBLIC_FEATURES=criticPages npm run build 2>&1 | tail -30' });
  const full = ev(skill(), agent(), curl());
  assert.equal(evaluateCoverage(full, { requireBuild: true }).complete, false);
  assert.match(evaluateCoverage(full, { requireBuild: true }).missing[0], /npm run build/);
  assert.equal(evaluateCoverage([...full, ...ev(build)], { requireBuild: true }).complete, true);
  assert.equal(evaluateCoverage([...full, ...ev(tool('Bash', { command: 'echo npm run build' }))], { requireBuild: true }).complete, false);
  const gate = { command: 'git push origin HEAD:refs/heads/land/x', gatedLines: 90, env: CLOUD, events: full };
  assert.equal(landGateDecision({ ...gate, touchesSrc: false }).decision, 'allow');
  assert.equal(landGateDecision({ ...gate, touchesSrc: true }).decision, 'block');
});

test('review-ship-check ship-check findings: any lens list shape passes once the board was searched; TESTED header variants', () => {
  const base = fullChain();
  const withLenses = (t) => [...base, ...ev(skill('what-else')), roadmap(), res(roadmap()), text(t)];
  const five = ['1. a: b', '2. a: b', '3. a: b', '4. a: b', '5. a: b'];
  assert.deepEqual(evaluateChain(withLenses(`LENSES:\n${five.join('\n')}`)), []);
  assert.deepEqual(evaluateChain(withLenses(`**LENSES:**\n${five.map((l) => l.replace('. ', ') ')).join('\n')}`)), [], '1) numbering');
  assert.deepEqual(evaluateChain(withLenses(`I will print the LENSES: block now.\n\nLENSES:\n${five.map((l) => `**${l.slice(0, 2)}**${l.slice(2)}`).join('\n')}`)), [], 'earlier mention + bold numbers');
  assert.deepEqual(evaluateChain(withLenses('LENSES:\n1. a: b\n\nOther notes:\n- one\n- two\n- three\n- four\n\nSummary:\n2. x\n3. y\n4. z\n5. w')), [], 'the lens list format is not policed (BRO-7315)');
  assert.deepEqual(evaluateChain(withLenses('LENSES:\n1. a: b\n   wrapped line one\n   wrapped line two\n2. a: b\n3. a: b\n   wrapped\n4. a: b\n5. a: b')), [], 'wrapped items count');
  for (const g of ['\u2550\u2550\u2550 TESTED \u2550\u2550\u2550', '\u2500\u2500 TESTED', '**TESTED**', '## TESTED', 'TESTED:']) {
    assert.deepEqual(evaluateChain([...ev(skill('did-it-work')), text(g), ...ev(skill(), agent(), curl())]), [], g);
  }
});

test('review-ship-check findings: preview is not a review, pushes that delete land refs are not landings, fallbacks count', () => {
  const preview = tool('Agent', { subagent_type: 'general-purpose', prompt: 'Take a screenshot of the local preview page and describe the layout in detail. '.repeat(4) });
  assert.equal(evaluateCoverage(ev(skill(), preview, curl())).complete, false);
  const done = tool('Bash', { command: 'node scripts/linear-brain.js update BRO-1 --state=Done' });
  const land = tool('Bash', { command: 'git push origin HEAD:refs/heads/land/bro-1-x' });
  const del = tool('Bash', { command: 'git push origin --delete land/bro-1-x' });
  assert.deepEqual(evaluateChain([...fullChain(), land, res(land), done, res(done), del, res(del)]), [], 'cleanup after the close-out');
  // did-it-work failing with Unknown skill, then read by hand
  const s = skill('did-it-work');
  const read = tool('Read', { file_path: '/x/.claude/commands/did-it-work.md' });
  const events = [s, res(s, 'Unknown skill: did-it-work', true), read, res(read), TESTED, ...ev(skill(), agent(), curl())];
  assert.deepEqual(evaluateChain(events), []);
});

test('review-ship-check findings: build recognition, code-review-only sessions, counter reset on a completed chain', () => {
  const full = ev(skill(), agent(), curl());
  for (const c of ['timeout 900 npm run build', 'time npm run build 2>&1 | tail -5', 'bash -c "cd x && npm run build"', 'NEXT_PUBLIC_A=1 npx next build']) {
    assert.equal(evaluateCoverage([...ev(tool('Bash', { command: c })), ...full], { requireBuild: true }).complete, true, `${c} (a build before the skill call counts)`);
  }
  const cr = ev(skill('code-review'));
  assert.equal(stopHookDecision({ lastMessage: 'Reviewed.\n\nSAFE TO EXIT', events: cr, env: CLOUD }).decision, 'allow', 'pure code-review is not held to the ship-check chain');
  const src = { files: [{ path: 'src/lib/x.ts', added: 40, deleted: 0 }], totalLines: 40 };
  const cmd = 'git push origin HEAD:refs/heads/land/bro-1-x';
  const res1 = checkReviewCoverage({ command: cmd, cwd: ROOT, targets: landPushTargets(cmd), env: CLOUD, seams: { events: full, stats: src, noLog: true } });
  assert.equal(res1.decision, 'block', 'src diff without a build is blocked through checkReviewCoverage');
  assert.match(res1.message, /npm run build/);
  assert.equal(checkReviewCoverage({ command: cmd, cwd: ROOT, targets: landPushTargets(cmd), env: CLOUD, seams: { events: [...full, ...ev(tool('Bash', { command: 'npm run build' }))], stats: src, noLog: true } }).decision, 'allow');
});

test('a push chained after a commit in the same command is still judged (it used to be skipped)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-chain-'));
  const sh = (cwd, c) => spawnSync('bash', ['-c', c], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const noMaint = 'git config gc.auto 0 && git config gc.autoDetach false && git config maintenance.auto false';
  sh(dir, `git init -q --bare -b main origin.git && (cd origin.git && ${noMaint} && git config receive.autogc false) && git clone -q origin.git work 2>/dev/null; cd work && ${noMaint} && git checkout -q -B main && mkdir -p scripts/lib && echo base > scripts/lib/base.mjs && git add -A && git commit -q -m base && git push -q origin main`);
  const work = path.join(dir, 'work');
  const cmd = 'git add -A && git commit -q -m x && git push origin HEAD:refs/heads/land/bro-1-x';
  const run = (events) => checkReviewCoverage({ command: cmd, cwd: work, targets: landPushTargets(cmd), env: CLOUD, seams: { events, noLog: true } });
  assert.equal(landPushTargets(cmd)[0].push.headMovedBefore, true);
  fs.writeFileSync(path.join(work, 'scripts', 'lib', 'small.mjs'), '// tiny\n'.repeat(5));
  assert.equal(run(ev(skill())).decision, 'skip', '5 untracked lines are under the budget');
  fs.writeFileSync(path.join(work, 'scripts', 'lib', 'big.mjs'), '// a line\n'.repeat(60));
  assert.equal(run(ev(skill())).decision, 'block', 'a chained commit-and-push of 60 new lines with a hollow review is blocked');
  assert.equal(run(ev(skill(), agent(), curl())).decision, 'allow');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('close-out ordering only counts landings that really ran, and only a real Done', () => {
  const base = fullChain();
  const done = tool('Bash', { command: 'node scripts/linear-brain.js update BRO-1 --state Done --comment x' });
  const mk = (cmd) => tool('Bash', { command: cmd });
  const problem = (events) => evaluateChain(events).join('|');
  const landCmd = 'git push origin HEAD:refs/heads/land/bro-1-x';
  // a dry run, a blocked push (error result) and a push with no result are not landings
  const dry = mk(`${landCmd} --dry-run`);
  assert.deepEqual(evaluateChain([...base, ...ev(done), ...ev(dry)]), [], 'dry run');
  const blocked = mk(landCmd);
  assert.deepEqual(evaluateChain([...base, ...ev(done), blocked, res(blocked, 'LAND BLOCKED', true)]), [], 'blocked by a hook');
  assert.deepEqual(evaluateChain([...base, ...ev(done), mk(landCmd)]), [], 'never got a result');
  // a real landing after the close-out is flagged, even when piped through `tail -n 20`
  const piped = mk(`${landCmd} 2>&1 | tail -n 20`);
  assert.match(problem([...base, ...ev(done), ...ev(piped)]), /close-out was posted before the last landing/, 'tail -n must not read as a dry run');
  assert.match(problem([...base, ...ev(done), ...ev(mk(`git commit -n -q -m x && ${landCmd}`))]), /close-out was posted before/, 'commit -n is not push -n');
  // only a real Done is a close-out: paused, blocked and in-review reports are not
  for (const st of ['paused', 'blocked', 'in-review']) {
    const rep = mk(`node scripts/linear-session.js report --status=${st} --issue=BRO-1`);
    assert.deepEqual(evaluateChain([...base, ...ev(rep), ...ev(mk(landCmd))]), [], `--status=${st}`);
  }
  const doneRep = mk('node scripts/linear-session.js report --status=done --issue=BRO-1');
  assert.match(problem([...base, ...ev(doneRep), ...ev(mk(landCmd))]), /close-out was posted before/, '--status=done counts');
});

test('BRO-8072: a paused report that really posted after the last landing is the close-out', () => {
  const base = fullChain();
  const mk = (cmd) => tool('Bash', { command: cmd });
  const done = mk('node scripts/linear-brain.js update BRO-1 --state Done --comment x');
  const land = mk('git push origin HEAD:refs/heads/land/bro-2-x');
  const pausedCmd = 'node scripts/linear-session.js report --issue=BRO-2 --status=paused --summary="RECHECK-AFTER: 2026-11-25"';
  // what a report prints once its comment exists (linear-session.js): the issue marker, then the JSON line
  const POSTED = '__LINEAR_ISSUE_ID__=7d284139-97dd-4c5d-b080-53e7b7389cc3\n{"identifier":"BRO-2","status":"paused","stateName":"Paused"}';
  const ok = (cmd = pausedCmd, out = POSTED, isError = false) => { const u = mk(cmd); return [u, res(u, out, isError)]; };
  const flagged = (events, why) => assert.match(evaluateChain([...base, ...ev(done), ...events]).join('|'), /close-out was posted before the last landing/, why);
  // card 1 Done, then card 2 lands and is paused after the landing: clean
  assert.deepEqual(evaluateChain([...base, ...ev(done, land), ...ok()]), [], 'paused after the landing');
  assert.deepEqual(evaluateChain([...base, ...ev(done, land), ...ok(`${pausedCmd} 2>&1 | tail -3`)]), [], 'the marker survives a pipe');
  // the same report posted before the landing does not cover it
  flagged([...ok(), ...ev(land)], 'paused before the landing');
  flagged(ok(`${pausedCmd}; git push origin HEAD:refs/heads/land/bro-2-x`), 'report and push in one call: the landing is not verified yet');
  // nothing posted: refused, refused behind a pipe that hides the refusal line, errored, no marker, no result
  flagged([...ev(land), ...ok(pausedCmd, '\u274c REFUSED (hidden-owner-question): nothing was posted.', true)], 'refused');
  flagged([...ev(land), ...ok(`${pausedCmd} 2>&1 | tail -3`, 'reads as a question for the owner.\nSay what blocks it instead.')], 'refusal hidden by a pipe');
  flagged([...ev(land), ...ok(pausedCmd, `${POSTED}\nLinear HTTP 500`, true)], 'comment posted but the call failed');
  flagged([...ev(land), ...ev(mk(pausedCmd))], 'no marker in the output');
  flagged([...ev(land), mk(pausedCmd)], 'no result');
  // a posted report whose preview echoes the word REFUSED still counts
  assert.deepEqual(evaluateChain([...base, ...ev(done, land), ...ok(pausedCmd, `the nightly recheck is set to run: grep -c REFUSED log\n${POSTED}`)]), [], 'REFUSED in an echoed command');
  // blocked and in-review reports are still not close-outs, and a later landing reopens the question
  for (const st of ['blocked', 'in-review']) flagged([...ev(land), ...ok(pausedCmd.replace('paused', st))], st);
  flagged([...ev(land), ...ok(), ...ev(mk('git push origin HEAD:refs/heads/land/bro-2-y'))], 'landing after the paused report');
});

test('what-else: any Linear list_issues tool name reads the board (lens list shape is not checked)', () => {
  const five = ['1. a: b', '2. a: b', '3. a: b', '4. a: b', '5. a: b'].join('\n');
  const rm = (name) => tool(name, { query: 'fantasy' });
  const run = (t, road) => evaluateChain([...fullChain(), ...ev(skill('what-else')), ...ev(road), text(t)]);
  assert.deepEqual(run(`LENSES:\n${five}\n\nLENSES: done, summary below`, rm('mcp__Linear__list_issues')), []);
  assert.deepEqual(run(`LENSES:\n${five}`, rm('mcp__claude_ai_Linear__list_issues')), [], 'prefix differs per container');
  assert.match(run(`LENSES:\n${five}`, tool('mcp__Linear__save_comment', {})).join('|'), /never searched the Linear board/);
  const uuid = '3307c749-7318-4776-9b30-f07de4a6352f';
  assert.deepEqual(run(`LENSES:\n${five}`, rm(`mcp__${uuid}__list_issues`)), [], 'cloud Linear connector uses a UUID tool name (BRO-6030)');
  assert.match(run(`LENSES:\n${five}`, rm('mcp__github__list_issues')).join('|'), /never searched the Linear board/, 'GitHub list_issues is not the board');
  assert.match(run(`LENSES:\n${five}`, rm(`mcp__${uuid}__save_comment`)).join('|'), /never searched the Linear board/);
});

test('what-else: a linear-brain find / linear-next list inside a shell loop or group reads the board (BRO-6030)', () => {
  const five = ['1. a: b', '2. a: b', '3. a: b', '4. a: b', '5. a: b'].join('\n');
  const sh = (command) => tool('Bash', { command });
  const run = (road) => evaluateChain([...fullChain(), ...ev(skill('what-else')), ...ev(road), text(`LENSES:\n${five}`)]);
  for (const c of ['for k in a b; do node scripts/linear-brain.js find "$k"; done', 'if true; then node scripts/linear-next.js --list; fi', '(node scripts/linear-brain.js find x)', 'node scripts/linear-brain.js find x']) {
    assert.deepEqual(run(sh(c)), [], c);
  }
  for (const c of ['{ node scripts/linear-brain.js find x; }', 'if a; then :; else node scripts/linear-brain.js find x; fi']) assert.deepEqual(run(sh(c)), [], c);
  const fake = ['echo node scripts/linear-brain.js find x', 'node scripts/linear-brain.js get BRO-1', 'echo "do node scripts/linear-brain.js find x"', "echo 'then node scripts/linear-next.js --list'",
    'echo "(node scripts/linear-brain.js find x)"', 'echo {node scripts/linear-brain.js find x}', '# do node scripts/linear-brain.js find x', 'cat <<EOF\nnode scripts/linear-brain.js find x\nEOF',
    'git commit -m "fix\nnode scripts/linear-brain.js find x"', 'echo do-linear-brain.js find x'];
  for (const c of fake) {
    assert.match(run(sh(c)).join('|'), /never searched the Linear board/, c);
  }
});


test('pendingGatedStats sizes a chained push like an unchained one: against the merge base, tracked edits included', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-pend-'));
  const sh = (cwd, c) => spawnSync('bash', ['-c', c], { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  const noMaint = 'git config gc.auto 0 && git config gc.autoDetach false && git config maintenance.auto false';
  const publish = ['git', 'push', '-q', 'origin', 'main'].join(' ');
  sh(dir, `git init -q --bare -b main origin.git && (cd origin.git && ${noMaint} && git config receive.autogc false) && git clone -q origin.git work 2>/dev/null; cd work && ${noMaint} && git checkout -q -B main && mkdir -p scripts/lib && seq 1 40 > scripts/lib/tracked.mjs && git add -A && git commit -q -m base && ${publish}; cd .. && git clone -q origin.git other 2>/dev/null; true`);
  const work = path.join(dir, 'work');
  const other = path.join(dir, 'other');
  // another session lands 100 lines on main AFTER this branch point, so the branch is now behind main
  sh(other, `${noMaint} && git checkout -q -B main origin/main 2>/dev/null; seq 1 100 > scripts/lib/landed-by-someone-else.mjs && git add -A && git commit -q -m other && ${publish}`);
  sh(work, 'git fetch -q origin');
  const cmd = 'git add -A && git commit -q -m x && git push origin HEAD:refs/heads/land/bro-1-x';
  const run = (events) => checkReviewCoverage({ command: cmd, cwd: work, targets: landPushTargets(cmd), env: CLOUD, seams: { events, noLog: true } });
  // a one-line tracked edit (2 changed lines): the 100 lines main gained while we were behind must NOT be charged to this push
  fs.writeFileSync(path.join(work, 'scripts', 'lib', 'tracked.mjs'), ['changed', ...Array.from({ length: 39 }, (_, i) => String(i + 2))].join('\n') + '\n');
  assert.equal(run(ev(skill())).decision, 'skip', 'a small edit on a branch behind main stays under the budget');
  fs.writeFileSync(path.join(work, 'scripts', 'lib', 'tracked.mjs'), Array.from({ length: 80 }, (_, i) => `// line ${i}`).join('\n') + '\n');
  assert.equal(run(ev(skill())).decision, 'block', 'a large tracked edit is counted');
  assert.equal(run(ev(skill(), agent(), curl())).decision, 'allow');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// BRO-7295: a compaction summary or re-injected skill text quotes <command-name>/ship-check</command-name>.
// That is not a typed run, and must not reset the window the reviewers are counted in.
test('findRuns ignores synthetic user_text that quotes a ship-check command wrapper', () => {
  const sk = skill();
  const a = agent();
  const c = curl();
  const events = [
    sk, res(sk), a, res(a), c, res(c),
    { kind: 'user_text', text: 'This session is being continued... <command-name>/ship-check</command-name>', synthetic: true },
  ];
  assert.equal(findRuns(events).length, 1);
  assert.equal(evaluateCoverage(events).complete, true);
  // The same text from the owner (not synthetic) is a typed run and does reset the window.
  const typed = [...events.slice(0, -1), { kind: 'user_text', text: '<command-name>/ship-check</command-name>', synthetic: false }];
  assert.equal(findRuns(typed).length, 2);
  assert.equal(evaluateCoverage(typed).complete, false);
});

// BRO-7714: a wrapper (timeout, perl alarm, env, nice) before codex/curl still runs it.
test('codex exec / curl behind a timeout, perl-alarm, env or nice wrapper counts; wrapper text alone does not', () => {
  const covered = (command) => evaluateCoverage(ev(skill(), agent(), tool('Bash', { command }))).complete;
  const CURL = 'curl -s https://api.openai.com/v1/chat/completions -d @/tmp/x';
  for (const c of [
    'cat p | timeout 600 codex exec --sandbox read-only',
    'cat p | gtimeout -k 5 600 codex exec --sandbox read-only',
    "cat p | perl -e 'alarm shift; exec @ARGV' 600 codex exec --sandbox read-only",
    'cat p | env FOO=1 nice -n 5 codex exec -',
    `timeout 120 ${CURL}`,
    `R=$(perl -e 'alarm shift; exec @ARGV' 90 ${CURL})`,
  ]) assert.equal(covered(c), true, c);
  for (const c of [
    'echo timeout 600 codex exec',
    'grep -n "timeout 600 codex exec" notes.md',
    'timeout 600 echo codex exec',
    'timeout 120 curl -s https://api.openai.com/v1/models',
  ]) assert.equal(covered(c), false, c);
});

// ---------------------------------------------------------------- BRO-7839: skeptic reviewer + automatic receipt
const skepticCall = (cmd = 'node scripts/lib/skeptic-review-stop.mjs --ship-check') => tool('Bash', { command: cmd });
const withFrom = (from, fn) => { const prev = process.env.REVIEW_COVERAGE_SKEPTIC_FROM; process.env.REVIEW_COVERAGE_SKEPTIC_FROM = from; try { return fn(); } finally { process.env.REVIEW_COVERAGE_SKEPTIC_FROM = prev; } };

test('skeptic reviewer: advisory before the required date, missing after, counted only with its verdict line', () => {
  const two = ev(skill(), agent(), curl());
  const before = withFrom('2026-11-25', () => evaluateCoverage(two, { now: new Date('2026-11-20T00:00:00Z') }));
  assert.equal(before.complete, true);
  assert.equal(before.advisory.length, 1);
  const after = withFrom('2026-11-25', () => evaluateCoverage(two, { now: new Date('2026-11-25T00:00:00Z') }));
  assert.equal(after.complete, false);
  assert.match(after.missing.join('\n'), /skeptic/);
  const s = skepticCall();
  const good = [...two, s, res(s, 'SKEPTIC REVIEW: 2 material gap(s)\n1. x\n   check: y')];
  const ok = withFrom('2026-11-25', () => evaluateCoverage(good, { now: new Date('2026-11-26T00:00:00Z') }));
  assert.equal(ok.complete, true);
  assert.deepEqual(ok.evidence.checks, ['claude-subagent-review x1', 'external-review x1', 'skeptic-review x1']);
  const noVerdict = [...two, s, res(s, 'node: cannot find module skeptic-review-stop.mjs, nothing ran here')];
  assert.equal(withFrom('2026-11-25', () => evaluateCoverage(noVerdict, { now: new Date('2026-11-26T00:00:00Z') })).complete, false);
});

test('skeptic reviewer: command detection', () => {
  assert.equal(isSkepticReviewCall('node scripts/lib/skeptic-review-stop.mjs --ship-check'), true);
  assert.equal(isSkepticReviewCall('cd x && timeout 90 node /a/scripts/lib/skeptic-review-stop.mjs --ship-check 2>&1 | tail -40'), true);
  assert.equal(isSkepticReviewCall('echo node scripts/lib/skeptic-review-stop.mjs --ship-check'), false);
  assert.equal(isSkepticReviewCall('grep -n ship-check scripts/lib/skeptic-review-stop.mjs'), false);
  assert.equal(isSkepticReviewCall('node scripts/lib/skeptic-review-stop.mjs --digest'), false);
  assert.equal(isSkepticReviewCall('node /tmp/skeptic-review-stop.mjs --ship-check'), false, 'a stand-in script elsewhere does not count');
  assert.equal(isSkepticReviewCall('node scripts/lib/skeptic-review-stop.mjs --transcript=/x/y.jsonl --ship-check'), true, 'flags before --ship-check');
});

test('stampReceipt: amends only the message, once, never a commit already on main', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-'));
  const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a'), '1'); g('add', 'a'); g('commit', '-qm', 'base');
  g('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const evidence = { outputsHash: 'a'.repeat(64), invocationId: 'toolu_1', checks: [] };
  assert.equal(stampReceipt({ cwd: dir, evidence }).stamped, false, 'HEAD on origin/main is never amended');
  fs.writeFileSync(path.join(dir, 'a'), '2'); g('add', 'a'); g('commit', '-qm', 'work');
  fs.writeFileSync(path.join(dir, 'b'), 'staged'); g('add', 'b');
  const r = stampReceipt({ cwd: dir, evidence });
  assert.equal(r.stamped, true, r.reason);
  const msg = g('log', '-1', '--format=%B').stdout;
  assert.match(msg, /^work\n\nReview-Receipt: v1 a{64} toolu_1$/m);
  assert.equal(g('show', '--name-only', '--format=', 'HEAD').stdout.trim(), 'a', 'the staged file stays out of the amended commit');
  assert.equal(stampReceipt({ cwd: dir, evidence }).reason, 'HEAD already carries a receipt');
  assert.match(stampReceipt({ cwd: dir, evidence, env: { REVIEW_RECEIPT_STAMP: '0' } }).reason, /opt-out/, 'opt-out never touches git');
  assert.equal(stampReceipt({ cwd: dir, evidence: null }).stamped, false);
  g('rm', '-q', '--cached', 'b');
  g('commit', '-q', '--allow-empty', '-m', 'empty');
  assert.equal(stampReceipt({ cwd: dir, evidence }).stamped, true, 'an empty HEAD commit (merge-only or marker commit) still takes the trailer');
  g('commit', '-q', '--allow-empty', '-m', 'pushed');
  g('update-ref', 'refs/remotes/origin/claude/x', 'HEAD');
  const pushed = stampReceipt({ cwd: dir, evidence });
  assert.equal(pushed.stamped, false, 'a commit a remote branch already holds is never rewritten');
  assert.match(pushed.reason, /already pushed \(origin\/claude\/x\)/);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('BRO-10486: the receipt amend also saves the session spend rows; any trouble leaves the plain receipt and the file as it was', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'receipt-spend-'));
  const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  const LEDGER = 'data/audit/llm-session-usage.jsonl';
  const file = path.join(dir, LEDGER);
  const read = () => fs.readFileSync(file, 'utf8');
  const evidence = { outputsHash: 'a'.repeat(64), invocationId: 'toolu_1', checks: [] };
  const commit = (m) => { fs.appendFileSync(path.join(dir, 'a'), m); g('add', 'a'); g('commit', '-qm', m); };
  const commit2 = () => { fs.writeFileSync(path.join(dir, 'c'), 'side'); g('add', 'c'); g('commit', '-qm', 'side'); };
  const inHead = () => g('show', '--name-only', '--format=', 'HEAD').stdout.trim().split('\n').sort();
  const fold = (row) => ({ to }) => { fs.appendFileSync(to, row); return 1; };
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'r0\n'); fs.writeFileSync(path.join(dir, 'a'), ''); fs.mkdirSync(path.join(dir, 'sub'));
  g('add', '-A'); g('commit', '-qm', 'base'); g('update-ref', 'refs/remotes/origin/main', 'HEAD');

  commit('one'); fs.writeFileSync(path.join(dir, 'b'), 'staged'); g('add', 'b');
  const ok = stampReceipt({ cwd: path.join(dir, 'sub'), evidence, fold: fold('r1\n') });
  assert.equal(ok.stamped, true, ok.reason);
  assert.equal(ok.spendRows, 1);
  assert.deepEqual(inHead(), ['a', LEDGER], 'the rows ride in the same commit, the staged file does not');
  assert.equal(g('show', `HEAD:${LEDGER}`).stdout, 'r0\nr1\n');

  commit('two');
  const threw = stampReceipt({ cwd: dir, evidence, fold: ({ to }) => { fs.appendFileSync(to, 'half'); throw new Error('disk'); } });
  assert.equal(threw.stamped, true, 'a failed fold never costs the receipt');
  assert.equal(threw.spendRows, 0);
  assert.equal(read(), 'r0\nr1\n', 'the file is put back');

  commit('three');
  let first = true;
  const refuse = (cmd, args, o) => { if (args[0] === 'commit' && args.includes('--') && first) { first = false; throw new Error('amend refused'); } return execFileSync(cmd, args, o); };
  const plain = stampReceipt({ cwd: dir, evidence, fold: fold('r2\n'), run: refuse });
  assert.equal(plain.stamped, true, plain.reason);
  assert.equal(first, false, 'the amend with the ledger was tried');
  assert.equal(read(), 'r0\nr1\n');

  commit('merge'); g('checkout', '-q', '-b', 'side', 'HEAD~1'); commit2(); g('checkout', '-q', 'main'); g('merge', '-q', '--no-edit', 'side');
  const merged = stampReceipt({ cwd: dir, evidence, fold: fold('r3\n') });
  assert.equal(merged.stamped, true, merged.reason);
  assert.equal(merged.spendRows, 0, 'landing drops merge commits, so nothing is put in one');
  assert.equal(read(), 'r0\nr1\n');

  commit('four'); fs.appendFileSync(file, 'mine\n');
  let called = false;
  assert.equal(stampReceipt({ cwd: dir, evidence, fold: () => { called = true; return 1; } }).spendRows, 0);
  assert.equal(called, false, 'uncommitted ledger edits are left alone');
  assert.deepEqual(inHead(), ['a']);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ---------------------------------------------------------------- BRO-7872: each skeptic gap needs an answer
const GAPS2 = 'SKEPTIC REVIEW: 2 material gap(s). Run each check (or fix it) before landing.\n'
  + '1. The archiver CLI never ran on a missing local file. (could fail)\n   check: node scripts/archive-show-images.js --force --show=x\n'
  + '2. The full sweep never ran. (other shows)\n   check: node scripts/archive-show-images.js --force\n'
  + 'Minor (optional):\n1. wording\n   check: read it';
const covered = () => { const s = skepticCall(); return [...ev(skill(), agent(), curl()), s, res(s, GAPS2)]; };

test('BRO-7872: listed skeptic gaps with no answer stop the pass; answers clear them', () => {
  const none = evaluateCoverage(covered());
  assert.equal(none.complete, true, 'reviewers ran: the reviewer list is complete');
  assert.deepEqual(none.unansweredGaps.map((g) => g.n), [1, 2], 'the 3FKM shape: gaps listed, nothing answered');
  const run = tool('Bash', { command: 'cd /w && node scripts/archive-show-images.js --force --show=x 2>&1 | tail -5' });
  const answered = [...covered(), ...ev(run), text('GAP 1: ran node scripts/archive-show-images.js --force --show=x\nGAP 2: cannot run here: the full sweep downloads from paid image APIs and costs real money')];
  assert.deepEqual(evaluateCoverage(answered).unansweredGaps, []);
  // answer in the closing message only (not yet flushed to the transcript at Stop)
  assert.deepEqual(evaluateCoverage([...covered(), ...ev(run)], { lastMessage: 'GAP 1: ran node scripts/archive-show-images.js --force --show=x\nGAP 2: not a gap: the sweep calls the same per-show function the --show run exercised' }).unansweredGaps, []);
  assert.deepEqual(evaluateCoverage(covered(), { env: { SKEPTIC_GAP_ANSWERS_DISABLE: '1' } }).unansweredGaps, [], 'kill switch');
});

test('BRO-10044: gap answers typed into the push command itself do not pass the gate (a comment or dead code is not an answer)', () => {
  const run = tool('Bash', { command: 'node scripts/archive-show-images.js --force --show=x' });
  const rec = "node scripts/lib/review-coverage.mjs --record --answer='GAP 1: ran node scripts/archive-show-images.js --force --show=x' --answer='GAP 2: not a gap: the sweep calls the same per-show function the --show run exercised'";
  const push = 'git push origin HEAD:refs/heads/land/x';
  const gate = (command, events) => landGateDecision({ command, events, gatedLines: 200, env: CLOUD });
  const events = [...covered(), ...ev(run)];
  for (const c of [`${push} # ${rec}`, `false && ${rec}; ${push}`, `echo "${rec}" && ${push}`]) assert.equal(gate(c, events).decision, 'block', c);
  assert.equal(gate(push, [...events, ...ev(tool('Bash', { command: rec }))]).decision, 'allow', 'control: recorded in an earlier command');
});

test('BRO-7872: weak answers are refused', () => {
  const failed = tool('Bash', { command: 'node scripts/archive-show-images.js --force --show=x' });
  const other = tool('Bash', { command: 'node scripts/other.js --show=x --force-everything-here' });
  const evs = [...covered(), failed, res(failed, 'Error: boom', true), ...ev(other)];
  const u = (t) => evaluateCoverage([...evs, text(t)]).unansweredGaps;
  assert.match(u('GAP 1: ran node scripts/archive-show-images.js --force --show=x')[0].why, /no successful command/, 'a failed run is not an answer');
  assert.match(u('GAP 1: ran node scripts/other.js --show=x')[0].why, /names none of the files/, 'a different script is not an answer');
  // BRO-8095: a quoted `|` in the claim is not a pipe; the claim must not be cut at it
  const subj = tool('Bash', { command: "node --test --test-name-pattern='lead|pickLead' scripts/newsletter/subject-writer.test.mjs" });
  const gapsQ = '1. subject writer lead path never ran. (x)\n   check: node --test scripts/newsletter/subject-writer.test.mjs';
  const sk = skepticCall();
  const quoted = [...ev(skill(), agent(), curl()), sk, res(sk, `SKEPTIC REVIEW: 1 material gap(s).\n${gapsQ}`), ...ev(subj)];
  assert.deepEqual(evaluateCoverage([...quoted, text("GAP 1: ran node --test --test-name-pattern='lead|pickLead' scripts/newsletter/subject-writer.test.mjs")]).unansweredGaps, [], 'quoted pipe: answer accepted');
  assert.match(u('GAP 1: ran node')[0].why, /too short/);
  assert.match(u('GAP 1: cannot run here: we will know after the next nightly run')[0].why, /reason not accepted/);
  assert.match(u('GAP 1: not a gap: <why the reviewer is wrong>')[0].why, /reason not accepted/, 'the echoed template');
  assert.match(u('GAP 1: fixed it')[0].why, /not one of the three answer forms/);
  // an answer written BEFORE the report it answers does not count
  const s = skepticCall();
  const early = [...ev(skill(), agent(), curl()), text('GAP 1: not a gap: this was already covered by the unit tests'), s, res(s, GAPS2)];
  assert.equal(evaluateCoverage(early).unansweredGaps.length, 2);
});

test('BRO-8667: a successful matching test file answers a source-file gap', () => {
  const sk = skepticCall();
  const report = 'SKEPTIC REVIEW: 1 material gap(s).\n1. linear-done-gate.js needs coverage. (x)\n   check: inspect scripts/lib/linear-done-gate.js';
  const command = 'node --test scripts/lib/linear-done-gate.test.mjs';
  const run = tool('Bash', { command });
  const events = [...ev(skill(), agent(), curl()), sk, res(sk, report), run, res(run, '# pass 36\n# fail 0')];
  assert.deepEqual(evaluateCoverage([...events, text(`GAP 1: ran ${command}`)]).unansweredGaps, []);
  const other = 'node --test scripts/lib/made-up.test.mjs';
  const wrong = tool('Bash', { command: other });
  assert.match(evaluateCoverage([...events, wrong, res(wrong), text(`GAP 1: ran ${other}`)]).unansweredGaps[0].why, /names none of the files/);
  assert.match(evaluateCoverage([...events, text('GAP 1: ran node --test scripts/lib/linear-done-gate.test.mjs --invented')]).unansweredGaps[0].why, /no successful command/);
});

test('BRO-8667: --record accepts the matching test answer and rejects an unrelated one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-stem-'));
  try {
    const lib = path.join(dir, 'scripts', 'lib');
    fs.cpSync(path.join(ROOT, 'scripts', 'lib'), lib, {
      recursive: true,
      filter: (src) => !/\.test\.[cm]?[jt]sx?$/.test(src),
    });
    fs.cpSync(path.join(ROOT, 'scripts', 'gemini'), path.join(dir, 'scripts', 'gemini'), { recursive: true });
    const sk = skepticCall();
    const report = 'SKEPTIC REVIEW: 1 material gap(s).\n1. linear-done-gate.js needs coverage. (x)\n   check: inspect scripts/lib/linear-done-gate.js';
    const command = 'node --test scripts/lib/linear-done-gate.test.mjs';
    const run = tool('Bash', { command });
    const events = [...ev(skill(), agent(), curl()), sk, res(sk, report), run, res(run, '# pass 36\n# fail 0')];
    const rows = events.map((e) => e.kind === 'assistant_tool_use'
      ? { type: 'assistant', message: { content: [{ type: 'tool_use', name: e.name, id: e.id, input: e.input }] } }
      : { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: e.tool_use_id, content: e.content }] } });
    const transcript = path.join(dir, 'session.jsonl');
    fs.writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    const record = (answer) => spawnSync('node', [path.join(lib, 'review-coverage.mjs'), '--record', `--transcript=${transcript}`, `--answer=GAP 1: ran ${answer}`], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, REVIEW_COVERAGE_SKEPTIC_FROM: '9999-12-31' },
    });
    const good = record(command);
    assert.equal(good.status, 0, good.stderr);
    // The isolated directory has no git history, so it cannot write a real verdict.
    assert.match(good.stdout, /"recorded":false/);
    const bad = record('node --test scripts/lib/made-up.test.mjs');
    assert.equal(bad.status, 3, bad.stderr);
    assert.match(bad.stderr, /names none of the files/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-7872: count from the header when the list is cut; re-run credits commands since the first skeptic run', () => {
  const s = skepticCall('node scripts/lib/skeptic-review-stop.mjs --ship-check 2>&1 | tail -3');
  const cut = [...ev(skill(), agent(), curl()), s, res(s, 'SKEPTIC REVIEW: 3 material gap(s).\n1. a (b)\n   check: node scripts/board-report.js --markdown')];
  assert.deepEqual(evaluateCoverage(cut).unansweredGaps.map((g) => g.n), [1, 2, 3]);
  const s1 = skepticCall(); const run = tool('Bash', { command: 'node scripts/archive-show-images.js --force --show=x' }); const s2 = skepticCall();
  const rerun = [...ev(skill(), agent(), curl()), s1, res(s1, GAPS2), ...ev(run), s2,
    res(s2, 'SKEPTIC REVIEW: 1 material gap(s).\n1. Missing-file path still unproven.\n   check: node scripts/archive-show-images.js --force --show=x'),
    text('GAP 1: ran node scripts/archive-show-images.js --force --show=x')];
  assert.deepEqual(evaluateCoverage(rerun).unansweredGaps, [], 'the run between the two skeptic passes counts; the latest list is the one answered');
  for (const clean of ['SKEPTIC REVIEW: no material gaps.', 'SKEPTIC REVIEW UNAVAILABLE (timeout); this does not count as a review.']) {
    const sc = skepticCall();
    assert.deepEqual(evaluateCoverage([...ev(skill(), agent(), curl()), sc, res(sc, clean)]).unansweredGaps, [], clean);
  }
});

test('BRO-7872: land gate and Stop hook name the unanswered gaps (no "re-run ship-check" loop)', () => {
  const land = landGateDecision({ command: 'git push origin HEAD:refs/heads/land/x', events: covered(), gatedLines: 200, env: CLOUD });
  assert.equal(land.decision, 'block');
  assert.match(land.message, /gap 1:[\s\S]*GAP <n>: ran/);
  assert.match(land.message, /Do not re-run \/ship-check/);
  const stop = stopHookDecision({ lastMessage: 'Done.\nNO-SHIP-CHECK: reviewers could not run here today\nSAFE TO ARCHIVE — landed', events: covered(), env: CLOUD });
  assert.equal(stop.decision, 'block', 'NO-SHIP-CHECK waives reviewers, not the answers');
  assert.match(stop.message, /skeptic reviewer's gaps have no answer/);
});

test('BRO-7872: --record CLI refuses with unanswered skeptic gaps (exit 3, nothing recorded)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-gaps-'));
  const file = path.join(dir, 's.jsonl');
  const rows = [];
  for (const e of covered()) {
    if (e.kind === 'assistant_tool_use') rows.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: e.name, id: e.id, input: e.input }] } });
    else rows.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: e.tool_use_id, content: e.content }] } });
  }
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const rec = spawnSync('node', [CLI, '--record', `--transcript=${file}`], { encoding: 'utf8', env: { ...process.env, REVIEW_COVERAGE_SKEPTIC_FROM: '9999-12-31' } });
  assert.equal(rec.status, 3);
  assert.match(rec.stderr, /NOT recording a pass\. The skeptic reviewer listed 2 gap\(s\)/);
  assert.doesNotMatch(rec.stdout, /"recorded":true/);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

// BRO-7987: the repo-reading Gemini wrapper counts as the external reviewer only when its final status line is ok.
test('the Gemini review wrapper counts only for a full ok status line, reads >= 1, and a real body, in either stream order', () => {
  const { NO_READS_HEADER } = createRequire(import.meta.url)('../gemini/review.js');
  const block = "GEMINI_OUT=$(mktemp)\n{\ncat <<'PROMPT_HEAD'\nwhat's in this diff\nPROMPT_HEAD\ngit diff\n} | node scripts/gemini/review.js --caller=ship-check > \"$GEMINI_OUT\"\ncat \"$GEMINI_OUT\"";
  const run = (command, content, isError = false) => {
    const t = tool('Bash', { command });
    return [t, { kind: 'tool_result', tool_use_id: t.id, content, isError }];
  };
  const withRun = (command, content, isError) => {
    const [t, r] = run(command, content, isError);
    return evaluateCoverage([...ev(skill(), agent()), t, r]);
  };
  const okLine = 'GEMINI-REVIEW: ok model=gemini-2.5-flash reads=2';
  const body = 'Finding: review.js:40 misses a guard on the empty-stdin path.';
  const res = withRun(block, `${body}\n${okLine}`);
  assert.equal(res.complete, true, 'the real ship-check block with an ok status counts');
  assert.ok(res.evidence.checks.includes('gemini-review x1'), 'labelled apart from the other external reviewers');
  assert.equal(withRun(`timeout 600 node scripts/gemini/review.js < p`, `${body}\n${okLine} retried=1`).complete, true, 'behind timeout, retried suffix');
  assert.equal(withRun(block, `${body}\n${okLine} tree-check=skipped(not a git repo)`).complete, true, 'tree-check suffix');
  assert.equal(withRun(block, `${NO_READS_HEADER}\n\nquoted: \n${okLine}\nGEMINI-REVIEW: no-reads model=x reads=0`).complete, false, 'no-reads with a quoted ok line in the body');
  // The ship-check block cats stdout after the run, so stderr's status line can come first and the body can quote failure lines (BRO-7987 review P1).
  assert.equal(withRun(block, `${okLine}\n${body}\nIt prints FAILED: no prompt on stdin\nFAILED: gemini exited 1\nMISSING: x`).complete, true, 'status first, body quoting failure lines');
  assert.equal(withRun(block, okLine).complete, false, 'a bare ok line with no review body');
  assert.equal(withRun(block, `${body}\nGEMINI-REVIEW: ok model=gemini-2.5-flash reads=0`).complete, false, 'ok-shaped line with reads=0');
  assert.equal(withRun(block, `${body}\nGEMINI-REVIEW: ok`).complete, false, 'short ok token without model/reads');
  assert.equal(withRun(block, 'EMPTY: gemini exited 0 with no response text').complete, false, 'EMPTY');
  assert.equal(withRun(block, 'FAILED: gemini exited 1 after 2 tries: quota').complete, false, 'FAILED');
  assert.equal(withRun('false && node scripts/gemini/review.js', 'GEMINI-REVIEW: ok').complete, false, 'never ran, short token');
  assert.equal(withRun('node scripts/gemini/review.js </dev/null || true; echo GEMINI-REVIEW: ok', 'FAILED: no prompt on stdin\nGEMINI-REVIEW: ok').complete, false, 'failed run then an echoed short token');
  assert.equal(withRun(block, 'MISSING: gemini CLI is 0.69.0, not the pinned 0.70.0').complete, false, 'MISSING');
  assert.equal(withRun(block, 'UNSAFE: the working tree changed during the Gemini run').complete, false, 'UNSAFE');
  assert.equal(withRun(block, `${body}\n${okLine}`, true).complete, false, 'an errored tool result');
  assert.equal(withRun('echo node scripts/gemini/review.js', `${body}\n${okLine}`).complete, false, 'echo of the command');
  assert.equal(withRun('grep -n caller scripts/gemini/review.js', `${body}\n${okLine}`).complete, false, 'grep of the path');
  assert.equal(withRun('node --check scripts/gemini/review.js', `${body}\n${okLine}`).complete, false, 'node --check');
});

test('review.js still prints the success status line geminiReviewOk() parses', () => {
  // geminiReviewOk() matches `GEMINI-REVIEW: ok model=M reads=N ...` exactly. If review.js's
  // done(0, ...) line changes shape, every real Gemini
  // review would silently stop counting (a wrongful land block), so pin the producer side here.
  const src = fs.readFileSync(new URL('../gemini/review.js', import.meta.url), 'utf8');
  assert.match(src, /done\(0, `GEMINI-REVIEW: \$\{status\} model=\$\{model\} reads=\$\{parsed\.reads\}/,
    'review.js success line must stay `GEMINI-REVIEW: <status> model=M reads=N <fields>` (update geminiReviewOk() with it)');
  assert.match(src, /const status = parsed\.reads === 0 \? 'no-reads' : \(.*'partial' : 'ok'\);/, 'status is still ok|partial|no-reads');
});

// BRO-8016 review P1: the plan-review Gemini fallback must stay a counted external review after it
// started reading its model from models.js. Feed the block exactly as the doc has it.
test('the plan-review Gemini curl block from the doc counts as the external reviewer', () => {
  const doc = fs.readFileSync(new URL('../../.claude/commands/plan-review.md', import.meta.url), 'utf8').split('\n');
  const start = doc.findIndex((l) => /^\s*GM=\$\(node -p/.test(l));
  assert.ok(start > 0, 'the GM= line is in plan-review.md');
  const end = doc.findIndex((l, i) => i > start && /^\s*```/.test(l));
  const block = doc.slice(start, end).join('\n');
  assert.match(block, /generativelanguage\.googleapis\.com/); // the endpoint word itself would trip gemini-thinking-budget-guard
  const t = tool('Bash', { command: block });
  const body = '- Step 4 contradicts step 1: the pin is hardcoded again. '.repeat(6);
  const res = evaluateCoverage([...ev(skill(), agent()), t, { kind: 'tool_result', tool_use_id: t.id, content: body, isError: false }]);
  assert.equal(res.complete, true, `doc block not counted: ${JSON.stringify(res.evidence?.checks)}`);
});

test('BRO-8998: a listed gap whose check cannot run (made-up flag, unsafe write) never blocks; a bad path is repaired', () => {
  const s = skepticCall();
  const report = 'SKEPTIC REVIEW: 3 material gap(s).\n'
    + '1. board view untested (x)\n   check: node scripts/board-report.js --live\n'
    + '2. owner answer path untested (x)\n   check: node scripts/record-owner-answer.js BRO-1 --choice a\n'
    + '3. stamp parsing untested (x)\n   check: node --test tests/unit/recheck-stamp.test.mjs';
  const events = [...ev(skill(), agent(), curl()), s, res(s, report)];
  const cov = evaluateCoverage(events);
  assert.deepEqual(cov.unansweredGaps.map((g) => g.n), [3], 'only the gap with a runnable check needs an answer');
  assert.equal(cov.unansweredGaps[0].check, 'node --test scripts/lib/recheck-stamp.test.mjs', 'the repaired path is what the session is told to run');
  assert.deepEqual(cov.unrunnableGaps, [1, 2], 'the dropped gaps are listed as not runnable, not silently lost');
  const run = tool('Bash', { command: 'node --test scripts/lib/recheck-stamp.test.mjs' });
  assert.deepEqual(evaluateCoverage([...events, ...ev(run), text('GAP 3: ran node --test scripts/lib/recheck-stamp.test.mjs')]).unansweredGaps, []);
  assert.deepEqual(evaluateCoverage(events, { env: { SKEPTIC_CHECK_VALIDATE_DISABLE: '1' } }).unansweredGaps.map((g) => g.n), [1, 2, 3], 'kill switch');
});

test('BRO-9048: a paused report whose marker is hidden gets a message naming the marker', () => {
  const base = fullChain();
  const mk = (cmd) => tool('Bash', { command: cmd });
  const done = mk('node scripts/linear-brain.js update BRO-1 --state Done --comment x');
  const land = mk('git push origin HEAD:refs/heads/land/bro-2-x');
  const rep = mk('node scripts/linear-session.js report --issue=BRO-2 --status=paused --summary="RECHECK-AFTER: 2026-11-25" > /tmp/out.txt');
  const hidden = evaluateChain([...base, ...ev(done, land), ...ev(rep)]).join('|');
  assert.match(hidden, /close-out was posted before the last landing/);
  assert.match(hidden, /marker/, 'names the hidden-marker case');
  const plain = evaluateChain([...base, ...ev(done), ...ev(land)]).join('|');
  assert.doesNotMatch(plain, /marker/, 'no hint when no paused report followed the landing');
});
