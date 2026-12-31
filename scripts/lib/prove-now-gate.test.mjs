// BRO-9002: the prove-now gate, over verbatim deferrals from Linear (BRO-8902, BRO-8909, 2026-12-07/08).
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { guardProcessExit } from '../../tests/helpers/process-exit-guard.mjs';
import { runsSomething } from './review-coverage.mjs';

const require = createRequire(import.meta.url);
const gate = require('./prove-now-gate.js');
const { classifyDeferral, checkDeferral, loadSessionCommands, ADVISORY_MARKER, PROVE_NOW_DEFAULT_MODE } = gate;
delete process.env.PROVE_NOW_GATE_MODE;
delete process.env.PROVE_NOW_GATE_DISABLED;
afterEach(() => { process.exitCode = 0; });
guardProcessExit();

const at = (iso) => Date.parse(iso);
// Real-shaped calendar: an off-Broadway press night on 2026-12-09 shared by two shows (protect scope), as on the
// real 2026-12-07 calendar. Opening 19:00 New York = embargo 2026-12-10T00:00Z or later.
const SHOWS = [
  { id: 'show-a', category: 'off-broadway', status: 'previews', openingDate: '2026-12-09' },
  { id: 'show-b', category: 'off-broadway', status: 'previews', openingDate: '2026-12-09' },
];
const RAN = [
  { command: 'node scripts/freeze-drill.js --live --show=show-a', ok: true },
  { command: 'node scripts/failing-drill.js --live', ok: false },
  { command: 'grep -n RECHECK scripts/lib/recheck-stamp.js', ok: true },
  { command: 'node -e "console.log(\'drill passed ok\')"', ok: true },
  { command: 'node scripts/linear-session.js report --issue=BRO-1 --status=paused --summary="Waiting for the deployment to finish."', ok: true },
];
const classify = (text, now, extra = {}) => classifyDeferral({ text, nowMs: at(now), shows: SHOWS, sessionCommands: RAN, runsSomething, ...extra });
const kinds = (r) => r.flags.map((f) => f.kind).sort();

// Verbatim Linear comments.
const B8902_1842 = '**Session report (paused)**\n\nLanded on main (ccadfaaba). Rehearsal runs 47885376096 and 47892560951 and a live cron-health run passed. Real freeze/unfreeze and press-night-clock workflow not yet proven live; RECHECK-AFTER: 2027-01-08 (press night 2027-01-07).';
const B8902_2054 = '**Session report (paused)**\n\nSmoke test passed, FREEZE_CLOCK_LIVE=true; RECHECK-AFTER 2027-01-08';
const B8902_1208 = 'First unattended clock freezes: 2026-12-09T23:30Z and 2026-12-10T02:00Z.\nRECHECK-AFTER: 2026-12-10\nVERIFY: node scripts/check-freeze-night.js --since=2026-12-09T20:00:00Z';
const B8909_0342 = 'W2a stages 1+2 landed (e7410ad16), mode off. RECHECK-AFTER: 2026-12-18 (live shadow evidence), stage 3 by 2026-12-28.';
const B8909_0630 = 'Stages 1+2 landed inert (e7410ad16). Stage 3 due by 2026-12-28. RECHECK-AFTER: 2026-12-18';

test('acceptance (a): the BRO-8902 pauses are flagged: no proof, and a recheck past the next press night', () => {
  const r = classify(B8902_1842, '2026-12-07T18:42:00Z');
  assert.equal(r.deferral, '2027-01-08');
  assert.deepEqual(kinds(r), ['late-recheck-calendar', 'no-proof']);
  assert.equal(r.wouldRefuse, true);
  assert.equal(r.blockable, true);
  assert.deepEqual(kinds(classify(B8902_2054, '2026-12-07T20:54:00Z')), ['no-proof']);
});

test('the BRO-8909 pauses are flagged no-proof', () => {
  for (const t of [B8909_0342, B8909_0630]) assert.deepEqual(kinds(classify(t, '2026-12-08T06:30:00Z')), ['no-proof']);
});

