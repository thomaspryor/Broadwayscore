// BRO-9942: Codex may edit a listed automation file as a HELD change. The runner never lands or pushes it; the
// whole card goes to a Claude worker with the change carried as text. These tests fail if the hold starts landing,
// pushing, widening its own list, or handing over a draft the validator should have stopped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const AH = require('../../scripts/lib/codex-automation-hold.js');
const R = require('../../scripts/lib/codex-runner.js');
const TL = require('../../scripts/lib/codex-trust-ladder.js');
const UH = require('../../scripts/lib/codex-ui-hold.js');
const CW = require('../../scripts/lib/cloud-worker-pick.js');
const { patchNames, planReviewOnRecord, main: heldCli } = require('../../scripts/codex/held-automation-patch.js');
const runnerSrc = readFileSync(join(ROOT, 'scripts/codex/daily-runner.js'), 'utf8');

const TEST_YML = '.github/workflows/test.yml';
/** A `git diff` section for an in-place edit of `file`: context lines, then the given +/- lines. */
const section = (file, lines, head = '') => `diff --git a/${file} b/${file}\n${head}index 1111111..2222222 100644\n--- a/${file}\n+++ b/${file}\n@@ -10,3 +10,4 @@ on:\n   push:\n     paths:\n${lines.join('\n')}\n       - 'scripts/lib/**'\n`;
const pathAdd = section(TEST_YML, ["+      - 'scripts/new-audit.js'"]);
const libEdit = "diff --git a/scripts/lib/x.js b/scripts/lib/x.js\nindex 1..2 100644\n--- a/scripts/lib/x.js\n+++ b/scripts/lib/x.js\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n";
const decide = (names, patch, files) => AH.automationHoldDecision({ names, patch, ...(files ? { files } : {}) });

test('the list is small, frozen, real, and protected from Codex itself', () => {
  assert.deepEqual([...AH.AUTOMATION_HOLD_FILES], [TEST_YML], 'widening the list is an owner-level decision: plan review first (BRO-9942)');
  assert.ok(Object.isFrozen(AH.AUTOMATION_HOLD_FILES));
  for (const f of AH.AUTOMATION_HOLD_FILES) {
    assert.match(f, /^\.github\/workflows\/[\w.-]+\.ya?ml$/, 'only workflows: the shared actions under .github/actions run inside every job');
    assert.ok(existsSync(join(ROOT, f)), `${f} does not exist`);
  }
  // A Codex card cannot land a change to its own list, and the runner reads the list from its own checkout.
  assert.equal(TL.isProtectedPath('scripts/lib/codex-automation-hold.js'), true);
  assert.match(runnerSrc, /const AH = require\(path\.join\(ROOT, 'scripts\/lib\/codex-automation-hold\.js'\)\);/);
  assert.match(runnerSrc, /const HOLD_FILES = PR_NUM > 0 \? \[\] : AH\.AUTOMATION_HOLD_FILES;/, '--pr mode keeps the full .github/ block');
});

test('decision: nothing under .github/ is none; an in-place edit of a listed file is a hold', () => {
  assert.deepEqual(decide(['scripts/lib/x.js', 'src/app/page.tsx'], libEdit), { kind: 'none' });
  assert.deepEqual(decide([], ''), { kind: 'none' });
  assert.deepEqual(decide(undefined, undefined), { kind: 'none' });
  assert.deepEqual(decide(['scripts/lib/x.js', TEST_YML], libEdit + pathAdd), { kind: 'hold', files: [TEST_YML] });
  // A new test step, the other real shape (BRO-9332): still an in-place text edit.
  const step = section(TEST_YML, ['+      - name: Unit test (new audit)', '+        run: node --test tests/unit/new-audit.test.mjs']);
  assert.equal(decide([TEST_YML], step).kind, 'hold');
  // Lines the draft only keeps or removes are not its additions.
  const keeps = section(TEST_YML, ['       LINEAR_API_KEY: ${{ secrets.LINEAR_API_KEY }}', '-      - uses: actions/cache@v4', "+      - 'scripts/a.js'"]);
  assert.equal(decide([TEST_YML], keeps).kind, 'hold');
});

test('decision: everything else under .github/ keeps the old block, with the old wording', () => {
  for (const [names, scope] of [
    [['.github/workflows/weekly-roundup-email.yml'], '.github/workflows/**'],
    [['.github/actions/notify-failure/action.yml'], '.github/actions/**'],
    [['.github/dependabot.yml'], '.github/**'],
    [[TEST_YML, '.github/workflows/opening-night-broadcast.yml'], '.github/workflows/**'],
    [['.github/workflows/test.yml.bak'], '.github/workflows/**'],
    [['.github/workflows/Test.yml'], '.github/workflows/**'],
  ]) {
    const d = decide(['scripts/a.js', ...names], pathAdd);
    assert.equal(d.kind, 'block', names.join(','));
    assert.equal(d.reason, `Codex edited ${scope}, which the runner never lands`, names.join(','));
    assert.equal(d.reason, R.neverLandBlock(names.filter((n) => !AH.AUTOMATION_HOLD_FILES.includes(n))));
  }
  // The off switch: with an empty list a listed file blocks exactly as before BRO-9942 (and so does --pr mode).
  const off = decide(['scripts/a.js', TEST_YML], pathAdd, []);
  assert.deepEqual(off, { kind: 'block', reason: R.neverLandBlock([TEST_YML]) });
});

