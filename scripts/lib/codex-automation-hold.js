'use strict';

/**
 * codex-automation-hold.js — the hand-off for a Codex change that edits a listed automation file (BRO-9942).
 *
 * The Codex runner never lands anything under .github/ (codex-runner.js neverLandBlock, BRO-9517), so a
 * card that needed a workflow edit half-landed: Codex landed the rest and left the edit as a REMAINING
 * line for a Claude worker (4 of 205 handed-back cards in two weeks named only test.yml, Dec 2026).
 * Owner decision 2026-12-26: Codex drafts the edit, the WHOLE card is held, a Claude worker checks and
 * lands it. Codex still never lands an automation file.
 *
 * How it stays safe:
 *   - AUTOMATION_HOLD_FILES is the fail-closed allow list. Anything else under .github/ keeps the old
 *     block. An empty list is the off switch for both runner lanes. The list lives here, not in a file
 *     the runner reads from Codex's worktree, and this module is in the trust ladder's protected set
 *     (codex-trust-ladder.js PROTECTED_FILES), so a Codex card can neither widen it mid-attempt nor
 *     land a change to it.
 *   - A held change is never pushed, not even to an inert ref: a branch push that carries a workflow
 *     edit can run that workflow as edited. It travels as text (gzip + base64) in the card's note.
 *   - daily-runner.js landPreflight still refuses any branch that touches .github/. That, and the
 *     Claude worker's own plan review before applying, are the boundary.
 *   - The tripwires below are advisory. They catch the obvious (a draft that reaches for secrets,
 *     tokens, new triggers, permissions or another action) so those keep today's block; they are not
 *     proof a draft is harmless.
 *
 *   automationHoldDecision({ names, patch, files })  none | block | hold; the one validator, used by the
 *                                                    runner on Codex's change and by the CLI on the note
 *   automationHoldLine(...)                          the marker line written into the bounce note
 *   heldPatchBlock(patch, env)                       the note's patch block, or why it cannot be carried
 *   automationHoldFromComments(comments, { nowMs })  the hold on a card -> { files, base, ui, patch, stale, instructions } | null
 *                                                    (cloud-worker-pick.js prints it as pick.automationHold)
 *   heldPatchProblem({ hold, names, files })         why scripts/codex/held-automation-patch.js refuses a hold, or null
 *
 * What a reader trusts in a note: only the four lines the runner writes at its head (marker, heading, bounce
 * class, hold line). Everything below can quote Codex's own report, so the draft is the block whose sha256
 * the hold line names, never just the first block in the note.
 */

const crypto = require('crypto');

const AUTOMATION_HOLD_FILES = Object.freeze(['.github/workflows/test.yml']);
// One whole line, the fourth of the note. sha: the first 16 hex of the carried draft's sha256, or none when no draft is carried.
const AUTOMATION_HOLD_LINE_RE = /^CODEX-AUTOMATION-HOLD: files=(\S+) base=([0-9a-f]{7,40}|unknown) ui=(yes|no) sha=([0-9a-f]{16}|none)$/;
const NOTE_HEADING = '## Codex runner: not landed, left for the Claude worker';
// A hold nobody picked up in this long is stale: main has moved, so the change is redone from the card.
const AUTOMATION_HOLD_MAX_AGE_DAYS = 21;
const HELD_PATCH_LABEL = 'Held change (gzip, base64):';
// Decoded size the CLI will write. Half the infra plan-review gate's own patch-read cap
// (.claude/hooks/infra-plan-review-gate.sh MAX_PATCH_BYTES), so the gate always reads what is applied.
const HELD_PATCH_MAX_BYTES = 512 * 1024;
// The encoded draft's share of a Linear comment. The rest of the note (the hand-off paragraph, the fenced
// check text and Codex report) is under 8,000 characters, so the whole note stays under the 60,000 the carry notes use.
const HELD_BLOB_MAX_CHARS = 48_000;
const CLI = 'node scripts/codex/held-automation-patch.js';

