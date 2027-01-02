/**
 * Visual approval helpers (BRO-6241). A worker that changed the website runs
 * /visual-qa, parks the change on visual-hold/<card>, and asks the owner "does
 * this look right?" as a normal DECISION NEEDED card. The CI lander
 * (scripts/visual-approval-land.js) ships it once the owner taps Approve.
 * Signing lives in src/lib/owner-decision-link.js (visualMac / hasVisualApproval).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const link = require('../../src/lib/owner-decision-link.js');

const REPO = 'thomaspryor/Broadwayscore';
const MAX_OPEN = 8;
// The email shows 1 picture and at most 2 more links, so a card never needs more than 3 shots.
const MAX_CROPS = 3;
// Email thumbnails: Gmail's image proxy drops huge or oddly-typed images (BRO-7486: a 360 x 152,120 px, 13.7 MB PNG).
const GIT_TIMEOUT_MS = 120 * 1000;
// Screenshot evidence pushes can transfer large blobs from a partial clone.
const GIT_PUSH_TIMEOUT_MS = 10 * 60 * 1000;
const THUMB_MAX_BYTES = 300 * 1024;
const THUMB_MAX_WIDTH = 600;
const THUMB_MAX_HEIGHT = 1200;
const THUMB_PREFIX = 'thumb_';
const QUESTION_LABEL_MAX = 100;

function git(args, opts = {}) {
  // BRO-10105: bounded, because in a blobless checkout a diff downloads files.
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], timeout: args[0] === 'push' ? GIT_PUSH_TIMEOUT_MS : GIT_TIMEOUT_MS, ...opts }).trim();
}

/** Rebase-stable id of what `head` changes relative to `base`  (land squashes and rebases, so a commit sha would not survive). --verbatim, not --stable: --stable ignores whitespace inside lines, so a re-pushed hold branch with a changed string literal would still match. */
function patchId(base, head, cwd) {
  const diff = git(['diff', '--binary', `${base}...${head}`], { cwd });
  return patchIdOfDiff(diff, cwd);
}
/** patch-id of an already-read diff (BRO-9473: two-tree diffs need no shared history). */
function patchIdOfDiff(diff, cwd) {
  if (!diff) return null;
  const out = execFileSync('git', ['patch-id', '--verbatim'], { input: diff, encoding: 'utf8', cwd, maxBuffer: 256 * 1024 * 1024 }).trim();
  return out ? out.split(/\s+/)[0] : null;
}

/**
 * Files in `range` that can change how the site looks: the push gate's UI path
 * pattern (kept in sync with the hook by headless-dispatchability's test), minus
 * code files whose diff is copy-only. Data, scraper, lib and script changes are
 * never visual, even when the page they feed looks different afterwards: the
 * existing components render the new data, so there is nothing for the owner to judge.
 * Fails closed: a diff error keeps the file.
 */
function scopedChangedFiles(cwd, re) {
  try {
    const gate = path.join(__dirname, 'review-gate.mjs');
    if (!fs.existsSync(gate)) return null;
    const out = JSON.parse(execFileSync('node', [gate, '--query=changed-files', `--repo=${cwd}`, '--ref=HEAD', `--pattern=${re.source}`], { encoding: 'utf8', cwd, stdio: ['ignore', 'pipe', 'ignore'] }));
    return Array.isArray(out.files) && !out.error ? out.files : null;
  } catch { return null; }
}

function visualSurfaceFiles(range, cwd) {
  const { UI_PATH_RE } = require('./headless-dispatchability.js'); // lazy: that module requires this one
  const { filterFiles } = require('./visual-text-only-diff.js');
  let files;
  try {
    // Same own-merge-scoped query the push gate uses, so on a shared local main another session's
    // already-merged .tsx commit does not count as this change's. Falls back to the plain diff.
    files = range === 'origin/main...HEAD' ? scopedChangedFiles(cwd, UI_PATH_RE) : null;
    if (!files) files = git(['diff', '--name-only', range], { cwd }).split('\n').filter((f) => UI_PATH_RE.test(f));
  } catch {
    return ['(could not diff against main)']; // fail closed: when unsure, the owner may be asked
  }
  const afterText = filterFiles(range, files, (r, f) => git(['diff', r, '--', f], { cwd }));
  // BRO-7849: same second exemption as .claude/hooks/pre-push-visual-gate.sh (non-rendering .tsx edits), so the two never disagree.
  return require('./visual-render-impact.js').filterRange(range, afterText, cwd);
}

/** A hold is settled when its fetch failed or its diff against main is empty. */
function holdSettled({ fetchOk, patchIdValue }) {
  return !fetchOk || patchIdValue === null;
}

const holdBranch = (id) => `visual-hold/${String(id).toLowerCase()}`;