test('acceptance (b): a PROVE-NOW naming a command this session ran passes the proof check', () => {
  const r = classify(`${B8902_1842}\nPROVE-NOW: \`node scripts/freeze-drill.js --live --show=show-a\` — froze and unfroze in 4 min`, '2026-12-07T18:42:00Z');
  assert.equal(r.proof, 'node scripts/freeze-drill.js --live --show=show-a');
  assert.deepEqual(kinds(r), ['late-recheck-calendar']);
  assert.equal(r.blockable, false, 'the calendar hint never blocks');
  // Without backticks: the text before the dash.
  assert.ok(classify(`${B8909_0630}\nPROVE-NOW: node scripts/freeze-drill.js --live --show=show-a — ok`, '2026-12-08T06:30:00Z').proof);
  // FIRST-REAL clears the calendar hint and is checked itself.
  assert.deepEqual(kinds(classify(`${B8902_1842}\nPROVE-NOW: \`node scripts/freeze-drill.js --live\` — ok\nFIRST-REAL: 2027-01-07`, '2026-12-07T18:42:00Z')), []);
});

test('a PROVE-NOW that names nothing real is unverified', () => {
  const cases = {
    'not run': 'node scripts/never-ran-this.js --live',
    'errored': 'node scripts/failing-drill.js --live',
    'a look': 'grep -n RECHECK scripts/lib/recheck-stamp.js',
    'node -e': 'node -e "console.log(\'drill passed ok\')"',
    'the report itself': 'node scripts/linear-session.js report --issue=BRO-1',
    'too short': 'node x',
  };
  for (const [name, cmd] of Object.entries(cases)) {
    const r = classify(`${B8909_0630}\nPROVE-NOW: \`${cmd}\` — ok`, '2026-12-08T06:30:00Z');
    assert.deepEqual(kinds(r), ['unverified-proof'], name);
  }
});

test('the running report command cannot vouch for itself', () => {
  const self = `node scripts/linear-session.js report --issue=BRO-1 --summary="x RECHECK-AFTER: 2026-12-18 PROVE-NOW: \`node scripts/lib/thing.js --go\`"`;
  const r = classify(`${B8909_0630}\nPROVE-NOW: \`node scripts/lib/thing.js --go\` — ok`, '2026-12-08T06:30:00Z', { sessionCommands: [{ command: self, ok: true }] });
  assert.deepEqual(kinds(r), ['unverified-proof']);
});

test('no transcript (CI, Mac without a session id): PROVE-NOW is accepted as written and nothing blocks', () => {
  const r = classify(`${B8909_0630}\nPROVE-NOW: \`node scripts/never-ran-this.js\` — ok`, '2026-12-08T06:30:00Z', { sessionCommands: null });
  assert.deepEqual(kinds(r), []);
  const r2 = classify(B8909_0630, '2026-12-08T06:30:00Z', { sessionCommands: null });
  assert.deepEqual(kinds(r2), ['no-proof']);
  assert.equal(r2.blockable, false);
});

test('a block line must name a real block', () => {
  const ok = [
    'PROVE-NOW-BLOCKED: the only live test sends a real email to 400 subscribers',
    'PROVE-NOW-BLOCKED: needs the owner\'s iPhone to confirm the push notification arrives',
    'PROVE-NOW-BLOCKED: critics have not published yet; reviews drop at the embargo',
    'NO-EXECUTE: live rescore — would spend about $40 of scoring credits',
  ];
  for (const line of ok) assert.deepEqual(kinds(classify(`${B8909_0630}\n${line}`, '2026-12-08T06:30:00Z')), [], line);
  for (const line of ['PROVE-NOW-BLOCKED: will do it later', 'PROVE-NOW-BLOCKED: the next session should run the drill tomorrow']) {
    assert.deepEqual(kinds(classify(`${B8909_0630}\n${line}`, '2026-12-08T06:30:00Z')), ['weak-block'], line);
  }
});

