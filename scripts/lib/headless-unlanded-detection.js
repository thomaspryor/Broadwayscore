'use strict';

/**
 * headless-unlanded-detection — BRO-3424: a headless job whose claude-cli
 * process exits 0 gets journaled job-done (success) by bsc-runner.js
 * regardless of whether its work actually reached origin/main. A session
 * that ends its turn with "THIS SESSION: KEEP OPEN — waiting on CI" (or is
 * killed/crashes right after its own merge step) leaves commits sitting on
 * its job worktree branch forever, invisible to every supervisor that reads
 * job-done as "handled" — audit-headless-outcome-rate.js's success rate,
 * dispatch-watchdog's open-task tracking. reconcile-landed-but-open.js
 * catches the OPPOSITE case (landed, but the Linear card is still open);
 * nothing caught "reported done but never landed" until this.
 *
 * Reuses checkLanded()/isAncestor() from landing-verify.js — already the
 * canonical "did it land" ancestry check this repo uses for
 * merge-worktree-to-main.sh, check-prod-deploy.js and the pre-push hook —
 * rather than inventing a second landed-detection heuristic. merge-worktree-
 * to-main.sh always integrates with `git merge` (never squash/rebase —
 * verified against the script 2026-09-15), so a landed job's original commit
 * SHAs remain real ancestors of origin/main, which is what an ancestry check
 * needs to be trustworthy here.
 *
 * WHY job.cwd, NOT a branch name derived from jobId: a resumed job
 * (bsc-reconcile.js / resume-headless-job.js call runJob with isolate:false
 * and the ORIGINAL job's worktree as cwd) mints a brand-new jobId but reuses
 * the OLD job's worktree/branch. Deriving the branch name from the CURRENT
 * jobId would silently miss every resumed job — exactly the highest-risk
 * case (a job that already needed a resume once). dispatch-ledger.js's
 * foldJobs() spreads job-spawned's `cwd` forward into the folded record
 * (job-done carries no cwd of its own), so reading HEAD out of THAT cwd is
 * correct for both a fresh isolated worktree and a reused resume worktree —
 * no branch-name convention to keep in sync with bsc-runner.js at all.
 *
 * The pure classifier (classifyJobDoneLanding) is kept separate from the git
 * I/O (detectJobLanding/findUnlandedJobDoneEntries) per CLAUDE.md rule 15.
 * Never claims 'unlanded' on an inconclusive check (missing worktree,
 * unresolvable HEAD, shallow-graft UNKNOWN) — same fail-safe-toward-
 * not-unlanded direction as checkLanded's own UNKNOWN verdict and
 * reconcile-landed-but-open.js's "absence of evidence is not additive"
 * doctrine.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { checkLanded } = require('./landing-verify.js');
const { JOB_EVENTS, foldJobs } = require('./dispatch-ledger.js');
const { parseLandings, findLanding } = require('./landings-ledger.js');

/**
 * BRO-3873 step 4: sessions now land via land/** + land.yml, which REBASES
 * the branch before its fast-forward push — the job worktree's HEAD sha is
 * then NOT an ancestor of origin/main even though every patch is. Ancestry
 * alone would call every such landing 'unlanded'. Two rebase-proof signals
 * override a NOT_LANDED ancestry verdict, in this order:
 *   1. a data/audit/landings.jsonl row whose `tip` is the job's HEAD (land.yml
 *      writes it after verifying ancestry of the REBASED sha),
 *   2. `git cherry origin/main <sha>` listing no `+` line (every commit's
 *      patch-id is already upstream).
 * Pure; the git/ledger reads happen in detectJobLanding().
 * @param {object} o
 * @param {'LANDED'|'NOT_LANDED'|'UNKNOWN'|null} o.ancestryVerdict
 * @param {string|null} o.sha
 * @param {object[]} [o.landings]   parsed landings.jsonl rows
 * @param {boolean|null} [o.cherryPlus]  true = some patch missing upstream, false = none missing, null = check unavailable
 * @returns {{verdict:'LANDED'|'NOT_LANDED'|'UNKNOWN'|null, reason:string|null}}
 */