// BRO-9065: UI work waiting on the owner's yes used to live only in the cloud container, so a reclaimed container
// lost it (BRO-7692, 2026-11-17: four reviewed commits gone). visual-qa parks the committed branch on parked/<branch>.
// parked/** triggers no workflow (land.yml runs on land/**, visual-identical-ci on visual-hold/**) and never lands.
const PARK_PREFIX = 'parked/';
/** The parked ref for a branch, or null when the branch must not be parked (main, detached, a land/hold/evidence ref). */
function parkRef(branch) {
  const b = String(branch || '').trim();
  if (!b || b === 'HEAD' || b === 'detached' || b === 'main' || /^(land|visual-hold|visual-evidence|parked)\//.test(b)) return null;
  return PARK_PREFIX + b.replace(/[^A-Za-z0-9._/-]/g, '-');
}
/**
 * Push HEAD to parked/<branch> so committed work survives the container. Best effort: never throws.
 * --no-verify: the repo pre-push lint gates guard landing; a park is not a landing and must not be lost to a lint run.
 * rev: the commit to save (a caller that checked one exact commit passes its sha, so a later commit cannot slip in).
 * -> { ok, ref, reason }
 */
function parkHeld({ cwd = process.cwd(), branch = null, rev = 'HEAD', run = git } = {}) {
  let b = branch;
  try { if (!b) b = run(['branch', '--show-current'], { cwd }); } catch { b = ''; }
  const ref = parkRef(b);
  if (!ref) return { ok: false, ref: null, reason: `branch "${b || 'detached'}" is not one that gets parked` };
  try {
    if (run(['rev-list', '--count', `origin/main..${rev}`], { cwd }) === '0') return { ok: false, ref, reason: 'no commits ahead of main (commit the change first)' };
  } catch { /* no origin/main locally: push anyway */ }
  // Never force (ship-check BRO-9065): a parked ref may be another container's only copy. A fast-forward updates it;
  // a diverged tip (amend, rebase, a same-named branch elsewhere) gets its own ref named after this HEAD instead.
  let target = ref;
  try {
    const remote = (run(['ls-remote', 'origin', `refs/heads/${ref}`], { cwd }) || '').split(/\s+/)[0];
    if (remote) {
      let ff = false;
      try { run(['merge-base', '--is-ancestor', remote, rev], { cwd }); ff = true; } catch { ff = false; }
      if (!ff) target = `${ref}-${run(['rev-parse', '--short=10', rev], { cwd })}`;
    }
  } catch { /* ls-remote failed: the plain push below fails safe (no force) */ }
  try {
    run(['push', '--no-verify', '--quiet', 'origin', `${rev}:refs/heads/${target}`], { cwd });
    return { ok: true, ref: target, reason: null };
  } catch (e) {
    return { ok: false, ref, reason: String((e && (e.stderr || e.message)) || e).trim().split('\n')[0] };
  }
}
const evidenceBranch = (id) => `visual-evidence/${String(id).toLowerCase()}`;
const rawUrl = (branch, file) => `https://raw.githubusercontent.com/${REPO}/${branch}/${file}`;

function walkImages(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkImages(full));
    else if (/\.(png|jpe?g)$/i.test(e.name)) out.push(full);
  }
  return out;
}

/** Element crops first (tight to the change), else full-page shots; capped. Phone-width shots lead (the owner reads on a phone). */
function pickCrops(dir) {
  if (!fs.existsSync(dir)) return [];
  const all = walkImages(dir).sort();
  const crops = all.filter((f) => path.basename(f).includes('__'));
  const list = crops.length ? crops : all;
  const phone = (f) => (/(^|[^0-9])(414|390|375|360)([^0-9]|$)/.test(path.basename(f)) ? 0 : 1);
  return [...list].sort((a, b) => phone(a) - phone(b)).slice(0, MAX_CROPS);
}

/**
 * The owner must be shown the UI that changed. Element crops (names contain "__") are taken of the
 * selectors the worker passed to visual-qa --elements; a request that only has whole-page shots shows
 * the owner a page where the change may not even be on screen (BRO-7486: the evidence was
 * /browse pages while the change lived in a panel that opens after a tap). Returns a reason string or null.
 */
function cropCoverageProblem(crops) {
  const list = Array.isArray(crops) ? crops : [];
  if (list.some((f) => path.basename(f).includes('__'))) return null;
  return 'no element crop of the changed UI. All screenshots are whole pages, which may not show what changed (a panel that opens after a tap, a sheet, a modal). Re-run node scripts/visual-qa.mjs with --elements "<selector of the changed component>" (open the panel first if it needs a tap), or pass --page-shots-ok="<why whole pages show the change>" if the change really is page-wide.';
}

const JARGON_RE = /\b(code[- ]?split\w*|lazy[- ]?load\w*|dynamic import\w*|hydrat\w*|bundle\w*|refactor\w*|tree[- ]?shak\w*|memoiz\w*|ssr|ssg|rsc|prop[- ]drill\w*|css[- ]in[- ]js|z-index|regex|typescript|tsx|jsx|webpack|next\.?js|a11y)\b/i;