test('a pause that already names an owner, access, Mac or spend block is exempt', () => {
  const t = 'Paused at budget. RECHECK-AFTER: 2026-12-18. The Telegraph returns 402.';
  const r = classify(t, '2026-12-08T06:30:00Z');
  assert.deepEqual(kinds(r), []);
  assert.ok(r.notes.some((n) => n.startsWith('exempt')));
  // A dated wait that names no clock, schedule or block is the deferral itself, never an exemption.
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-18 waits until later.', '2026-12-08T06:30:00Z')), ['no-proof']);
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-18 the next session should run the drill.', '2026-12-08T06:30:00Z')), ['no-proof']);
});

// BRO-9003 false-positive classes found by hand-sampling 100 historic flagged pauses (2026-12-08).
test('a check that only waits on a named clock or scheduled run is not a punted proof', () => {
  const now = '2026-12-08T06:30:00Z';
  for (const t of [
    'RECHECK-AFTER: 2026-12-10 the alert clears only after its 7-day window ages out',
    'RECHECK-AFTER: 2026-12-09 the links are written by the next daily Update Shows run',
    'RECHECK-AFTER: 2026-12-10 waiting on the weekly Scraper Cost Report',
  ]) assert.deepEqual(kinds(classify(t, now)), [], t);
  // Ship-check reviewers' probe sentences: ordinary prose, effort estimates and handoffs are not clocks.
  for (const t of [
    'RECHECK-AFTER: 2026-12-20 Not proven yet; first real use will show it.',
    'RECHECK-AFTER: 2026-12-20 Needs 3 hours of work to verify.',
    'RECHECK-AFTER: 2026-12-20 The next worker will run it, next cron is daily.',
    'RECHECK-AFTER: 2026-12-18. Run the available dry run next session; the next cron is daily',
    'RECHECK-AFTER: 2026-12-20 Readouts look clean.',
  ]) assert.deepEqual(kinds(classify(t, now)), ['no-proof'], t);
  // A valid FIRST-REAL line is the documented way out and must not be flagged no-proof.
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-10\nFIRST-REAL: 2026-12-09', now)), []);
  // A PROVE-NOW-BLOCKED line that names a clock passes; one that names nothing still fails.
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-10\nPROVE-NOW-BLOCKED: the detector needs 2 quiet days after landing', now)), []);
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-30\nPROVE-NOW-BLOCKED: the next session will get to it later', now)), ['weak-block']);
});

// Owner, 2026-12-31: "We're not saying that a system has to wait a week before we can prove if it's better."
test('BRO-10359: parking a live fix only to see that the problem stays away is refused', () => {
  const now = '2026-12-08T06:30:00Z';
  for (const t of [
    "RECHECK-AFTER: 2026-12-22 VERIFY: node scripts/recurrence-detector.js --check-class x --quiet (currently 'last case 1d ago, needs 21')",
    'RECHECK-AFTER: 2026-12-29 (21 days after land)',
    'RECHECK-AFTER: 2026-12-30 needs 21 quiet days\nPROVE-NOW: `node scripts/failing-drill.js --live` — it failed',
    'RECHECK-AFTER: 2026-12-30\nPROVE-NOW-BLOCKED: the detector needs 21 quiet days after landing',
    'RECHECK-AFTER: 2026-12-16 counts as fixed after 7 days with no new case',
    // BRO-8774: the check itself is the quiet-day counter; passing words and the end of the count are no block.
    'Landed. Mac logs show the spend.\nFIRST-REAL: 2026-12-28\nRECHECK-AFTER: 2026-12-29\nVERIFY: node scripts/recurrence-detector.js --check-class x --quiet',
  ]) {
    const r = classify(t, now);
    assert.ok(kinds(r).includes('quiet-wait'), t);
    assert.equal(r.wouldRefuse, true, t);
    assert.match(r.flags.find((f) => f.kind === 'quiet-wait').detail, /Close it the same day/);
  }
  // Short waits (the next run, the 48 h alert hold), events and real blocks stay possible.
  for (const t of [
    'RECHECK-AFTER: 2026-12-11 the alert needs 48 quiet hours before it can close, quiet for 48h',
    'RECHECK-AFTER: 2026-12-18 needs 21 quiet days. The Telegraph returns 402.',
    'RECHECK-AFTER: 2026-12-29\nVERIFY: node scripts/recurrence-detector.js --check-class x --quiet\nDECISION NEEDED: a or b',
    'RECHECK-AFTER: 2026-12-29\nVERIFY: node scripts/recurrence-detector.js --check-class x --quiet\nPROVE-NOW-BLOCKED: the run needs the owner\'s login',
    'RECHECK-AFTER: 2026-12-20\nFIRST-REAL: 2026-12-19\nPROVE-NOW-BLOCKED: needs the next opening night to happen',
  ]) assert.ok(!kinds(classify(t, now)).includes('quiet-wait'), t);
  assert.ok(!kinds(classifyDeferral({ text: 'RECHECK-AFTER: 2026-12-29 needs 21 quiet days', nowMs: Date.parse(now), env: { QUIET_WAIT_ALLOWED: '1' } })).includes('quiet-wait'), 'off switch');
});