// Lines a draft ADDS to a listed file. Each is [regex, what it is called in the block reason].
const ADDED_LINE_TRIPWIRES = [
  [/\bsecrets\b/i, 'it adds a line that mentions secrets'],
  [/\bGITHUB_TOKEN\b|\bgithub\.token\b/, 'it adds a line that uses the workflow token'],
  [/\bpull_request_target\b|\bworkflow_run\b/, 'it adds a privileged trigger'],
  [/^\s*(?:on|schedule|workflow_dispatch|workflow_call|repository_dispatch|issue_comment|pull_request\w*)\s*:/, 'it adds a trigger'],
  // Block style, flow style ({uses: x}) and quoted keys ("uses": x) alike.
  [/(?:^|[\s{,])["']?permissions["']?\s*:|\bwrite-all\b|(?:^|[\s{,])["']?[a-z-]+["']?\s*:\s*["']?write["']?\s*(?:[,}#].*)?$/, 'it changes permissions'],
  [/(?:^|[\s{,])["']?uses["']?\s*:/, 'it adds or swaps an action'],
];
// Lines a draft REMOVES from a listed file.
const REMOVED_LINE_TRIPWIRES = [
  [/(?:^|[\s{,])["']?permissions["']?\s*:|(?:^|[\s{,])["']?[a-z-]+["']?\s*:\s*["']?(?:read|none)["']?\s*(?:[,}#].*)?$/, 'it removes a permissions line'],
];
// Section headers that mean more than an in-place text edit.
const SECTION_TRIPWIRES = [
  [/^new file mode /m, 'it adds the file'],
  [/^deleted file mode /m, 'it deletes the file'],
  [/^(?:old|new) mode /m, 'it changes the file mode'],
  [/^(?:rename|copy) (?:from|to) /m, 'it renames the file'],
  [/^GIT binary patch$|^Binary files /m, 'it is a binary change'],
];

/** The part of a `git diff` patch that changes one plain-named file ('' when absent, null when ambiguous). */
function patchSection(patch, file) {
  const parts = String(patch || '').split(/^(?=diff --git )/m).filter((p) => p.startsWith('diff --git '));
  const mine = parts.filter((p) => p.split('\n', 1)[0] === `diff --git a/${file} b/${file}`);
  if (mine.length > 1) return null;
  return mine[0] || '';
}

/** Why this section of a patch is not handed over, or null. */
function sectionTripwire(section) {
  if (section == null) return 'the patch changes it more than once';
  if (!section) return 'its change is missing from the patch';
  const head = section.split(/^@@ /m, 1)[0];
  for (const [re, why] of SECTION_TRIPWIRES) if (re.test(head)) return why;
  const added = section.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1));
  for (const line of added) for (const [re, why] of ADDED_LINE_TRIPWIRES) if (re.test(line)) return why;
  const removed = section.split('\n').filter((l) => l.startsWith('-') && !l.startsWith('---')).map((l) => l.slice(1));
  for (const line of removed) for (const [re, why] of REMOVED_LINE_TRIPWIRES) if (re.test(line)) return why;
  return null;
}

/**
 * The one validator. names: every path the change touches (from git, never parsed out of patch text by a
 * regex). patch: the change as `git diff` text. files: the allow list (the runner's --pr mode passes []).
 * -> { kind: 'none' } nothing under .github/
 *    { kind: 'block', reason } today's block; the reason reads like neverLandBlock's so the bounce class stays forbidden-files
 *    { kind: 'hold', files } every .github/ path is listed and no tripwire fired
 */
function automationHoldDecision({ names, patch = '', files = AUTOMATION_HOLD_FILES } = {}) {
  const gh = (Array.isArray(names) ? names : []).map((n) => String(n || '')).filter((n) => n.startsWith('.github/'));
  if (!gh.length) return { kind: 'none' };
  const allowed = new Set(Array.isArray(files) ? files : []);
  const off = gh.filter((n) => !allowed.has(n));
  if (off.length) return { kind: 'block', reason: require('./codex-runner.js').neverLandBlock(off) };
  for (const f of gh) {
    const why = sectionTripwire(patchSection(patch, f));
    if (why) return { kind: 'block', reason: `Codex edited ${f} in a way the runner does not hand to a Claude worker (${why}), and the runner never lands .github/workflows/** itself` };
  }
  return { kind: 'hold', files: gh };
}

/** The name a draft goes by: the first 16 hex of its sha256. The hold line carries it, --show prints it, --out demands it. */
const patchSha = (patch) => crypto.createHash('sha256').update(String(patch || '')).digest('hex').slice(0, 16);

/** The parseable line for the bounce note (one line). ui: the change also touches UI files. sha: patchSha of the carried draft, or none. */
function automationHoldLine({ files, base, ui = false, sha = null }) {
  return `CODEX-AUTOMATION-HOLD: files=${(files || []).join(',')} base=${/^[0-9a-f]{7,40}$/.test(String(base || '')) ? base : 'unknown'} ui=${ui ? 'yes' : 'no'} sha=${/^[0-9a-f]{16}$/.test(String(sha || '')) ? sha : 'none'}`;
}

/** What the Claude worker does with a hold. One paragraph, plain text. */
function automationHoldInstructions({ card = '<this card>', files = [], base = 'unknown', ui = false, hasPatch = true, stale = false, sha = '<sha>' } = {}) {
  const what = `Codex drafted this card's whole change, including ${files.join(', ') || 'an automation file'}, and NOTHING from it has landed (the Codex runner never lands automation files).`;
  if (stale) return `${what} That draft is over ${AUTOMATION_HOLD_MAX_AGE_DAYS} days old, so do the card from scratch; read the draft only as a reference (${CLI} ${card} --show).`;
  if (!hasPatch) return `${what} The draft could not be carried on the card, so do the card from scratch, automation edit included, with your own plan review first.`;
  return `${what} Treat it as an unreviewed first draft, not as reviewed work. 1) Read every line: ${CLI} ${card} --show. `
    + `2) Run /second-opinion on it and record the plan verdict (CLAUDE.md section 18), exactly as if you had written the automation edit yourself, with the draft's name in the note: --note="held-draft ${sha}: <what the review found>". No person in this session? Never type that verdict: write the change yourself with the draft as a reference, and get your plan reviewed with node scripts/gemini/review.js --plan-verdict=<plan file> (board-workers.md, shared infrastructure); skip step 3. `
    + `3) In your worktree: ${CLI} ${card} --sha ${sha} --out <file> && git apply --check <file> && git apply <file>. It was drafted against main at ${base}; if the check fails, do not force it: redo the change by hand with the draft as a reference. `
    + '4) Fix what your review found, run the card\'s checks and /ship-check, then land as usual.'
    + (ui ? ' 5) It also touches UI files: run /visual-qa and get the owner\'s yes with node scripts/visual-approval.js request before landing.' : '');
}

/**
 * The patch block for the note. A change is carried only when nothing in it looks like token material
 * (the encoded blob would hide it from every later redaction) and it fits a Linear comment.
 * -> { block: string[], reason: null, sha } | { block: [], reason }
 */
function heldPatchBlock(patch, env = {}) {
  const R = require('./codex-runner.js');
  const text = String(patch || '');
  if (!text.trim()) return { block: [], reason: 'the runner could not read the change back from git' };
  if (R.looksLikeSecretLeak(text) || R.redactSecrets(text, env) !== text) return { block: [], reason: 'the change looks like it carries token material' };
  if (Buffer.byteLength(text) > HELD_PATCH_MAX_BYTES) return { block: [], reason: 'the change is too large to carry on the card' };
  const block = R.encodeCarriedPatch(text, HELD_PATCH_LABEL, HELD_BLOB_MAX_CHARS);
  return block ? { block, reason: null, sha: patchSha(text) } : { block: [], reason: 'the change is too large to carry on the card' };
}

/**
 * The automation hold on a card, from its Linear comment nodes ({ body, createdAt }).
 * Valid only while it is the newest Codex runner note: a later runner note (a retry that landed part,
 * another bounce) replaces whatever this one said. A "stopped mid-card" note does not: it only says a
 * run ended early, and the hand-off can post its note and then fail to move the card.
 * Only the note's four head lines are read as the runner's; the draft is the block the hold line's sha names.
 * -> { files, base, ui, sha, patch, stale, heldAt, instructions } | null
 */
function automationHoldFromComments(comments, { nowMs = Date.now(), card = '<this card>' } = {}) {
  const R = require('./codex-runner.js');
  const runnerNotes = (Array.isArray(comments) ? comments : [])
    .filter((c) => c && /^(?:<!-- codex-runner|## Codex runner\b)/.test(String(c.body || '')) && !R.isCrashNote(c.body))
    .map((c) => ({ body: String(c.body), t: Date.parse(c.createdAt || '') || 0 }))
    .sort((a, b) => b.t - a.t);
  const newest = runnerNotes[0];
  if (!newest || !R.isCodexBounce(newest.body)) return null;
  const head = newest.body.split('\n', 4);
  const m = head[1] === NOTE_HEADING && head[2] === R.bounceClassLine('automation-hold') ? AUTOMATION_HOLD_LINE_RE.exec(head[3] || '') : null;
  if (!m) return null;
  const files = m[1].split(',').filter(Boolean);
  const sha = m[4] === 'none' ? null : m[4];
  const patch = sha ? R.decodeCarriedPatches(newest.body, HELD_PATCH_LABEL, { maxBytes: HELD_PATCH_MAX_BYTES }).find((t) => patchSha(t) === sha) || null : null;
  const stale = nowMs - newest.t > AUTOMATION_HOLD_MAX_AGE_DAYS * 86400000;
  const ui = m[3] === 'yes';
  return {
    files, base: m[2], ui, sha, patch, stale, heldAt: new Date(newest.t).toISOString(),
    instructions: automationHoldInstructions({ card, files, base: m[2], ui, hasPatch: !!patch, stale, sha: sha || '<sha>' }),
  };
}

/**
 * The path each `diff --git` header of a patch names, in order, or null when any header is not the plain
 * form `diff --git a/P b/P` (a quoted path, or two different paths: git reads those, a line match does not).
 */
function patchHeaderPaths(patch) {
  const out = [];
  for (const line of String(patch || '').split('\n')) {
    if (!line.startsWith('diff --git ')) continue;
    const rest = line.slice('diff --git '.length);
    const p = rest.slice(2, 2 + (rest.length - 5) / 2);
    if ((rest.length - 5) % 2 !== 0 || !p || rest !== `a/${p} b/${p}` || /^"|[\t\r\\]/.test(p)) return null;
    out.push(p);
  }
  return out;
}

/**
 * Why a hold read back from a card must NOT be handed to `git apply`, or null. The note is text anyone with board
 * access could write, so nothing in it is trusted: names are the paths git itself says the patch touches
 * (`git apply --numstat -z`), and the patch goes through the same validator the runner used, against the list as it
 * is NOW (a file taken off the list since stops every older draft of it).
 */
function heldPatchProblem({ hold, names, files = AUTOMATION_HOLD_FILES } = {}) {
  if (!hold) return 'this card has no automation hold (the newest Codex runner note carries no CODEX-AUTOMATION-HOLD line)';
  if (!hold.patch) return 'the hold carries no draft (too large, or withheld), so do the card from scratch';
  if (hold.stale) return `the draft is over ${AUTOMATION_HOLD_MAX_AGE_DAYS} days old, so do the card from scratch (use --show to read it as a reference)`;
  if (Buffer.byteLength(hold.patch) > HELD_PATCH_MAX_BYTES) return 'the draft is larger than this tool hands over';
  if (/^(?:new file mode|new mode|old mode) 120000$/m.test(hold.patch)) return 'the draft adds or changes a symlink';
  if (/^(?:rename|copy) (?:from|to) |^(?:similarity|dissimilarity) index /m.test(hold.patch)) return 'the draft renames or copies a file, which this tool does not hand over';
  // The headers a line match can read and the paths git itself reports must be the same set, each once:
  // a quoted header, a header-less section or a second section for one file would be applied but not checked.
  const heads = patchHeaderPaths(hold.patch);
  const listed = Array.isArray(names) ? names.map(String) : [];
  if (!heads) return 'the draft has a file header this tool cannot read plainly (a quoted path)';
  if (new Set(heads).size !== heads.length || new Set(listed).size !== listed.length) return 'the draft changes one file in two places';
  if ([...heads].sort().join('\n') !== [...listed].sort().join('\n')) return 'the files git reads from the draft are not the files its headers name';
  if (require('./codex-runner.js').looksLikeSecretLeak(hold.patch)) return 'the draft looks like it carries token material';
  const d = automationHoldDecision({ names, patch: hold.patch, files });
  if (d.kind === 'block') return `the draft is not one this tool hands over: ${d.reason}`;
  if (d.kind === 'none') return 'the note says it holds an automation file, but the draft touches none';
  const said = [...hold.files].sort().join(',');
  if ([...d.files].sort().join(',') !== said) return `the note names ${said || 'no file'}, but the draft edits ${d.files.join(', ')}`;
  return null;
}

module.exports = {
  heldPatchProblem,
  AUTOMATION_HOLD_FILES, AUTOMATION_HOLD_LINE_RE, AUTOMATION_HOLD_MAX_AGE_DAYS, HELD_PATCH_LABEL, HELD_PATCH_MAX_BYTES, HELD_BLOB_MAX_CHARS,
  patchSha, patchHeaderPaths, patchSection, sectionTripwire, automationHoldDecision, automationHoldLine, automationHoldInstructions, heldPatchBlock, automationHoldFromComments,
};