/** --what becomes the owner's question ("Does the change to <what> look right?"): plain words describing what they will SEE, no jargon, one phrase. */
function whatProblem(what) {
  const w = String(what || '').trim();
  const words = w.split(/\s+/).filter(Boolean);
  if (words.length < 3) return 'too short. Say in a plain phrase what the owner will see, e.g. "the star rating panel on a show page".';
  if (/[;:]/.test(w)) return 'contains a semicolon or colon. Use one plain phrase for what the owner will see, not a list of reasons.';
  if (/\([^)]*\)|[\\`<>{}]|\bref\b/i.test(w)) return 'contains brackets, code characters or a ref. Plain words only.';
  const j = JARGON_RE.exec(w);
  if (j) return `uses a developer term ("${j[0]}"). Describe what the owner will see instead, e.g. "the rating panel that opens when you tap a show".`;
  if (/\bno visual change\b/i.test(w)) return 'says there is no visual change. If nothing looks different, say so in the summary and do not ask; otherwise describe what looks different.';
  return null;
}

/** Small JPEG for the email: top of the shot only (full-page shots can be 150,000 px tall), downscaled, under THUMB_MAX_BYTES. */
async function makeEmailThumb(srcAbs, outAbs) {
  const sharp = (await import('sharp')).default; // dynamic import: the morning digest walks require() chains and must not see an npm package here
  const meta = await sharp(srcAbs, { limitInputPixels: false }).metadata();
  const h = Math.min(meta.height, THUMB_MAX_HEIGHT);
  let width = Math.min(meta.width, THUMB_MAX_WIDTH);
  let buf;
  const startWidth = width;
  for (const q of [80, 70, 60, 50, 40]) {
    width = startWidth;
    for (; ; width = Math.round(width * 0.8)) {
      buf = await sharp(srcAbs, { limitInputPixels: false })
        .extract({ left: 0, top: 0, width: meta.width, height: h })
        .resize({ width, withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: q, mozjpeg: true })
        .toBuffer();
      if (buf.length <= THUMB_MAX_BYTES || width <= 200) break;
    }
    if (buf.length <= THUMB_MAX_BYTES) break;
  }
  fs.writeFileSync(outAbs, buf);
  return { bytes: buf.length, cropped: h < meta.height };
}

// thumb_<full file name>.jpg, so the full-size name is recoverable from the thumbnail URL without guessing the extension.
const thumbName = (fullName) => `${THUMB_PREFIX}${fullName}.jpg`;
/** The full-size screenshot a thumbnail URL stands for (the evidence commit holds both). Null when the URL is not a thumbnail. */
function fullUrlForThumb(url) {
  const m = /^(.*\/)thumb_(.+\.(?:png|jpe?g))\.jpg$/i.exec(String(url || ''));
  return m ? `${m[1]}${m[2]}` : null;
}

/** What the session must do next, printed after a request: the owner reads the chat, not the card, so the crops go inline (SendUserFile, display render) in the same reply. */
function showInlineHint(crops, cwd = process.cwd()) {
  const files = crops.map((f) => path.resolve(cwd, f));
  return `SHOW THEM NOW, in your next reply: SendUserFile files=${JSON.stringify(files)} display="render" status="normal" (one call). Saying "screenshots" without showing them is the failure. If the owner is in this chat, their plain "yes" / "Approved" is the approval: push land/<name> yourself instead of waiting for a tap.`;
}

function flatName(dir, file) {
  return (() => {
    const n = path.relative(dir, file).replace(/[\\/]+/g, '_').replace(/[^A-Za-z0-9._-]/g, '-');
    const ext = (/\.(png|jpe?g)$/i.exec(n) || [''])[0];
    // Keep the extension when cutting: the thumbnail URL has to map back to the full-size file.
    return n.length > 110 ? n.slice(0, 110 - ext.length) + ext : n;
  })();
}

function labelFor(name) {
  return name.replace(/^thumb_/, '').replace(/\.(png|jpe?g)(\.jpg)?$/i, '').replace(/__/g, ' ').replace(/[_-]+/g, ' ').replace(/\|/g, ' ').trim().slice(0, 80) || 'Screenshot';
}

/** The email needs one picture, not five: prefer a phone-width shot (the owner reads on a phone), else the first. */
function pickEmailImage(evidence) {
  const list = Array.isArray(evidence) ? evidence : [];
  return list.find((e) => /\b(414|390|375|360)\b/.test(String(e.label))) || list[0] || null;
}

function buildBlock({ what, patch, verdict, hold, evidence, summary, outsideLook = '' }) {
  const clean = String(what || 'the website').replace(/[\r\n|()]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, QUESTION_LABEL_MAX);
  const tag = link.visualBinding(patch, verdict);
  const checked = String(summary || 'the automatic visual check passed at phone, tablet and desktop widths').replace(/[\r\n]+/g, ' ').slice(0, 160);
  // On the recommendation line because the email and the card show only the lines they know (BRO-10228). Model text: no
  // characters or labels the block's own parser reads.
  const look = String(outsideLook).replace(/[\r\n|]+/g, ' ').replace(/\b(Option [A-E]|Default|Evidence|DECISION NEEDED|VISUAL-APPROVAL)(?=\s*[:—–-])/gi, '$1,').slice(0, 700);
  return [
    // person-hold-ok: a visual design change; taste is the owner's call
    `DECISION NEEDED: Does the change to ${clean} look right? (ref ${tag})`,
    'Why this is your call: It changes how the website looks, and only you can judge that. The automatic checks already ran.',
    'Option A — Approve: the change goes live by itself in about 20 minutes / if something looks off, it stays live until it is fixed',
    'Option B — Reject: nothing changes on the site / the fix waits until the work is redone',
    `My recommendation: Approve, because ${checked}.${look ? ` ${look}` : ''}`,
    'Default: Nothing ships; the change waits.',
    ...evidence.slice(0, MAX_CROPS).map((e) => `Evidence: ${e.label} | ${e.url}`),
    `VISUAL-APPROVAL: patch=${patch} verdict=${verdict} hold=${hold}`,
  ].join('\n');
}

/**
 * Commit holding the screenshots, built with plumbing so the working tree and index are untouched.
 * BRO-8462: `parent` is the held tip the owner is shown. It keeps that exact commit reachable from the
 * evidence branch after the hold is force-pushed by a rebase, so the lander can check (against the signed
 * patch id) what was approved and carry the approval over when only diff context moved.
 */
function buildEvidenceCommit(files, cwd, message, parent = null) {
  const entries = files.map(({ name, abs }) => `100644 blob ${git(['hash-object', '-w', abs], { cwd })}\t${name}`).join('\n');
  const tree = execFileSync('git', ['mktree'], { input: `${entries}\n`, encoding: 'utf8', cwd }).trim();
  const parents = parent ? ['-p', parent] : [];
  return git(['-c', 'user.name=visual-approval', '-c', 'user.email=visual-approval@users.noreply.github.com', 'commit-tree', tree, ...parents, '-m', message], { cwd });
}

/**
 * BRO-8462: what a change changes, with diff context and line numbers left out. A rebase that only moved the
 * lines around the change (a conflict resolved in a neighbouring line, main moving underneath) keeps the same
 * signature; any added, removed or edited line in ANY file (UI or not), or a hunk moved to another function, changes
 * it. Residual: a line reordered inside the same function keeps it (the evidence-parent check still binds the MAC). Pure: takes `git diff -U0` text.
 */
function changeSignatureOfDiff(diffText) {
  const kept = String(diffText || '').split('\n')
    .filter((l) => l && !/^index [0-9a-f]+\.\.[0-9a-f]+/.test(l))
    // Line numbers go; the hunk's enclosing-function heading stays, so a line moved into another function (or
    // file) is a different change. Whitespace inside a line is kept exactly (a class string is content).
    .map((l) => (/^@@ /.test(l) ? l.replace(/^@@ [^@]*@@ ?/, '@@ ') : l).trimEnd());
  if (!kept.length) return null;
  return require('crypto').createHash('sha256').update(kept.join('\n')).digest('hex');
}
function changeSignature(base, head, cwd) {
  return changeSignatureOfDiff(git(['diff', '-U0', '--no-color', '--no-ext-diff', '--binary', `${base}...${head}`], { cwd }));
}

/**
 * BRO-8462: is the held change already in `main` (landed: land.yml rebases, so the hold branch keeps its own
 * commits and still diffs against main)? True when the hold adds nothing, or its diff reverse-applies cleanly to
 * main's tree (every line it adds is there, every line it removes is gone). Uses a throwaway index file, so the
 * working tree and the real index are untouched. Throws on a git error (callers fail closed).
 */
function changeOnMain(holdRef, cwd, main = 'origin/main', { allowNoBase = false } = {}) {
  // Raw output: git() trims, which would cut a trailing blank context line and corrupt the patch.
  const run = (range) => execFileSync('git', ['diff', '--binary', ...range], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } });
  let diff;
  try { diff = run([`${main}...${holdRef}`]); } catch (e) {
    // BRO-8849: a hold forked from a commit main no longer reaches (a shallow checkout, or a base older than the window)
    // has no merge base, so the three-dot diff throws and the Void was refused forever. Only a caller that merely closes
    // an owner question opts in (allowNoBase): it reads the hold's tip commit against its parent. That checks the tip
    // only, so the lander's destructive delete (voidHoldSettled) never opts in and still fails closed here.
    if (!allowNoBase || !/no merge base/i.test(String(e && (e.stderr || e.message)))) throw e;
    // Without a known branch point, the tip is safe to use only when its parent is a root commit.
    // Inspect the raw commit, not rev-list: shallow boundaries can hide real parents from rev-list.
    const parents = (ref) => git(['cat-file', '-p', ref], { cwd }).split('\n').filter((line) => line.startsWith('parent '));
    if (parents(holdRef).length !== 1) throw new Error('hold must have exactly one parent');
    const parent = `${holdRef}^`;
    if (parents(parent).length !== 0) return false;
    const names = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', parent, holdRef], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean);
    if (!names.length) return false;
    try {
      execFileSync('git', ['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', holdRef, main, '--', ...names], { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
      return true;
    } catch (err) {
      if (err.status === 1) return false;
      throw err;
    }
  }
  if (!diff.trim()) return true;
  // BRO-10105: in a blobless checkout `apply` needs main's copy of these files, and a failed lazy fetch there would read
  // as "not on main". Diffing them first fetches the blobs and throws if they cannot be read.
  const touched = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', `${main}...${holdRef}`], { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: GIT_TIMEOUT_MS }).split('\0').filter(Boolean);
  execFileSync('git', ['--literal-pathspecs', 'diff', '--binary', '--no-ext-diff', main, holdRef, '--', ...touched], { cwd, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'ignore', 'pipe'], timeout: GIT_TIMEOUT_MS });
  const os = require('os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'va-onmain-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    execFileSync('git', ['read-tree', main], { cwd, env, stdio: ['ignore', 'ignore', 'pipe'] });
    try { execFileSync('git', ['apply', '--cached', '--check', '-R'], { cwd, env, input: diff, stdio: ['pipe', 'ignore', 'ignore'] }); return true; } catch { return false; }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/**
 * BRO-8849: the held change shipped as its own commit on main (land.yml rebases it) and later work then edited the same
 * lines, so reverse-applying the hold to main's tree no longer works even though the change is live. True when a commit
 * on `main` since `sinceSec` names the card and changes exactly the lines the hold changes (same signature, -U0).
 * Used only to close an owner question; never to delete a hold. Throws on a git error (callers fail closed).
 */
// BRO-8849: how far back a shallow (CI) checkout of main is deepened for a Void: 6 hours before the ask, because
// `request` rebases onto current main just before it asks. BRO-10105: the deepen is blobless now, so the 16-hour cap a
// full fetch needed is gone; it cut the hold's branch point out of a next-day Void (BRO-9241, BRO-9949). Asks older than
// 2 days never deepen (GitHub answers, void-stale-hold.js), so 54 hours covers every ask that does.
const SHALLOW_WINDOW_MAX_SEC = 54 * 3600;
function shallowWindowStart(sinceSec, nowSec = Math.floor(Date.now() / 1000)) {
  return Math.max(sinceSec - 6 * 3600, nowSec - SHALLOW_WINDOW_MAX_SEC);
}
function landedSameChange(holdRef, issueId, sinceSec, cwd, main = 'origin/main', { signedPatch = null } = {}) {
  const id = String(issueId || '').replace(/[^A-Za-z0-9-]/g, '');
  if (!id) return false;
  // BRO-9061: the proof is the hold's WHOLE range against main, never its tip alone. A two-commit hold whose last commit
  // landed on its own would otherwise read as shipped. One named main commit must carry the whole range's signature
  // (a hold that shipped as several commits and was edited since is refused: composing per-commit signatures is unsound
  // because other sessions' commits interleave on main).
  let want;
  try { want = changeSignature(main, holdRef, cwd); } catch (e) {
    if (!/no merge base/i.test(String(e && (e.stderr || e.message)))) throw e;
    // No merge base (a shallow depth-2 fetch): the range cannot be read, so the tip stands in for it only when the tip
    // IS the whole signed change (the card's signed patch is over the whole range). Without a signed patch: no proof.
    const tip = patchId(`${holdRef}~1`, holdRef, cwd);
    if (!signedPatch || !tip || tip !== signedPatch) return false;
    want = changeSignature(`${holdRef}~1`, holdRef, cwd);
  }
  if (!want) return false;
  const named = new RegExp(`\\b${id}(?![0-9])`, 'i');
  // --max-age, never --since=@N: git reads @N below 100000000 as a date ("@1" = the 1st of this month, now), which
  // dropped real commits (on Jan 1 2027, ones a second old). --max-age is the raw epoch, 0 included (BRO-10434).
  const maxAge = `--max-age=${Math.max(0, Math.floor(Number(sinceSec)) || 0)}`;
  // One log call, filtered here: main takes ~1,400 commits a day, so a process per commit would blow the job limit.
  const log = git(['log', main, maxAge, '--no-merges', `--grep=${id}`, '-i', '--format=%H%x00%s%n%b%x1e'], { cwd });
  const recs = log.split('\x1e').map((rec) => { const [sha, msg] = rec.trim().split('\x00'); return { sha, msg: msg || '' }; }).filter((r) => r.sha);
  // A later `git revert` of the shipping commit (its message names the card and quotes the sha) means the change is NOT
  // on main: that commit must not prove it. A hand-written "Revert ..." subject naming the card counts the same way.
  // The revert may not name the card (a hand edit of the message), so its commits come from their own log call.
  const revLog = git(['log', main, maxAge, '--grep=This reverts commit', '--format=%B%x1e'], { cwd });
  const reverted = [...revLog.matchAll(/This reverts commit ([0-9a-f]{7,40})/gi)].map((m) => m[1].toLowerCase());
  let unread = null;
  for (const { sha, msg } of recs) {
    if (!named.test(msg)) continue;
    if (/^revert\b/i.test(msg) || reverted.some((r) => sha.toLowerCase().startsWith(r))) continue;
    let sig = null;
    try { sig = changeSignature(`${sha}~1`, sha, cwd); } catch (e) { unread = e; continue; }
    if (sig && sig === want) return true;
  }
  // A candidate that could not be read is not a "no" (callers fail closed either way, with a different message).
  if (unread) throw unread;
  return false;
}

/** BRO-8462: what an "Owner decision" Chose: label means. approve | reject | void | own. */
function answerKind(chose) {
  const c = String(chose || '').trim();
  if (/^(Approved|Option A: approve)\b/i.test(c)) return 'approve';
  if (/^(Rejected|Option B: reject)\b/i.test(c)) return 'reject';
  if (/^Void\b/i.test(c)) return 'void';
  return 'own';
}

/**
 * BRO-8462: how the latest ask was answered, from the newest "Owner decision" comment on or after it
 * (recordAnswer's shape: the email tap, a chat answer, or the lander's void). null when there is none.
 * A Void is "closed without an approval", never a rejection: only 'reject' may delete a held change.
 */
function latestVisualAnswer(comments, sinceMs = 0) {
  const rows = (comments || []).map((c) => ({ t: new Date(c.createdAt).getTime(), body: link.unescapeMarkdown(c.body || '').trim() }))
    .filter((r) => /^\*\*Owner decision\*\* \((?:answered by the owner|closed without an owner tap) through /.test(r.body))
    .filter((r) => !(r.t < sinceMs))
    .sort((a, b) => (b.t || 0) - (a.t || 0));
  if (!rows.length) return null;
  const chose = ((/^\s*Chose:\s*(.+)$/m.exec(rows[0].body) || [])[1] || '').trim();
  return { kind: answerKind(chose), at: rows[0].t };
}

// Comment markers the lander writes. The MAC-bearing suffix is added by the lander (it holds the secret);
// the status command below matches the prefixes only, so a worker without the secret can still read the state.
const MARK = {
  landed: 'Visual approval landed VQL',
  expired: 'Visual approval expired VQX',
  cleaned: 'Visual approval cleaned VQC',
  void: 'Visual approval void VQV',
  stale: 'Visual approval stale VQS',
  unverified: 'Visual approval unverified VQU',
  approved: 'Visual approval ref VQA',
  // BRO-7495: written by visual-identical-record.yml (a signed before/after result) and by the lander (an auto-ship). Neither is owner activity.
  ciResult: 'Visual CI result VQK',
  auto: 'Visual auto-ship VQM',
};
const STALE_APPROVAL_MS = 45 * 60 * 1000;

/** The evidence commit sha the card's screenshot URLs name (the branch can be force-pushed after the owner was emailed). */
function evidenceSha(description) {
  // Only Evidence lines count (a URL elsewhere in the body is free text), and the last one wins (an older ask's lines stay above a newer block).
  const re = /raw\.githubusercontent\.com\/thomaspryor\/Broadwayscore\/([0-9a-f]{40})\//i;
  const shas = String(description || '').split('\n').filter((l) => /^\s*(?:[-*>]\s+)?\**Evidence\**\s*:/i.test(l)).map((l) => re.exec(l)).filter(Boolean);
  return shas.length ? shas[shas.length - 1][1].toLowerCase() : null;
}

/** The owner approved exactly this check only when it passed and is the very file the approval was bound to. */
function checkVerdict(raw, expectedHash) {
  let v;
  try { v = JSON.parse(raw); } catch { return { ok: false, why: 'verdict.json is missing or not valid JSON' }; }
  if (!v || v.overallPass !== true) return { ok: false, why: 'the visual check in verdict.json did not pass' };
  if (!v.contentHash || String(v.contentHash) !== String(expectedHash)) return { ok: false, why: 'verdict.json is not the check the owner approved (contentHash differs)' };
  return { ok: true };
}

/**
 * BRO-8462: may an approval of the signed patch ship a hold that a rebase rewrote? Only when the approved tip
 * (the evidence commit's parent) really is the signed patch, and the hold changes exactly the same lines in
 * every file (UI or not); only diff context and line numbers may differ. Pure. Shared by request (before it
 * suppresses a new ask) and the lander (before it ships), so both apply the same rule.
 */
function carryOverOk({ signedPatch, approvedTipPatch, approvedSig, currentSig }) {
  return Boolean(signedPatch && approvedTipPatch === signedPatch && approvedSig && currentSig && approvedSig === currentSig);
}

// A waiting ask this close to the lander's 14-day expiry is not reused: it would expire right after the new tip
// was pushed under it, and the owner would see nothing new.
const REUSE_ASK_MAX_AGE_MS = 12 * 24 * 60 * 60 * 1000;

/**
 * BRO-8462 (one ask per card): what a new request on a card that already holds an ask should reuse.
 * 'approval': the owner approved the latest ask and it has not shipped (or the lander voided it only because
 * the hold moved). 'open-ask': the latest ask is still waiting and not near expiry. Either way, when the new tip
 * passes carryOverOk, only the hold is updated and the owner is not asked again. null: ask as usual.
 */
function reuseExistingAsk({ state, approvedOnCard, askedAt = 0, now = Date.now() }) {
  if (state === 'approved' || (state === 'void' && approvedOnCard)) return 'approval';
  if (state === 'waiting' && askedAt > 0 && now - askedAt < REUSE_ASK_MAX_AGE_MS) return 'open-ask';
  return null;
}

// An OWNER-CLEARED comment that opens with the marker. The two unattended writers (the settled-elsewhere check,
// BRO-9290, and the owner-hold sweep, BRO-6852) never close a visual ask: they do not look at the pictures.
const CLEARED_COMMENT_RE = /^\s*(?:[-*][ \t]+)?(?:\*\*|__)?OWNER-CLEARED\s*:/i;
// "Not now, ask again Jan 18" puts the question off; it does not close it.
const PUT_OFF_RE = /\bask(?:ed)? (?:him |her |them |the owner |tom )?again\b(?! this)|\bnot now\b|\b(?:revisit|snoozed?|postponed?)\b|\b(?:RECHECK-AFTER|NOT-BEFORE)\b/i;
const NO_REASK_RE = /\b(?:not|never|don't|no need to) (?:be )?ask(?:ed)?\b[^.\n]*\bagain\b/gi;
// Any later question to the owner ends a clearing: a new screenshot ask, the gate's own tag post, or a written question.
const LATER_ASK_RE = /^(?:Asked the owner to look at|Waiting on your approval)|^[ \t#>*_-]*DECISION NEEDED\b/im;
const UNATTENDED_CLEAR_RE = /BRO-9290 check|BRO-6852 owner-hold sweep/i;

/**
 * BRO-10568: the newest clearing written after the latest "Asked the owner" comment, or null. A session that looked at the
 * change and judged it is not the owner's question closes the ask; a later ask reopens it. Ordered by createdAt
 * when every comment has one, else by position (oldest first, as headless-dispatchability passes plain bodies).
 */
function visualAskClearing(comments) {
  const list = (comments || []).filter(Boolean).slice();
  if (list.every((c) => Number.isFinite(Date.parse(c.createdAt)))) list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  let asked = false; // no screenshot ask, nothing to clear: other owner questions have their own rules (commentClearsOwnerGate)
  let found = null;
  for (const c of list) {
    const t = link.unescapeMarkdown(c.body || '').trim();
    const clears = CLEARED_COMMENT_RE.test(t);
    if (!clears && LATER_ASK_RE.test(t)) found = null;
    if (/^Asked the owner to look at/.test(t)) asked = true;
    else if (asked && clears && !UNATTENDED_CLEAR_RE.test(t) && !PUT_OFF_RE.test(t.replace(NO_REASK_RE, ''))) found = c;
  }
  return found;
}

/**
 * Where a visual request stands, from the card alone (no secret needed).
 * waiting | approved (tapped, lander has not pushed yet) | landed | rejected | answered (own words) | void | unverified | expired | cleared | none
 */
function classifyStatus(description, comments) {
  if (!link.parseVisualApproval(description)) return 'none';
  // A card can be asked again after an expiry or a redo: only comments from the latest ask describe the current request.
  const all = comments || [];
  const askedAt = all.filter((c) => /^Asked the owner to look at/.test(link.unescapeMarkdown(c.body || '').trim())).map((c) => new Date(c.createdAt).getTime()).filter(Number.isFinite).sort((a, b) => b - a)[0];
  const current = askedAt ? all.filter((c) => !(new Date(c.createdAt).getTime() < askedAt)) : all;
  const texts = current.map((c) => link.unescapeMarkdown(c.body || ''));
  const has = (prefix) => texts.some((t) => t.includes(prefix));
  if (has(MARK.auto)) return 'auto';
  if (has(MARK.landed)) return 'landed';
  if (has(MARK.expired)) return 'expired';
  if (has(MARK.approved)) {
    if (has(MARK.unverified)) return 'unverified';
    if (has(MARK.void)) return 'void';
    return 'approved';
  }
  // A void closes the ask even when no Approve was ever tapped (the owner said yes in chat and the session shipped it).
  if (has(MARK.void)) return 'void';
  if (/ANSWERED by the owner/.test(description || '')) {
    // BRO-8462: a recorded Void is not a rejection (it read as one and the owner was asked again); own words are their note.
    const answer = latestVisualAnswer(current, askedAt || 0);
    // Only an explicit Reject is a rejection; own words (even "Approved ...", which carries no signature) or no
    // decision comment at all are 'answered': the session reads the owner's words, it never reworks a "no".
    if (answer && answer.kind === 'void') return 'void';
    if (answer && answer.kind === 'reject') return 'rejected';
    return 'answered';
  }
  // Last on purpose: any answer from the owner, before or after the clearing, beats it.
  if (visualAskClearing(current)) return 'cleared';
  return 'waiting';
}

function openVisualRequests(issues) {
  return issues.filter((i) => link.parseVisualApproval(i.description) && /DECISION NEEDED/i.test(i.description || '') && !/ANSWERED by the owner/.test(i.description || '')
    && !visualAskClearing(i.comments && i.comments.nodes));
}

/**
 * BRO-7501: has land-local-check judged the held tip? A hold the owner approves is then shipped by the lander
 * through land.yml; BRO-7494's approved change was refused there (unit-tests-node) because nobody ran the
 * check on the hold tip. Pushes to visual-hold/* never reach the land push hook, so this is the only place.
 * Pure: status is the recorded verdict (clean | new-failures | not-ready | skipped | none | unknown).
 * Advisory by default (CLAUDE.md 19); VISUAL_APPROVAL_LAND_CHECK=strict refuses on none/new-failures/not-ready/skipped
 * unless a non-empty reason is given. -> { action: 'ok'|'warn'|'refuse', message, reason }
 */
const LAND_CHECK_CMD = 'node scripts/lib/land-local-check.js';
function landCheckGate({ status, sha = '', env = {}, okReason = '' }) {
  if (status === 'clean') return { action: 'ok', message: null, reason: null };
  const short = String(sha).slice(0, 10);
  const text = {
    none: `no land-local-check verdict for the held tip ${short}.`,
    'new-failures': `land-local-check found NEW failures on the held tip ${short}; land.yml will refuse it after the owner approves.`,
    'not-ready': `land-local-check could not run on the held tip ${short} (uncommitted edits, no local data: run ./scripts/setup-local-data.sh --link-only, or no node_modules).`,
    skipped: `land-local-check gave up waiting for the land-check mutex on the held tip ${short}.`,
    'timed-out': `land-local-check exceeded its time budget on the held tip ${short}; no complete verdict.`,
    interrupted: `land-local-check was interrupted on the held tip ${short}; no complete verdict.`,
    running: `land-local-check is still running on the held tip ${short}.`,
    unknown: `could not read a land-local-check verdict for the held tip ${short}.`,
  }[status] || `unrecognised land-local-check status "${status}".`;
  const fix = ['timed-out', 'interrupted'].includes(status)
    ? 'Do not repeat the same local run; land.yml must run the full suite.'
    : status === 'running' ? 'Wait for its result; do not start another check.'
      : `Run \`${LAND_CHECK_CMD}\` (related tests plus repo-wide gates; 25 minute total cap, background it), check it exits 0, then re-run request.`;
  const strict = String(env.VISUAL_APPROVAL_LAND_CHECK || '').toLowerCase() === 'strict';
  const blocking = ['none', 'new-failures', 'not-ready', 'skipped', 'timed-out', 'interrupted', 'running'].includes(status); // incomplete runs may hide an earlier new-failures record for the same sha
  if (strict && blocking) {
    if (String(okReason).trim()) return { action: 'warn', message: `WARNING (override: ${String(okReason).trim()}): ${text} ${fix}`, reason: String(okReason).trim() };
    return { action: 'refuse', message: `Refused: ${text} ${fix} Or pass --land-check-ok="<why the check cannot apply>".`, reason: null };
  }
  return { action: 'warn', message: `WARNING: ${text} ${fix}`, reason: String(okReason).trim() || null };
}

module.exports = { visualAskClearing, reuseExistingAsk, carryOverOk, REUSE_ASK_MAX_AGE_MS, changeOnMain, landedSameChange, shallowWindowStart, SHALLOW_WINDOW_MAX_SEC, changeSignature, changeSignatureOfDiff, answerKind, latestVisualAnswer, landCheckGate, LAND_CHECK_CMD, visualSurfaceFiles, pickEmailImage, MARK, STALE_APPROVAL_MS, evidenceSha, checkVerdict, classifyStatus, REPO, MAX_OPEN, git, patchId, patchIdOfDiff, holdSettled, holdBranch, parkRef, parkHeld, PARK_PREFIX, evidenceBranch, rawUrl, pickCrops, cropCoverageProblem, whatProblem, makeEmailThumb, thumbName, fullUrlForThumb, THUMB_MAX_BYTES, THUMB_MAX_HEIGHT, MAX_CROPS, showInlineHint, flatName, labelFor, buildBlock, buildEvidenceCommit, openVisualRequests };