test('acceptance (c): a recheck later than the first real use + 1 day is flagged; within a day is not', () => {
  const proof = '\nPROVE-NOW: `node scripts/freeze-drill.js --live --show=show-a` — ok';
  assert.deepEqual(kinds(classify(B8902_1208 + proof, '2026-12-08T14:42:00Z')), [], 'BRO-8902 12-08: first freeze 12-09, recheck 12-10');
  const late = 'RECHECK-AFTER: 2027-01-08 (first real press night freeze 2026-12-09)' + proof;
  assert.deepEqual(kinds(classify(late, '2026-12-08T14:42:00Z')), ['late-recheck']);
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-20\nFIRST-REAL: 2026-12-10' + proof, '2026-12-08T14:42:00Z')), ['late-recheck']);
});

test('not a deferral: no stamp, a stamp dated today or earlier, a stamp only inside a code fence', () => {
  for (const t of ['Landed and verified on main.', 'RECHECK-AFTER: 2026-12-08', 'RECHECK-AFTER: 2026-11-30', 'Example:\n```\nRECHECK-AFTER: 2027-01-08\n```']) {
    const r = classify(t, '2026-12-08T06:30:00Z');
    assert.equal(r.deferral, null, t);
    assert.equal(r.wouldRefuse, false, t);
  }
  // A PROVE-NOW quoted in a fence or a blockquote is not a record.
  for (const q of ['```\nPROVE-NOW: `node scripts/freeze-drill.js --live --show=show-a` — ok\n```', '> PROVE-NOW: `node scripts/freeze-drill.js --live --show=show-a` — ok']) {
    assert.deepEqual(kinds(classify(`${B8909_0630}\n${q}`, '2026-12-08T06:30:00Z')), ['no-proof'], q);
  }
});

test('the session transcript reader keeps Bash commands and their error state', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pn-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude', 'projects', 'p'), { recursive: true });
  const lines = [
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'node scripts/a.js --live' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'node scripts/b.js' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'boom', is_error: true }] } },
    { type: 'assistant', message: { id: 'm3', content: [{ type: 'tool_use', id: 't3', name: 'Read', input: { file_path: '/x' } }] } },
  ];
  writeFileSync(join(home, '.claude', 'projects', 'p', 'sess-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  assert.deepEqual(await loadSessionCommands({ CLAUDE_CODE_SESSION_ID: 'sess-1' }, home), [
    { command: 'node scripts/a.js --live', ok: true },
    { command: 'node scripts/b.js', ok: false },
  ]);
  assert.equal(await loadSessionCommands({ CLAUDE_CODE_SESSION_ID: 'sess-1', GITHUB_ACTIONS: 'true' }, home), null);
  assert.equal(await loadSessionCommands({}, home), null);
  assert.equal(await loadSessionCommands({ CLAUDE_CODE_SESSION_ID: '../etc' }, home), null);
});