function resolveLandedVerdict({ ancestryVerdict, sha, landings = [], cherryPlus = null }) {
  if (ancestryVerdict !== 'NOT_LANDED') return { verdict: ancestryVerdict, reason: null };
  if (sha && findLanding(landings, { tip: sha })) return { verdict: 'LANDED', reason: 'landings.jsonl:tip' };
  if (cherryPlus === false) return { verdict: 'LANDED', reason: 'patch-equivalent' };
  return { verdict: 'NOT_LANDED', reason: null };
}

function readOriginLandings(cwd) {
  // origin/main's copy first (fresh after the fetch the caller did), then the
  // canonical checkout's working copy as a fallback.
  try {
    return parseLandings(execFileSync('git', ['-C', cwd, 'show', 'origin/main:data/audit/landings.jsonl'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 512 * 1024 * 1024 }));
  } catch { /* fall through */ }
  try {
    const common = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const root = path.isAbsolute(common) ? path.dirname(common) : path.resolve(cwd, common, '..');
    return parseLandings(fs.readFileSync(path.join(root, 'data', 'audit', 'landings.jsonl'), 'utf8'));
  } catch { return []; }
}

// One landings.jsonl parse per repo per process (the file is large; the
// retired-branch fallback can run for dozens of job-done rows per sweep).
const _landingsCache = new Map();
function cachedOriginLandings(repo) {
  if (!_landingsCache.has(repo)) _landingsCache.set(repo, readOriginLandings(repo));
  return _landingsCache.get(repo);
}