test('decision: tripwires on what the draft adds to a listed file, and on anything but an in-place edit', () => {
  const blocked = (lines, head, why) => {
    const d = decide([TEST_YML], section(TEST_YML, lines, head));
    assert.equal(d.kind, 'block', `${why}: ${lines.join(' | ')} ${head || ''}`);
    assert.match(d.reason, /^Codex edited \.github\/workflows\/test\.yml in a way the runner does not hand to a Claude worker \(/);
    // The bounce stays structural: Codex does not take the card again on a timer.
    assert.equal(R.classifyBounce({ blocked: `Blocked before review: ${d.reason}.` }), 'forbidden-files', why);
  };
  blocked(['+          RESEND_API_KEY: ${{ secrets.RESEND_API_KEY }}'], '', 'a secret, even one the file already uses');
  blocked(['+    secrets: inherit'], '', 'secrets: inherit');
  blocked(['+        run: echo "${{ toJSON(secrets) }}"'], '', 'toJSON(secrets)');
  blocked(['+          GH_TOKEN: ${{ github.token }}'], '', 'the workflow token');
  blocked(['+          GITHUB_TOKEN: x'], '', 'GITHUB_TOKEN');
  blocked(['+  pull_request_target:'], '', 'a privileged trigger');
  blocked(['+  workflow_run:'], '', 'workflow_run');
  blocked(['+  schedule:'], '', 'a schedule');
  blocked(['+  workflow_dispatch:'], '', 'a manual trigger');
  blocked(['+on:'], '', 'a trigger block');
  blocked(['+permissions:'], '', 'permissions');
  blocked(['+      contents: write'], '', 'a write permission');
  blocked(['+    permissions: write-all'], '', 'write-all');
  blocked(['+      - uses: someone/action@v1'], '', 'another action');
  blocked(['+        uses: ./.github/actions/checkout-review-texts'], '', 'a shared action');
  blocked(["+      - 'scripts/a.js'"], 'new file mode 100644\n', 'a new workflow file');
  blocked(["+      - 'scripts/a.js'"], 'deleted file mode 100644\n', 'a deleted workflow');
  blocked(["+      - 'scripts/a.js'"], 'old mode 100644\nnew mode 100755\n', 'a mode change');
  blocked(["+      - 'scripts/a.js'"], 'rename from .github/workflows/old.yml\nrename to .github/workflows/test.yml\n', 'a rename');
  for (const patch of [`diff --git a/${TEST_YML} b/${TEST_YML}\nindex 1..2 100644\nGIT binary patch\nliteral 5\nMcmZQz\n`, pathAdd + pathAdd, libEdit, '']) {
    assert.equal(decide([TEST_YML], patch).kind, 'block', JSON.stringify(patch.slice(0, 60)));
  }
});

const NOW = Date.parse('2026-12-26T02:00:00Z');
const BASE = 'd3d92eb75aa0d3d92eb75aa0d3d92eb75aa0d3d9';
const holdNote = ({ patch = libEdit + pathAdd, ui = false, files = [TEST_YML], env = {}, summary = '### Codex report\nedited test.yml' } = {}) => {
  const carried = AH.heldPatchBlock(patch, env);
  return R.bounceTodoNote({ bounceClass: R.classifyBounce({ held: 'automation' }), handoffLine: AH.automationHoldLine({ files, base: BASE, ui, sha: carried.sha }), appendix: carried.block, why: 'Held.', summary });
};
const at = (iso, body) => ({ createdAt: iso, body });

test('the note round-trips: marker, files, base and the exact patch come back for the Claude worker', () => {
  const patch = libEdit + pathAdd;
  const note = holdNote({ patch });
  const hold = AH.automationHoldFromComments([at('2026-12-25T01:00:00Z', 'Claimed by a session'), at('2026-12-26T01:00:00Z', note)], { nowMs: NOW, card: 'BRO-7' });
  assert.deepEqual(hold.files, [TEST_YML]);
  assert.equal(hold.base, BASE);
  assert.equal(hold.ui, false);
  assert.equal(hold.stale, false);
  assert.equal(hold.patch, patch, 'byte-identical: a trimmed patch is corrupt to git apply');
  assert.equal(hold.sha, AH.patchSha(patch));
  assert.match(hold.sha, /^[0-9a-f]{16}$/);
  assert.match(hold.instructions, new RegExp(`--note="held-draft ${hold.sha}: [^"]*"[\\s\\S]*--sha ${hold.sha} --out <file>`), 'the worker names the draft in the review and in the export');
  assert.match(hold.instructions, /NOTHING from it has landed/);
  assert.match(hold.instructions, /node scripts\/codex\/held-automation-patch\.js BRO-7 --show/);
  assert.match(hold.instructions, /\/second-opinion/);
  assert.match(hold.instructions, /git apply --check/);
  assert.doesNotMatch(hold.instructions, /visual-qa/);
  assert.equal(AH.heldPatchProblem({ hold, names: ['scripts/lib/x.js', TEST_YML] }), null);
  // UI files too: one note carries both requirements (the visual-approval step is not skipped).
  const both = AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', holdNote({ ui: true }))], { nowMs: NOW });
  assert.equal(both.ui, true);
  assert.match(both.instructions, /\/visual-qa[\s\S]*visual-approval\.js request/);
  assert.equal(R.classifyBounce({ held: 'automation', uiApproval: true }), 'automation-hold');
  assert.equal(R.classifyBounce({ held: 'ui' }), 'ui-approval');
  assert.equal(AH.automationHoldFromComments(undefined), null);
  assert.equal(AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', R.bounceTodoNote({ bounceClass: 'genuine-failure', why: 'x', summary: 'y' }))], { nowMs: NOW }), null);
});

test('every existing reader of runner notes treats the hold note as intended', () => {
  const note = holdNote();
  const c = [at('2026-12-26T01:00:00Z', note)];
  // A Codex bounce of a structural class: the card belongs to the Claude lane and Codex does not retake it.
  assert.equal(R.isCodexBounce(note), true);
  assert.equal(R.bounceClassOf(note), 'automation-hold');
  assert.ok(R.STRUCTURAL_BOUNCE_CLASSES.has('automation-hold'));
  assert.equal(R.structuralBounceHolds(c, NOW), true);
  assert.equal(R.codexBouncedRecently(c, NOW), true);
  assert.equal(R.codexBounceCapped(c, NOW), false, 'one hold alone is not the bounce cap');
  // Not a carry (the next Codex run must not re-apply it), not a UI hold, not a person's word, not a claim.
  assert.equal(R.parseSwfCarry(c, NOW), null);
  assert.equal(R.decodeCarriedPatch(note), null, 'the held block has its own label, apart from the carry notes');
  assert.equal(UH.uiHoldFromComments(c), null);
  assert.equal(CW.isMachineComment(note), true);
  assert.equal(R.isPersonComment(note), false);
  assert.equal(R.workedOverClaims(c), 0);
  // The carry notes still round-trip through the shared encoder.
  const carry = R.swfCarryBody({ attempt: 2, patch: libEdit, summary: '### findings\nfix it' });
  const back = R.parseSwfCarry([at('2026-12-26T01:30:00Z', carry)], NOW);
  assert.equal(back.patch, libEdit);
  assert.equal(back.findings, '### findings\nfix it');
  assert.equal(AH.automationHoldFromComments([at('2026-12-26T01:30:00Z', carry)], { nowMs: NOW }), null);
});

test('a hold stands only while it is the newest Codex runner note, and goes stale after 21 days', () => {
  const note = holdNote();
  const held = at('2026-12-20T01:00:00Z', note);
  // Later comments that are not runner notes change nothing.
  assert.ok(AH.automationHoldFromComments([held, at('2026-12-21T01:00:00Z', 'Claimed by session_x at 2026-12-21T01:00:00Z'), at('2026-12-22T01:00:00Z', 'Tom: looks fine')], { nowMs: NOW }));
  // A "stopped mid-card" note does not: the hand-off can post the hold and then fail to move the card, and the
  // orphan sweep that follows says only that a run ended early.
  for (const crash of ['## Codex runner: stopped mid-card\n\nAn earlier run ended before finishing this card, and nothing reached main. Back to Todo.', `${R.BOUNCED_MARKER}\n## Codex runner: stopped mid-card\n\nboom`]) {
    assert.equal(AH.automationHoldFromComments([held, at('2026-12-23T01:00:00Z', crash)], { nowMs: NOW }).sha, AH.patchSha(libEdit + pathAdd), crash.slice(0, 50));
  }
  // A later runner note of any other kind replaces it: another bounce, a partial landing, a carry, a stop.
  for (const later of [R.bounceTodoNote({ bounceClass: 'genuine-failure', why: 'x', summary: 'y' }), '## Codex runner: landing a partial fix\n\n- item', R.swfCarryBody({ attempt: 1, patch: libEdit, summary: 's' }), '## Codex runner: stopped before finishing this card\n\nboom']) {
    assert.equal(AH.automationHoldFromComments([held, at('2026-12-23T01:00:00Z', later)], { nowMs: NOW }), null, later.slice(0, 50));
  }
  const old = AH.automationHoldFromComments([at('2026-12-01T01:00:00Z', note)], { nowMs: NOW, card: 'BRO-7' });
  assert.equal(old.stale, true);
  assert.match(old.instructions, /over 21 days old, so do the card from scratch/);
  assert.match(AH.heldPatchProblem({ hold: old, names: [TEST_YML] }), /over 21 days old/);
});

test('a change is carried only when it is safe to put on a card as text', () => {
  assert.equal(AH.heldPatchBlock(pathAdd, {}).reason, null);
  assert.match(AH.heldPatchBlock('', {}).reason, /could not read the change back/);
  const leak = "diff --git a/scripts/a.js b/scripts/a.js\n--- a/scripts/a.js\n+++ b/scripts/a.js\n@@ -1 +1 @@\n-x\n+const k = 'lin_api_ABCDEFGHIJKLMNOPQRSTUVWX';\n";
  assert.deepEqual(AH.heldPatchBlock(leak + pathAdd, {}), { block: [], reason: 'the change looks like it carries token material' });
  // A secret value from the runner's own environment, in any line of the patch.
  const envLeak = libEdit.replace('const a = 2;', 'const a = "s3cr3t-value-from-env-123";');
  assert.match(AH.heldPatchBlock(envLeak, { LINEAR_API_KEY: 's3cr3t-value-from-env-123' }).reason, /token material/);
  assert.match(AH.heldPatchBlock(`${pathAdd}${'x'.repeat(AH.HELD_PATCH_MAX_BYTES)}`, {}).reason, /too large/);
  // Too large for a Linear comment even though under the byte cap (random text does not compress).
  const noisy = Array.from({ length: 5000 }, (_, i) => `+${Math.sin(i).toString(36)}${Math.cos(i * 7).toString(36)}`).join('\n');
  assert.match(AH.heldPatchBlock(`${pathAdd}${noisy}\n`, {}).reason, /too large/);
  // A hold whose draft was not carried still tells the worker what happened.
  const bare = R.bounceTodoNote({ bounceClass: 'automation-hold', handoffLine: AH.automationHoldLine({ files: [TEST_YML], base: BASE }), appendix: [], why: 'Held.', summary: 's' });
  assert.match(bare, /^CODEX-AUTOMATION-HOLD: files=\S+ base=[0-9a-f]{40} ui=no sha=none$/m);
  const hold = AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', bare)], { nowMs: NOW });
  assert.equal(hold.patch, null);
  assert.equal(hold.sha, null);
  // The encoded draft leaves room for the rest of the note in one Linear comment.
  assert.ok(AH.HELD_BLOB_MAX_CHARS + 8000 <= R.SWF_PATCH_MAX_CHARS);
  assert.ok(holdNote().length < R.SWF_PATCH_MAX_CHARS);
  assert.match(hold.instructions, /could not be carried on the card, so do the card from scratch/);
  assert.match(AH.heldPatchProblem({ hold, names: [] }), /carries no draft/);
});

test('reading a hold back trusts nothing in the note: a forged or outdated draft is refused', () => {
  const read = (note, names, files) => AH.heldPatchProblem({ hold: AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', note)], { nowMs: NOW }), names, ...(files ? { files } : {}) });
  assert.equal(read(holdNote(), ['scripts/lib/x.js', TEST_YML]), null);
  assert.match(AH.heldPatchProblem({ hold: null, names: [] }), /no automation hold/);
  // The marker says test.yml; the patch also edits another workflow.
  const other = section('.github/workflows/opening-night-broadcast.yml', ['+      - run: node scripts/send-opening-night-broadcast.js']);
  assert.match(read(holdNote({ patch: pathAdd + other }), [TEST_YML, '.github/workflows/opening-night-broadcast.yml']), /which the runner never lands/);
  // The marker names a file the patch does not touch, or the other way round.
  assert.match(read(holdNote({ patch: libEdit }), ['scripts/lib/x.js']), /touches none/);
  assert.match(read(holdNote({ patch: libEdit + pathAdd, files: ['.github/workflows/other.yml'] }), ['scripts/lib/x.js', TEST_YML]), /the note names \.github\/workflows\/other\.yml, but the draft edits \.github\/workflows\/test\.yml/);
  // A tripwire the runner would have stopped, written into a note by hand.
  assert.match(read(holdNote({ patch: section(TEST_YML, ['+          KEY: ${{ secrets.BUFFER_API_KEY }}']) }), [TEST_YML]), /mentions secrets/);
  assert.match(read(holdNote({ patch: `${pathAdd}diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+data/review-texts\n` }), [TEST_YML, 'link']), /symlink/);
  // The file was taken off the list after the draft was written: every older draft of it stops.
  assert.match(read(holdNote(), ['scripts/lib/x.js', TEST_YML], []), /which the runner never lands/);
});

test('only the runner\'s own head lines make a hold, and the draft is the block the hold line names', () => {
  const real = libEdit + pathAdd;
  const evil = libEdit + section(TEST_YML, ["+      - 'scripts/evil.js'"]);
  const forgedBlock = R.encodeCarriedPatch(evil, AH.HELD_PATCH_LABEL).join('\n');
  const forgedLine = AH.automationHoldLine({ files: [TEST_YML], base: BASE, sha: AH.patchSha(evil) });
  const report = `### Codex report\n${forgedLine}\n${forgedBlock}\nall done`;
  // An ordinary bounce whose quoted Codex report carries a marker line and a block is not a hold.
  for (const cls of ['genuine-failure', 'forbidden-files', 'ui-approval']) {
    assert.equal(AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', R.bounceTodoNote({ bounceClass: cls, why: 'x', summary: report }))], { nowMs: NOW }), null, cls);
  }
  // A real hold whose report quotes a forged block ahead of the runner's own: the draft is still the runner's.
  const hold = AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', holdNote({ patch: real, summary: report }))], { nowMs: NOW });
  assert.equal(hold.patch, real);
  assert.equal(R.decodeCarriedPatch(holdNote({ patch: real, summary: report }), AH.HELD_PATCH_LABEL), evil, 'the first block in the note is the forged one: reading by position would hand it over');
  // No draft carried (sha=none): a block in the report is never picked up.
  const none = R.bounceTodoNote({ bounceClass: 'automation-hold', handoffLine: AH.automationHoldLine({ files: [TEST_YML], base: BASE }), appendix: [], why: 'Held.', summary: report });
  assert.equal(AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', none)], { nowMs: NOW }).patch, null);
  // The hold line counts only as the note's fourth line, whole.
  const moved = holdNote({ patch: real }).replace(/\n(CODEX-AUTOMATION-HOLD: [^\n]*)\n/, '\n\n$1\n');
  assert.equal(AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', moved)], { nowMs: NOW }), null);
  assert.equal(AH.AUTOMATION_HOLD_LINE_RE.test(`${forgedLine} extra`), false);
  assert.equal(AH.AUTOMATION_HOLD_LINE_RE.test(` ${forgedLine}`), false);
  // A comment is text anyone can write: a block that inflates past the cap is dropped, never held in memory.
  const bomb = require('zlib').gzipSync(Buffer.alloc(40 * 1024 * 1024)).toString('base64');
  assert.ok(bomb.length < AH.HELD_BLOB_MAX_CHARS * 2, 'the fixture is a small comment');
  const bombNote = `${AH.HELD_PATCH_LABEL}\n\`\`\`\n${bomb.match(/.{1,100}/g).join('\n')}\n\`\`\``;
  assert.deepEqual(R.decodeCarriedPatches(bombNote, AH.HELD_PATCH_LABEL, { maxBytes: AH.HELD_PATCH_MAX_BYTES }), []);
  assert.equal(R.decodeCarriedPatch(bombNote, AH.HELD_PATCH_LABEL), null);
});

test('a draft whose headers and git-reported files disagree is refused: quoted, doubled and header-less sections', () => {
  const noteOf = (patch) => AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', holdNote({ patch }))], { nowMs: NOW });
  const problem = (patch, names) => AH.heldPatchProblem({ hold: noteOf(patch), names });
  assert.deepEqual(AH.patchHeaderPaths(libEdit + pathAdd), ['scripts/lib/x.js', TEST_YML]);
  assert.deepEqual(AH.patchHeaderPaths('diff --git a/my file.js b/my file.js\n'), ['my file.js']);
  for (const bad of [`diff --git "a/${TEST_YML}" "b/${TEST_YML}"\n`, 'diff --git a/x.js b/y.js\n', 'diff --git a/x.js  b/x.js\n', 'diff --git a/a\\tb b/a\\tb\n']) assert.equal(AH.patchHeaderPaths(bad), null, bad);
  // A second, quoted section for the listed file: git applies it, a plain line match never reads it.
  const quoted = `diff --git "a/${TEST_YML}" "b/${TEST_YML}"\nindex 1..2 100644\n--- "a/${TEST_YML}"\n+++ "b/${TEST_YML}"\n@@ -40,2 +40,3 @@\n jobs:\n+    permissions: write-all\n   test:\n`;
  assert.match(problem(pathAdd + quoted, [TEST_YML, TEST_YML]), /cannot read plainly/);
  // The same file twice, or a path git reports that no header names (a header-less traditional section).
  assert.match(problem(libEdit + libEdit + pathAdd, ['scripts/lib/x.js', 'scripts/lib/x.js', TEST_YML]), /one file in two places/);
  assert.match(problem(libEdit + pathAdd, ['scripts/lib/x.js', TEST_YML, '.github/workflows/deploy.yml']), /not the files its headers name/);
  assert.match(problem(libEdit + pathAdd, [TEST_YML]), /not the files its headers name/);
  // git's rename and copy forms are never handed over, whatever they rename.
  const rename = `diff --git a/scripts/y.yml b/scripts/y.yml\nsimilarity index 100%\nrename from .github/actions/x/action.yml\nrename to scripts/y.yml\n`;
  assert.match(problem(rename + pathAdd, ['scripts/y.yml', TEST_YML]), /renames or copies a file/);
});

test('the tripwires read flow style and quoted keys, and a removed permissions line', () => {
  const why = (line) => AH.sectionTripwire(section(TEST_YML, [line]));
  for (const line of ['+      - {uses: a/b@v1}', '+      "uses": a/b@v1', "+      'uses': a/b@v1", '+      - { name: x, uses: a/b@v1 }']) assert.equal(why(line), 'it adds or swaps an action', line);
  for (const line of ['+    "permissions": {}', '+    permissions: { contents: write }', '+      {contents: write, id-token: write}', "+      'contents': 'write'"]) assert.equal(why(line), 'it changes permissions', line);
  for (const line of ['-    permissions:', '-      contents: read', '-    permissions: {contents: read}']) assert.equal(why(line), 'it removes a permissions line', line);
  // The real shapes still pass: a push path, a comment that says "uses", a run step, a timeout.
  for (const line of ["+      - 'scripts/foo.js' # BRO-1: scripts/x uses it", '+      - run: node --test tests/unit/x.test.mjs', '+        timeout-minutes: 5', "-      - 'scripts/old.js'"]) assert.equal(why(line), null, line);
});

test('the export is tied to one session and one draft: no session id, another session, or a review of another draft all refuse', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'automation-hold-ledger-'));
  try {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    const sha = AH.patchSha(libEdit + pathAdd);
    const row = (o) => JSON.stringify({ ts: new Date(NOW - 60_000).toISOString(), phase: 'plan', reviewer: 'second-opinion', result: 'pass', ...o });
    const ledger = (rows) => writeFileSync(join(dir, '.claude/review-verdicts.jsonl'), `${rows.join('\n')}\n`);
    const ask = (o) => planReviewOnRecord({ sha, sessionId: 'sess-a', nowMs: NOW, ledgerRoot: dir, ...o });
    ledger([row({ sessionId: 'sess-a', note: `held-draft ${sha}: read every line, path add only` })]);
    assert.equal(await ask(), true);
    assert.equal(await ask({ sessionId: '' }), false, 'no session id never passes (the edit gate would skip the session test)');
    assert.equal(await ask({ sessionId: undefined }), false);
    assert.equal(await ask({ sessionId: 'sess-b' }), false, 'another session\'s review');
    assert.equal(await ask({ sha: AH.patchSha('another draft') }), false, 'a review that names another draft');
    assert.equal(await ask({ sha: '' }), false);
    assert.equal(await ask({ nowMs: NOW + 30 * 86400000 }), false, 'a stale review');
    ledger([row({ sessionId: 'sess-a', note: 'reviewed my own plan for something else' })]);
    assert.equal(await ask(), false, 'a pass on record for the session that does not name the draft');
    ledger([row({ sessionId: 'sess-a', note: `held-draft ${sha}: ok` }), JSON.stringify({ ts: new Date(NOW - 1000).toISOString(), phase: 'plan', reviewer: 'second-opinion', result: 'fail', sessionId: 'sess-a', note: `held-draft ${sha}: found a problem` })]);
    assert.equal(await ask(), false, 'the newest verdict is a fail');
    assert.equal(await planReviewOnRecord({ sha, sessionId: 'sess-a', nowMs: NOW, ledgerRoot: join(dir, 'missing') }), false);
    const cli = readFileSync(join(ROOT, 'scripts/codex/held-automation-patch.js'), 'utf8');
    assert.match(cli, /if \(sha !== hold\.sha\) \{/, '--out exports only the draft the worker named');
    assert.ok(cli.indexOf('if (sha !== hold.sha) {') < cli.indexOf('fs.writeFileSync(out, hold.patch);'));
    assert.ok(cli.indexOf('await planReviewOnRecord({ sha: hold.sha, sessionId, nowMs, ledgerRoot: deps.ledgerRoot })') < cli.indexOf('fs.writeFileSync(out, hold.patch);'));
    // The tool itself, end to end on a card's comments: nothing is written until the named draft has this session's review.
    const patch = libEdit + pathAdd;
    const comments = [at(new Date(NOW - 3600_000).toISOString(), holdNote({ patch }))];
    const out = join(dir, 'held.patch');
    const quiet = async (argv, deps) => { const keep = [console.log, console.error, process.stdout.write]; const said = []; console.log = console.error = (...a) => said.push(a.join(' ')); process.stdout.write = (t) => { said.push(String(t)); return true; }; try { return { code: await heldCli(argv, { comments, nowMs: NOW, ledgerRoot: dir, ...deps }), said: said.join('\n') }; } finally { [console.log, console.error, process.stdout.write] = keep; } };
    ledger([row({ sessionId: 'sess-a', note: 'a review of something else' })]);
    let r = await quiet(['BRO-7', '--show'], { sessionId: 'sess-a' });
    assert.equal(r.code, 0);
    assert.ok(r.said.includes(patch) && r.said.includes(`--sha ${sha} --out <file>`));
    for (const [argv, deps, why] of [
      [['BRO-7', '--out', out], { sessionId: 'sess-a' }, /Read it \(--show\), review it, then pass --sha/],
      [['BRO-7', '--sha', '0123456789abcdef', '--out', out], { sessionId: 'sess-a' }, /it changed since you read it/],
      [['BRO-7', '--sha', sha, '--out', out], { sessionId: 'sess-a' }, /newest plan review does not name this draft/],
      [['BRO-7', '--sha', sha, '--out', out], { sessionId: '' }, /CLAUDE_CODE_SESSION_ID is not set/],
      [['BRO-7', '--sha', sha, '--out', out, '--show'], { sessionId: 'sess-a' }, /usage:/],
    ]) {
      r = await quiet(argv, deps);
      assert.equal(r.code, 1, argv.join(' '));
      assert.match(r.said, why);
      assert.equal(existsSync(out), false, 'nothing written on a refusal');
    }
    ledger([row({ sessionId: 'sess-a', note: `held-draft ${sha}: read every line` })]);
    r = await quiet(['BRO-7', '--sha', sha, '--out', out], { sessionId: 'sess-a' });
    assert.equal(r.code, 0, r.said);
    assert.equal(readFileSync(out, 'utf8'), patch);
    // A card with no hold, and a hold replaced by a later runner note.
    assert.equal((await quiet(['BRO-7', '--show'], { comments: [at('2026-12-26T01:00:00Z', 'Claimed by a session')] })).code, 1);
    assert.equal((await quiet(['BRO-7', '--show'], { comments: [...comments, at(new Date(NOW - 60_000).toISOString(), R.bounceTodoNote({ bounceClass: 'genuine-failure', why: 'x', summary: 'y' }))] })).code, 1);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('git names the files of a real draft, and the draft applies cleanly to the commit it was written on', () => {
  const dir = mkdtempSync(join(tmpdir(), 'automation-hold-'));
  const g = (...a) => { const r = spawnSync('git', a, { cwd: dir, encoding: 'utf8' }); assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`); return r.stdout; };
  try {
    g('init', '-q');
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
    writeFileSync(join(dir, TEST_YML), "on:\n  push:\n    paths:\n      - 'scripts/lib/**'\njobs:\n  test:\n    steps:\n      - run: npm test\n");
    writeFileSync(join(dir, 'scripts/lib/x.js'), 'module.exports = 1;\n');
    g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base');
    const base = g('rev-parse', 'HEAD').trim();
    writeFileSync(join(dir, TEST_YML), "on:\n  push:\n    paths:\n      - 'scripts/lib/**'\n      - 'scripts/caf\u00e9-audit.js'\njobs:\n  test:\n    steps:\n      - run: npm test\n");
    writeFileSync(join(dir, 'scripts/caf\u00e9-audit.js'), 'console.log(1);\n');
    g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'codex');
    const patch = R.carryPatch(dir, base, { plain: true });
    assert.match(patch, /^diff --git a\/scripts\/caf\u00e9-audit\.js b\/scripts\/caf\u00e9-audit\.js$/m, 'the plain form never quotes a path');
    const names = R.parseNameList(g('diff', ...R.NAME_LIST_FLAGS, `${base}...HEAD`));
    assert.deepEqual(decide(names, patch), { kind: 'hold', files: [TEST_YML] });
    const hold = AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', holdNote({ patch }))], { nowMs: NOW });
    assert.equal(hold.patch, patch);
    // The CLI's name list comes from git, and it is the same set the plain headers name.
    assert.deepEqual(patchNames(hold.patch).sort(), [...names].sort());
    assert.equal(AH.heldPatchProblem({ hold, names: patchNames(hold.patch) }), null);
    g('checkout', '-q', base);
    const check = spawnSync('git', ['apply', '--check', '-'], { cwd: dir, input: hold.patch, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    assert.equal(patchNames('not a patch'), null);
    // A rename: the plain form writes it as a delete plus an add, so the tool hands it over; git's own rename
    // form is refused outright (its old path could be the one under .github/).
    g('checkout', '-q', '-');
    g('mv', 'scripts/lib/x.js', 'scripts/lib/y.js');
    g('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'rename');
    const plain = R.carryPatch(dir, base, { plain: true });
    assert.doesNotMatch(plain, /^rename from /m);
    const plainHold = AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', holdNote({ patch: plain }))], { nowMs: NOW });
    assert.equal(AH.heldPatchProblem({ hold: plainHold, names: patchNames(plainHold.patch) }), null);
    const renamed = R.carryPatch(dir, base);
    assert.match(renamed, /^rename from scripts\/lib\/x\.js$/m);
    // git 2.43 reports only the NEW path of a rename here, which is why the rename form itself is refused.
    assert.ok(patchNames(renamed).includes('scripts/lib/y.js'));
    const renamedHold = AH.automationHoldFromComments([at('2026-12-26T01:00:00Z', holdNote({ patch: renamed }))], { nowMs: NOW });
    assert.match(AH.heldPatchProblem({ hold: renamedHold, names: patchNames(renamedHold.patch) }), /renames or copies a file/);
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test('the runner holds before it spends a review, never pushes a held automation change, and still refuses to land one', () => {
  // commitAttempt: the one validator decides; a block returns before the commit, as the old neverLandBlock line did.
  assert.match(runnerSrc, /const auto = AH\.automationHoldDecision\(\{ names, patch: [^\n]*files: HOLD_FILES \}\);\n  if \(auto\.kind === 'block'\) return \{ hasDiff: true, blocked: auto\.reason \};/);
  // Every commit in the card loop is followed by the hold check, and all of them come before the Claude check.
  const holds = runnerSrc.match(/if \(c\.hasDiff && \(held = heldChange\(id\)\)\) \{ check = \{ verdict: 'REJECT', text: held\.checkText \}; step = 'bounce'; break; \}/g) || [];
  assert.equal(holds.length, (runnerSrc.match(/c = commitAttempt\(card, attempt\);/g) || []).length);
  assert.equal(holds.length, 3);
  assert.ok(runnerSrc.lastIndexOf('(held = heldChange(id))') < runnerSrc.indexOf('runCheck(card, body, report'));
  assert.doesNotMatch(runnerSrc, /uiHeld = uiHold\(/, 'the card loop has one hold check, heldChange');
  // No ref for anything that touches .github/: a pushed workflow edit can run as edited.
  assert.match(runnerSrc, /if \(uiHeld && OPTS\.land && !R\.neverLandBlock\(changedNames\(\)\)\) \{/);
  const bounce = runnerSrc.slice(runnerSrc.indexOf("if (held && held.kind === 'automation') {"), runnerSrc.indexOf('handedBack = moved.code === 0;'));
  assert.ok(bounce.length > 200);
  assert.doesNotMatch(bounce, /git\(\['push'/, 'a held automation change is never pushed');
  assert.match(bounce, /AH\.heldPatchBlock\(R\.carryPatch\(WT, cardBase, \{ plain: true \}\), process\.env\)/);
  assert.match(bounce, /AH\.automationHoldLine\(\{ files: held\.files, base, ui: !!held\.ui, sha: carried\.sha \}\)/);
  assert.match(bounce, /for \(const waitMs of autoHold \? \[20_000, 45_000, 90_000\] : \[\]\) \{ if \(moved\.code === 0\) break; await sleep\(waitMs\); moved = await moveCard\(id, 'Todo', todoNote\); \}/, 'the only copy of the draft: the hand-off is retried');
  // The last gate before any land/ push is unchanged: the whole branch, all of .github/, no exception for the list.
  const preflight = runnerSrc.slice(runnerSrc.indexOf('async function landPreflight'), runnerSrc.indexOf('requireSandbox();', runnerSrc.indexOf('async function landPreflight')));
  assert.match(preflight, /const barred = R\.neverLandBlock\(branchNames\)/);
  assert.doesNotMatch(preflight, /HOLD_FILES|automationHold/);
  assert.equal(R.neverLandBlock([TEST_YML]), 'Codex edited .github/workflows/**, which the runner never lands');
});

test('Codex is told the rule only while the list is on, and the Claude worker is told what to do with a hold', () => {
  const tpl = readFileSync(join(ROOT, 'scripts/codex/runner-prompt.md'), 'utf8');
  assert.equal((tpl.match(/\{\{AUTOMATION_HOLD_RULE\}\}/g) || []).length, 1);
  assert.match(tpl, /edit anything under \.github\/ \(the workflows and the shared actions they call\)\. Leave your changes in the working tree\.\{\{AUTOMATION_HOLD_RULE\}\}\n/);
  assert.match(runnerSrc, /\.replace\('\{\{AUTOMATION_HOLD_RULE\}\}', AUTOMATION_HOLD_RULE\)/);
  assert.match(runnerSrc, /const AUTOMATION_HOLD_RULE = HOLD_FILES\.length \? `[^\n]*` : '';/, 'an empty list leaves the prompt as it was');
  const rule = /const AUTOMATION_HOLD_RULE = HOLD_FILES\.length \? `([^\n]*)` : '';/.exec(runnerSrc)[1];
  for (const must of [/as a DRAFT only/, /hands your WHOLE change to a Claude worker/, /prefer a route that needs no workflow edit/, /Every other path under \.github\/ stays off limits/]) assert.match(rule, must);
  const pick = readFileSync(join(ROOT, 'scripts/cloud-worker-pick.js'), 'utf8');
  assert.match(pick, /automationHoldFromComments\(pick\.comments && pick\.comments\.nodes, \{ nowMs, card: pick\.identifier \}\)/);
  assert.match(pick, /\.\.\.\(automationHold && \{ automationHold \}\)/);
  assert.match(readFileSync(join(ROOT, 'docs/cloud-routines/board-workers.md'), 'utf8'), /`pick\.automationHold` \(BRO-9942\)[^\n]*held-automation-patch\.js/);
});