test('checkDeferral: advisory by default, block mode refuses fixable kinds only, kill switch', async () => {
  assert.equal(PROVE_NOW_DEFAULT_MODE, 'block', 'armed by BRO-9003; kill switch PROVE_NOW_GATE_DISABLED=1');
  const deps = { sessionCommands: RAN, shows: SHOWS, runsSomething };
  const now = at('2026-12-07T18:42:00Z');
  const dflt = await checkDeferral({ text: B8902_1842, env: {}, nowMs: now, deps });
  assert.equal(dflt.refuse, true, 'default mode refuses a real BRO-8902 pause with no proof');
  const adv = await checkDeferral({ text: B8902_1842, env: { PROVE_NOW_GATE_MODE: 'advisory' }, nowMs: now, deps });
  assert.equal(adv.refuse, false);
  assert.ok(adv.marker.startsWith(ADVISORY_MARKER));
  assert.match(adv.marker, /no-proof/);
  const blk = await checkDeferral({ text: B8902_1842, env: { PROVE_NOW_GATE_MODE: 'block' }, nowMs: now, deps });
  assert.equal(blk.refuse, true);
  // Only the calendar hint left: tagged, never refused.
  const hint = await checkDeferral({ text: `${B8902_1842}\nPROVE-NOW: \`node scripts/freeze-drill.js --live --show=show-a\` — ok`, env: { PROVE_NOW_GATE_MODE: 'block' }, nowMs: now, deps });
  assert.equal(hint.refuse, false);
  assert.match(hint.marker, /late-recheck-calendar/);
  // No transcript: never refused, even in block mode.
  const noT = await checkDeferral({ text: B8902_1842, env: { PROVE_NOW_GATE_MODE: 'block' }, nowMs: now, deps: { ...deps, sessionCommands: null } });
  assert.equal(noT.refuse, false);
  const off = await checkDeferral({ text: B8902_1842, env: { PROVE_NOW_GATE_DISABLED: '1', PROVE_NOW_GATE_MODE: 'block' }, nowMs: now, deps });
  assert.deepEqual(off, { refuse: false, marker: null, result: null });
});

// CLI wiring: linear-session.js report posts the advisory marker, and block mode exits 10 before anything posts.
test('linear-session report: advisory marker on the posted comment; block mode exits 10 with nothing posted', async () => {
  process.env.LINEAR_API_KEY = process.env.LINEAR_API_KEY || 'test-key';
  const linear = require('./linear-client.js');
  const { cmdReport } = require('../linear-session.js');
  const saved = { getIssue: linear.getIssue, createComment: linear.createComment };
  const posted = [];
  const STOP = new Error('stop-after-post');
  linear.getIssue = async () => ({ id: 'i1', identifier: 'BRO-1', description: '', comments: { nodes: [] } });
  linear.createComment = async (_id, body) => { posted.push(body); throw STOP; };
  const real = gate.checkDeferral;
  const baseDeps = {
    checkVacuousComment: () => ({ refuse: false }),
    readLaunchEntries: () => [],
  };
  const args = { issue: 'BRO-1', status: 'paused', summary: B8909_0630 };
  try {
    await assert.rejects(cmdReport(args, { ...baseDeps, checkDeferral: (o) => real({ ...o, env: { PROVE_NOW_GATE_MODE: 'advisory' }, nowMs: at('2026-12-08T06:30:00Z'), deps: { sessionCommands: RAN, shows: SHOWS, runsSomething } }) }), STOP);
    assert.equal(posted.length, 1);
    assert.ok(posted[0].includes(`${ADVISORY_MARKER} (no-proof)`), posted[0]);

    const exitSaved = process.exit;
    let code = null;
    process.exit = (c) => { code = c; throw new Error(`exit ${c}`); };
    try {
      await assert.rejects(cmdReport(args, { ...baseDeps, checkDeferral: (o) => real({ ...o, env: { PROVE_NOW_GATE_MODE: 'block' }, nowMs: at('2026-12-08T06:30:00Z'), deps: { sessionCommands: RAN, shows: SHOWS, runsSomething } }) }), /exit 10/);
    } finally { process.exit = exitSaved; }
    assert.equal(code, 10);
    assert.equal(posted.length, 1, 'block mode posted nothing');
  } finally {
    Object.assign(linear, saved);
  }
});