function cherryPlusFor(cwd, sha) {
  try {
    const out = execFileSync('git', ['-C', cwd, 'cherry', 'origin/main', sha], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    // EMPTY output is no evidence, not equivalence: `git cherry` skips merge
    // commits, so a merge-only branch (conflict resolutions live in the
    // merge itself) lists nothing whether or not it landed (Codex finding).
    if (!out.trim()) return null;
    return /^\+/m.test(out);
  } catch { return null; }
}

/**
 * Pure: given what we know about a job-done job's worktree, decide whether
 * its work landed.
 * @param {object} opts
 * @param {boolean} opts.cwdExists
 * @param {'LANDED'|'NOT_LANDED'|'UNKNOWN'|null} opts.landedVerdict
 * @param {boolean} [opts.dirty] uncommitted changes sitting in the worktree
 * @returns {'landed'|'unlanded'|'unknown'}
 */
function classifyJobDoneLanding({ cwdExists, landedVerdict, dirty = false }) {
  if (!cwdExists) return 'unknown'; // worktree already gone — cannot check, never claim unlanded on nothing
  // A dirty worktree means real, uncommitted work is sitting there — that is
  // never "landed" regardless of what HEAD's own ancestry says (ship-check
  // catch: a "THIS SESSION: KEEP OPEN" job that edited files but committed
  // nothing would otherwise read as trivially landed, since HEAD never moved
  // off origin/main). bsc-runner.js's teardownJobWorktree already treats
  // `dirty` as reason enough to keep the worktree around — same signal here.
  if (dirty) return 'unlanded';
  if (landedVerdict === 'LANDED') return 'landed';
  if (landedVerdict === 'NOT_LANDED') return 'unlanded';
  return 'unknown'; // UNKNOWN (shallow/ancestor-check-error/no HEAD) — never a definitive unlanded verdict
}

/**
 * I/O: resolve a job's worktree HEAD and check its ancestry against
 * origin/main. `cwd` should be the job's OWN folded-ledger cwd (see header —
 * this is what makes resumed jobs resolve correctly).
 * @param {object} opts
 * @param {string} opts.cwd
 * @returns {{status:'landed'|'unlanded'|'unknown', sha:string|null, verdict:string|null, dirty:boolean}}
 */
/**
 * BRO-8178: gc-merged-worktrees.sh retires idle job-* worktrees (branch ref
 * KEPT) before this file's 7-day re-check window ends. For a gone
 * <repo>/.claude/worktrees/job-<x> cwd, the kept job/<x> ref in <repo> is the
 * same HEAD the worktree had, so the check still runs. null = no such ref.
 */
function retiredJobBranchCheckout(cwd) {
  const m = /^(.*)\/\.claude\/worktrees\/job-([^/]+)\/?$/.exec(String(cwd || ''));
  if (!m || !fs.existsSync(m[1])) return null;
  try {
    const sha = execFileSync('git', ['-C', m[1], 'rev-parse', '--verify', '-q', `refs/heads/job/${m[2]}^{commit}`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return sha ? { repo: m[1], sha, branch: `job/${m[2]}` } : null;
  } catch { return null; }
}

/** A tool-written audit ledger path (data/audit/<name>.jsonl). */
function isAuditLedgerPath(file) {
  return /^data\/audit\/[^/]+\.jsonl$/.test(String(file));
}

/**
 * BRO-8726: tool-written append-only audit ledgers (data/audit/*.jsonl, e.g.
 * linear-gate-bypass.jsonl written by `linear-session.js report --force`) get
 * dirtied by the job's OWN bookkeeping after it landed its real work. Counting
 * them as "unlanded work" stranded the 2026-12-02 canary job although its
 * marker was on origin/main. Only non-ledger changes count as dirt.
 */
function hasMeaningfulDirt(porcelain) {
  return String(porcelain || '').split('\n').some((line) => {
    if (!line.trim()) return false;
    const file = line.slice(3).trim().replace(/^"|"$/g, '');
    return !isAuditLedgerPath(file);
  });
}

/** Re-create a retired job worktree from its kept branch. Returns the branch name, or null. */
function restoreRetiredJobWorktree(cwd) {
  const retired = retiredJobBranchCheckout(cwd);
  if (!retired) return null;
  try {
    // BRO-9199: a worktree removed moments ago (or mid-removal) can leave its
    // admin entry behind, and `worktree add` then refuses the path. Pruning
    // drops only entries whose folder is already gone.
    try { execFileSync('git', ['-C', retired.repo, 'worktree', 'prune'], { stdio: 'ignore', timeout: 20000 }); } catch { /* add below decides */ }
    execFileSync('git', ['-C', retired.repo, 'worktree', 'add', '-q', cwd, retired.branch], { stdio: ['ignore', 'ignore', 'pipe'] });
    return fs.existsSync(cwd) ? retired.branch : null;
  } catch { return null; }
}

function detectJobLanding({ cwd } = {}) {
  if (!cwd || !fs.existsSync(cwd)) {
    const retired = retiredJobBranchCheckout(cwd);
    if (retired) {
      const { repo, sha, branch } = retired;
      const ancestry = checkLanded({ sha, cwd: repo, ref: 'origin/main' });
      let verdict = ancestry.verdict;
      if (verdict === 'NOT_LANDED') {
        // Same three rebase-proof signals the GC used before retiring it (no
        // per-job git cherry: the 5-minute watchdog sweep cannot afford it).
        verdict = resolveLandedVerdict({ ancestryVerdict: verdict, sha, landings: cachedOriginLandings(repo) }).verdict;
        if (verdict === 'NOT_LANDED') {
          try {
            if (branchLandedDespiteRebase({ repo, branch, tips: cachedOriginLandings(repo).map((r) => r && r.tip).filter(Boolean) }).landed) verdict = 'LANDED';
          } catch { verdict = 'UNKNOWN'; }
        }
      }
      return { status: classifyJobDoneLanding({ cwdExists: true, landedVerdict: verdict, dirty: false }), sha, verdict, dirty: false };
    }
    return { status: classifyJobDoneLanding({ cwdExists: false, landedVerdict: null }), sha: null, verdict: null, dirty: false };
  }
  let dirty = false;
  try {
    const porcelain = execFileSync('git', ['-C', cwd, 'status', '--porcelain'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    dirty = hasMeaningfulDirt(porcelain);
  } catch { dirty = false; }
  let sha = null;
  try {
    sha = execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || null;
  } catch { sha = null; }
  if (!sha) {
    return { status: classifyJobDoneLanding({ cwdExists: true, landedVerdict: null, dirty }), sha: null, verdict: null, dirty };
  }
  const ancestry = checkLanded({ sha, cwd, ref: 'origin/main' });
  const { verdict } = ancestry.verdict === 'NOT_LANDED'
    ? resolveLandedVerdict({ ancestryVerdict: ancestry.verdict, sha, landings: readOriginLandings(cwd), cherryPlus: cherryPlusFor(cwd, sha) })
    : ancestry;
  return { status: classifyJobDoneLanding({ cwdExists: true, landedVerdict: verdict, dirty }), sha, verdict, dirty };
}

/**
 * Scan the dispatch ledger for jobs whose LATEST event is job-done but whose
 * work never reached origin/main. One git check per distinct job-done job
 * (not per ledger row) — foldJobs collapses each jobId to its latest event
 * first.
 * @param {object[]} entries dispatch-ledger rows
 * @param {object} [opts]
 * @param {number} [opts.sinceMs] only consider job-done jobs whose own event
 *   ts is at/after this epoch ms. Unbounded by default. A live caller that
 *   re-runs this every sweep should pass a recent cutoff — the ledger
 *   accumulates every job-done ever recorded, and most of their worktrees
 *   are long gone (fast fs.existsSync-false, but still O(all-time jobs)
 *   without a window).
 * @param {string} [opts.mainRepoCwd] never run an ancestry check against this
 *   path. bsc-runner.js's runJob() only records `cwd: REPO` (the shared main
 *   checkout, not a per-job worktree) when isolate:false AND the caller omits
 *   its own `cwd` — today's two isolate:false callers (bsc-reconcile.js,
 *   resume-headless-job.js) always pass one, so this path is currently dead,
 *   but a future caller regressing it must never turn into live git ancestry
 *   checks against the machine's shared checkout, nor a narrative line
 *   telling the owner to "check git log" in their own main repo (ship-check
 *   catch).
 * @returns {Array<{taskId:string, jobId:string, cwd:string, sessionId:string|null, sha:string|null, verdict:string|null}>}
 */
function findUnlandedJobDoneEntries(entries, { sinceMs = null, mainRepoCwd = null } = {}) {
  const out = [];
  for (const job of foldJobs(entries || []).values()) {
    if (!job || job.event !== JOB_EVENTS.DONE || job.taskId == null) continue;
    if (sinceMs != null) {
      const ms = Date.parse(job.ts || '');
      if (!Number.isFinite(ms) || ms < sinceMs) continue;
    }
    if (!job.cwd) continue; // no recorded cwd — cannot check, never false-positive
    if (mainRepoCwd && job.cwd === mainRepoCwd) continue; // never the shared checkout
    const landing = detectJobLanding({ cwd: job.cwd });
    if (landing.status === 'unlanded') {
      out.push({
        taskId: String(job.taskId), jobId: job.jobId, cwd: job.cwd,
        sessionId: job.sessionId || null, sha: landing.sha, verdict: landing.verdict,
      });
    }
  }
  return out;
}

/**
 * BRO-7664: git-backed predicate for dispatch-health's rate. A job-stranded
 * row is written the moment the session ends, while its land/<name> push may
 * still be in the Land run; the same sha reaching origin/main afterwards
 * (a landings.jsonl row whose tip is the stranded sha) means the work
 * landed late, not never. Only an exact landings.jsonl tip match counts: bare
 * ancestry would rescue dirty-worktree strands (HEAD = the base commit), and
 * `git cherry` measured 43s on one old sha. Inconclusive checks (sha unknown to this repo) are
 * NOT landed, so the rate never improves on missing evidence.
 * @param {{cwd: string}} o  a checkout whose object store holds the job branches
 * @returns {(sha: string) => boolean}
 */
function makeStrandedLandedPredicate({ cwd } = {}) {
  let landings = null;
  let rebaseCache = null;
  return function isStrandedShaLanded(sha, { afterMs = null, taskId = null } = {}) {
    if (!cwd || !sha) return false;
    try {
      // landings.jsonl tip ONLY, never bare ancestry: a dirty-worktree strand
      // records HEAD = the origin/main base the job branched from, which is
      // trivially an ancestor of origin/main (review: 2 of 13 ancestry
      // "rescues" were base commits whose work never landed).
      if (landings === null) landings = readOriginLandings(cwd);
      // A fast-forward landing makes main's head equal the land tip, so a LATER
      // job can branch from that exact sha; only a landing recorded after this
      // job launched can be this job's work.
      if (landings.some((r) => r && r.tip === sha
        && (afterMs == null || !(Date.parse(r.ts) < afterMs)))) return true;
      // BRO-8969: land.yml rebases, so the landed tip is often a NEW sha and
      // the exact-tip match above misses work that did reach main (12 of 32
      // stranded rows in the 14d window, 2026-12-07). Fall back to the
      // rebase-proof branch check, but only for a commit the job itself made
      // (committed after launch), so a base commit is never "rescued".
      if (afterMs == null || !/^[0-9a-f]{40}$/.test(String(sha))) return false;
      // A tip landed BEFORE this launch is the base this job branched from.
      if (landings.some((r) => r && r.tip === sha)) return false;
      const ct = Number(execFileSync('git', ['-C', cwd, 'log', '-1', '--format=%ct', sha], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()) * 1000;
      if (!(ct >= afterMs - 60 * 1000)) return false;
      const broId = (/\bBRO-\d+\b/i.exec(String(taskId || '')) || [null])[0];
      // Landed is permanent (origin/main never rewinds), so a yes is cached
      // across runs: the check costs ~1s a row and the digest runs it daily.
      const cacheFile = require('path').join(cwd, 'data', 'audit', 'stranded-landed-cache.json');
      if (rebaseCache === null) { try { rebaseCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {}; } catch { rebaseCache = {}; } }
      // A no is only reused for 6h: the work can still land later.
      if (rebaseCache[sha] === true) return true;
      if (rebaseCache[sha] && Date.now() - Number(rebaseCache[sha].noAt) < 6 * 3600 * 1000) return false;
      const landed = branchLandedDespiteRebase({ repo: cwd, branch: sha, broId, tips: landings.map((r) => r && r.tip).filter(Boolean) }).landed === true;
      rebaseCache[sha] = landed ? true : { noAt: Date.now() };
      try {
        // Several processes (digest, health-check, audit) share the file:
        // merge with what is there now, then rename into place.
        let onDisk = {};
        try { onDisk = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {}; } catch { /* first write */ }
        const tmp = `${cacheFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ ...onDisk, [sha]: onDisk[sha] === true ? true : rebaseCache[sha] }));
        fs.renameSync(tmp, cacheFile);
      } catch { /* cache is optional */ }
      return landed;
    } catch { return false; }
  };
}

/**
 * BRO-8178: has a job branch's work landed even though land.yml rebased it?
 * gc-merged-worktrees.sh kept 37 finished job worktrees (~800MB each) as
 * "N unmerged commit(s)" because the rebase rewrote every sha and a patch
 * changed during conflict resolution defeats `git cherry`. Two rebase-proof
 * signals, strongest first:
 *   1. every commit (merges included) on the branch is reachable from origin/main or
 *      from a landings.jsonl `tip` (land.yml records the PRE-rebase tip, which
 *      is the job's own commit, so its ancestors are what was landed),
 *   2. every file the branch changed since its merge-base is byte-identical
 *      on origin/main (nothing the branch holds is missing from main).
 *   3. every outstanding commit is accounted for on origin/main by subject:
 *      its subject names the branch's own BRO id and a distinct origin/main
 *      commit after the merge-base has that exact subject and touches a
 *      subset of its files; a merge commit carries no edits of
 *      its own; a commit touching only STATE.md (headless scratch handoff) is
 *      ignored, and one only appending data/audit/*.jsonl rows is ignored when
 *      the branch's real work is shown on main (BRO-8969). Catches landings whose files main has changed since (signal 2
 *      fails) and that predate landings.jsonl tips (signal 1 fails): 7 of 25
 *      job worktrees on 2026-11-23. Generic subjects without the branch's BRO
 *      id never match. Callers keep the branch ref
 * anyway, so a LANDED verdict only removes the checkout, never commits.
 * @param {object} o
 * @param {string} o.repo   any checkout of the repository
 * @param {string} o.branch branch name or sha
 * @param {string[]} [o.tips] landings.jsonl tips (unresolvable ones are skipped)
 * @param {string} [o.upstream] default origin/main
 * @returns {{landed:boolean, reason:string}}
 */
const MAX_CONTENT_TIE_FILES = 2000;
function branchLandedDespiteRebase({ repo, branch, tips = [], upstream = 'origin/main', broId = null }) {
  const git = (args, input) => execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8', input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
  });
  const wanted = [...new Set(tips.filter((t) => /^[0-9a-f]{40}$/.test(String(t))))];
  let known = [];
  if (wanted.length) {
    const out = git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], `${wanted.join('\n')}\n`);
    known = out.split('\n').filter((l) => / commit$/.test(l)).map((l) => l.split(' ')[0]);
  }
  // The land rebase drops merge commits (land-rebase.sh), so a merge INSIDE a
  // recorded tip whose combined diff is non-empty (an evil merge: edits beyond
  // what either parent had) may not have reached main. Such a branch gets no
  // receipt-only clearance; it must pass the content check below.
  if (known.length) {
    const merges = git(['rev-list', '--merges', '--stdin'], `${branch}\n^${upstream}\n`).trim().split('\n').filter(Boolean);
    const evil = merges.slice(0, 200).some((m) => git(['diff-tree', '--cc', '--no-commit-id', '-p', m]).trim() !== '');
    if (evil || merges.length > 200) known = [];
  }
  // Merge commits count too: a conflict resolution committed in a merge after
  // the landed tip is work `git cherry` cannot see (see cherryPlusFor).
  const outstanding = git(['rev-list', '--stdin'], `${branch}\n^${upstream}\n${known.map((t) => `^${t}`).join('\n')}\n`).trim();
  if (!outstanding) return { landed: true, reason: 'every commit is on main or inside a landings.jsonl tip' };
  const base = git(['merge-base', upstream, branch]).trim();
  const files = git(['diff', '--no-renames', '--name-only', '-z', base, branch]).split('\0').filter(Boolean);
  if (files.length === 0) return { landed: true, reason: 'branch has no net change against its merge-base' };
  if (files.length > MAX_CONTENT_TIE_FILES) return { landed: false, reason: `too many changed files (${files.length}) for a content check` };
  try {
    git(['diff', '--quiet', upstream, branch, '--', ...files.map((f) => `:(literal)${f}`)]);
    return { landed: true, reason: `all ${files.length} changed file(s) identical on ${upstream}` };
  } catch { /* fall through to the subject signal */ }
  const unaccounted = unaccountedBySubject({ git, branch, base, upstream, outstanding: outstanding.split('\n'), broId });
  if (unaccounted === 0) return { landed: true, reason: `every outstanding commit's ${broId || branchBroId(branch)} subject is on ${upstream} (bookkeeping-only commits ignored)` };
  return { landed: false, reason: `${outstanding.split('\n').length} commit(s) not on ${upstream} and changed files differ` };
}

function branchBroId(branch) {
  const m = /\bBRO-\d+\b/i.exec(String(branch));
  return m ? m[0].toUpperCase() : null;
}

/** Signal 3: how many outstanding commits main does NOT account for by subject (Infinity = signal unusable). */
function unaccountedBySubject({ git, branch, base, upstream, outstanding, broId = null }) {
  const id = (broId && String(broId).toUpperCase()) || branchBroId(branch);
  if (!id || outstanding.length > 200) return Infinity;
  // subject -> [file-set key, ...] for every main commit since the merge-base.
  // A branch commit must match a main commit with the same subject AND the
  // touched files within the branch commit's, and each main commit is used once, so a
  // different fix (or a second commit) under a reused subject is not
  // accounted for (Codex 2026-11-23).
  const mainBySubject = new Map();
  for (const block of git(['log', '--no-merges', '--format=%x01%s', '--name-only', `${base}..${upstream}`]).split('\x01').slice(1)) {
    const [subj, ...names] = block.split('\n');
    const key = names.filter(Boolean).sort().join('\0');
    if (!mainBySubject.has(subj)) mainBySubject.set(subj, []);
    mainBySubject.get(subj).push(key);
  }
  let missing = 0;
  let matched = 0;
  let ledgerOnly = 0;
  for (const sha of outstanding) {
    const [parents, subject] = git(['log', '-1', '--format=%P%x00%s', sha]).replace(/\n$/, '').split('\0');
    if (parents.trim().split(/\s+/).length > 1) {
      if (git(['diff-tree', '--cc', '--no-commit-id', '-p', sha]).trim() !== '') missing += 1;
      continue;
    }
    const touched = git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', sha]).split('\0').filter(Boolean);
    if (touched.length > 0 && touched.every((f) => f === 'STATE.md')) continue;
    // BRO-8969: a commit that only APPENDS audit-ledger rows (plus STATE.md)
    // is the job's bookkeeping, not work: append-only ledgers conflict on every
    // rebase, so such a commit never lands as-is and kept the branch
    // "stranded" forever (BRO-8502, BRO-8866 on 2026-12-08). A ledger commit
    // that deletes lines (a snapshot rewrite) is work and still counts. It is
    // only waived when the branch's real work is shown on main (below), and
    // every caller keeps the branch ref, so the row is never deleted.
    if (touched.length > 0 && touched.every((f) => f === 'STATE.md' || isAuditLedgerPath(f))) {
      const appendOnly = git(['diff-tree', '--no-commit-id', '--numstat', '-r', sha]).split('\n').filter(Boolean)
        .every((l) => { const [, del, f] = l.split('\t'); return f === 'STATE.md' || del === '0'; });
      if (appendOnly) { ledgerOnly += 1; continue; }
    }
    const candidates = subject.toUpperCase().includes(id) ? mainBySubject.get(subject) : null;
    // The landed copy may touch FEWER files (the rebase drops a file whose
    // change main already had) but never others: main's set must be a
    // non-empty subset of the branch commit's.
    const mine = new Set(touched);
    const at = candidates ? candidates.findIndex((k) => k !== '' && k.split('\0').every((f) => mine.has(f))) : -1;
    if (at === -1) { missing += 1; continue; }
    candidates.splice(at, 1);
    matched += 1;
  }
  // Positive evidence for a waived ledger commit: a substantive commit matched
  // on main above, or main already carries a commit whose subject names this
  // card (the job's code landed by ancestry before the ledger row was added).
  // A card with nothing on main (a job that recorded a bypass and did no work)
  // stays unlanded.
  if (missing === 0 && ledgerOnly > 0 && matched === 0) {
    const idRe = new RegExp(`(^|[^0-9A-Z])${id}([^0-9]|$)`, 'i');
    const subjects = git(['log', '-E', '-i', `--grep=${id}([^0-9]|$)`, '--no-merges', '--format=%s', '-n', '50', upstream]).split('\n');
    if (!subjects.some((subj) => idRe.test(subj))) missing += ledgerOnly;
  }
  return missing;
}

/** landings.jsonl tips recorded within `days` (one read per GC run, not per worktree). */
function recentLandingTips(repo, { days = 30, nowMs = Date.now() } = {}) {
  const since = nowMs - days * 24 * 3600 * 1000;
  return readOriginLandings(repo)
    .filter((r) => r && r.tip && Date.parse(r.ts) >= since)
    .map((r) => r.tip);
}

// CLI for gc-merged-worktrees.sh:
//   --write-tips=<file> --repo=<path>            write recent tips, one per line
//   --branch-landed --repo=<path> --branch=<b> [--tips-file=<file>]
//     prints "landed <reason>" or "unlanded <reason>", exit 0; nonzero = error (caller keeps).
function cli(argv) {
  const get = (n) => { const a = argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : ''; };
  const repo = get('repo');
  if (!repo) return 2;
  if (get('write-tips')) {
    fs.writeFileSync(get('write-tips'), `${recentLandingTips(repo).join('\n')}\n`);
    return 0;
  }
  if (argv.includes('--branch-landed')) {
    const branch = get('branch');
    if (!branch) return 2;
    let tips = [];
    if (get('tips-file')) {
      try { tips = fs.readFileSync(get('tips-file'), 'utf8').split('\n').filter(Boolean); } catch { tips = []; }
    }
    const r = branchLandedDespiteRebase({ repo, branch, tips });
    console.log(`${r.landed ? 'landed' : 'unlanded'} ${r.reason}`);
    return 0;
  }
  return 2;
}

if (require.main === module) {
  const { exitFlushed } = require('./exit-flushed.js');
  try { exitFlushed(cli(process.argv.slice(2))); } catch (err) {
    console.error(String(err && err.message || err).split('\n')[0]);
    exitFlushed(1);
  }
}

module.exports = {
  retiredJobBranchCheckout,
  restoreRetiredJobWorktree,
  branchLandedDespiteRebase,
  recentLandingTips,
  makeStrandedLandedPredicate,
  classifyJobDoneLanding,
  resolveLandedVerdict,
  detectJobLanding,
  hasMeaningfulDirt,
  findUnlandedJobDoneEntries,
};