// Ship-check findings (2026-12-08): each of these slipped past the first version.
test('exemptions read the posted text only: not fences, not the card description', () => {
  const now = '2026-12-08T06:30:00Z';
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-18\n```\nno api key\n```', now)), ['no-proof']);
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-18', now, { description: 'DECISION NEEDED: pick a vendor' })), ['no-proof']);
});

test('a vague block line is still weak; a real block passes even beside a failed drill', () => {
  const now = '2026-12-08T06:30:00Z';
  assert.deepEqual(kinds(classify('RECHECK-AFTER: 2026-12-18\nPROVE-NOW-BLOCKED: will do it later, cost of time', now)), ['weak-block']);
  const both = 'RECHECK-AFTER: 2026-12-18\nPROVE-NOW: `node scripts/failing-drill.js --live` — failed\nPROVE-NOW-BLOCKED: the live check sends a real email to subscribers';
  assert.deepEqual(kinds(classify(both, now)), []);
});

test('a citation cannot add arguments the real command never had; a path naming prove-now still counts', () => {
  const now = '2026-12-08T06:30:00Z';
  const longer = 'RECHECK-AFTER: 2026-12-18\nPROVE-NOW: `node scripts/freeze-drill.js --live --show=show-a --all-markets` — ok';
  assert.deepEqual(kinds(classify(longer, now)), ['unverified-proof']);
  const ran = [{ command: 'node scripts/test-prove-now-drill.js --show=show-a', ok: true }];
  const own = 'RECHECK-AFTER: 2026-12-18\nPROVE-NOW: `node scripts/test-prove-now-drill.js --show=show-a` — ok';
  assert.deepEqual(kinds(classify(own, now, { sessionCommands: ran })), []);
});

test('nextPressNight still reports tonight after tonight\'s kick has fired', () => {
  const { nextPressNight } = require('./press-night-clock.js');
  const before = nextPressNight(SHOWS, at('2026-12-09T12:00:00Z'));
  assert.ok(before, 'fixture has a protected night');
  const late = nextPressNight(SHOWS, at(`${before.night}T23:59:00Z`));
  assert.equal(late && late.night, before.night);
});

test('without the scraper packages (no npm ci) the gate still runs, calendar hint included', async () => {
  // The morning digest workflow skips npm ci and linear-session.js is in its require graph
  // (tests/unit/morning-digest-action.test.mjs), so a missing vendor package must only drop the advisory hint.
  const { spawnSync } = await import('node:child_process');
  const script = `
    const Module = require('module'); const load = Module._load;
    Module._load = function (req, ...rest) { if (['cheerio', 'playwright', 'axios'].includes(req)) throw new Error('missing ' + req); return load.call(this, req, ...rest); };
    const { classifyDeferral } = require(${JSON.stringify(require.resolve('./prove-now-gate.js'))});
    const shows = ${JSON.stringify(SHOWS)};
    const r = classifyDeferral({ text: ${JSON.stringify(B8902_1842)}, nowMs: Date.parse('2026-12-07T18:42:00Z'), shows, sessionCommands: [], runsSomething: () => true });
    console.log(JSON.stringify({ kinds: r.flags.map((f) => f.kind), notes: r.notes }));`;
  const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout.trim());
  assert.deepEqual(out.kinds.sort(), ['late-recheck-calendar', 'no-proof']);
  assert.deepEqual(out.notes.filter((n) => /calendar skipped/.test(n)), []);
});
