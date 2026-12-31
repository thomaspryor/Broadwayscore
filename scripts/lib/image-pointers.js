const fs = require('fs');
const path = require('path');
const { matchRemotePattern } = require('next/dist/shared/lib/match-remote-pattern');
const IMAGE_POINTER_BASELINE = require('./image-pointer-baseline.json');

/**
 * BRO-3204: existing missing files warn so unrelated data pushes can proceed.
 * Remove entries from image-pointer-baseline.json as their files/pointers are
 * repaired. Match the exact pointer and failure, so a baselined show cannot
 * acquire another broken image without failing validation.
 */
function imagePointerSeverity(problem, { onMain = fileOnOriginMain, planned = pointerReplacedByPendingPlan } = {}) {
  if (IMAGE_POINTER_BASELINE.some(entry =>
    entry.id === problem.id && entry.key === problem.key &&
    entry.value === problem.value && entry.reason === problem.reason
  )) return 'warn';
  // BRO-8228: core data (shows.json) is cloned at its newest commit while code is checked out at the
  // run's sha. A show promoted after that sha points at an image already pushed to main, so the file
  // "does not exist" only in this stale checkout. That is a race, not a broken pointer: warn.
  if (problem.reason === 'local image file does not exist' && onMain(problem.value)) return 'warn';
  // The same race the other way round: a commit that takes wrong art down deletes the file and lands the plan
  // that clears the pointer, and the plan runs some minutes later (5 incidents, 2026-12-02..12-28).
  if (problem.reason === 'local image file does not exist' && planned(problem)) return 'warn';
  return 'error';
}

const PENDING_PLANS_DIR = path.join(__dirname, '..', '..', 'data', 'pending-fixes');
// A plan normally runs within the hour. One still pending after this long is stuck, and the pointer is really broken.
const PENDING_PLAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

let _pendingPlans = null;
/** Pending plans in the checkout. Read once, and only when a pointer is already known to be broken. */
function loadPendingPlans(dir = PENDING_PLANS_DIR) {
  const plans = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return plans; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const plan = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      if (plan && plan.status === 'pending') plans.push(plan);
    } catch { /* an unreadable plan excuses nothing */ }
  }
  return plans;
}

/**
 * True when a recently written plan, not yet run, replaces exactly this pointer. A plan that has run (or failed)
 * is no longer pending, so a pointer it left behind stays an error.
 */
function pointerReplacedByPendingPlan(problem, { plans, now = Date.now() } = {}) {
  const list = plans || _pendingPlans || (_pendingPlans = loadPendingPlans());
  return list.some((plan) => {
    const age = now - Date.parse(plan.createdAt || '');
    if (plan.status !== 'pending' || !(age <= PENDING_PLAN_MAX_AGE_MS)) return false;
    const actions = plan.plan && Array.isArray(plan.plan.actions) ? plan.plan.actions : [];
    return actions.some((a) => a && a.type === 'data-edit' && a.file === 'shows.json' && a.showId === problem.id
      && a.field === 'images' && a.oldValue && a.oldValue[problem.key] === problem.value
      && (!a.newValue || a.newValue[problem.key] !== problem.value));
  });
}

let _mainTree = null;
/** True when the /images/... pointer's file is in origin/main's public/ tree. Fails closed (false) when unreadable. */
function fileOnOriginMain(value, { cwd = path.join(__dirname, '..', '..') } = {}) {
  try {
    if (_mainTree === null) {
      // BRO-8968: never fetch at depth 1 into `cwd` itself. That wrote main's tip into .git/shallow, so the
      // complete CI checkout turned shallow, HEAD lost its merge-base with origin/main, and the job's final
      // push-with-retry.sh refused to push (collect-review-texts red). Read the tree in a throwaway repo.
      try {
        const out = require('./isolated-tip-fetch.js').withIsolatedTip(cwd,
          (git) => git(['ls-tree', '-r', '--name-only', 'FETCH_HEAD', 'public/images/shows/']),
          { timeoutMs: 120_000 });
        _mainTree = new Set(out.split('\n').filter(Boolean));
      } catch { _mainTree = new Set(); }
    }
    return _mainTree.has('public' + decodeURIComponent(String(value).split(/[?#]/)[0]));
  } catch { return false; }
}

/**
 * BRO-7097: the Codex runner checks out slim worktrees (sparse-checkout, no public/images/shows),
 * where every local image looks missing. A missing file proves nothing there, so the finders
 * below report no problems rather than nulling or failing every show.
 */
// The public/images dirs a slim worktree leaves out (mirror of SLIM_EXCLUDED_DIRS in codex-runner.js).
const SLIM_IMAGE_PREFIXES = ['/images/shows/', '/images/video-reviews/'];
const inSlimExcluded = (pathname) => SLIM_IMAGE_PREFIXES.some((p) => pathname.startsWith(p));
function isSparseTree(publicDir) {
  try {
    const r = require('child_process').spawnSync('git', ['-C', fs.existsSync(publicDir) ? publicDir : path.dirname(publicDir), 'config', '--get', 'core.sparseCheckout'], { encoding: 'utf8', timeout: 10_000 });
    return r.status === 0 && r.stdout.trim() === 'true';
  } catch { return false; }
}

/** Validate stored hero/poster pointers without fetching or changing any data. */
function findImagePointerProblems(shows, { publicDir, remotePatterns = [] }) {
  const imagesDir = path.resolve(publicDir, 'images');
  const problems = [];
  const sparse = isSparseTree(publicDir);
  for (const show of shows) {
    for (const key of ['hero', 'poster']) {
      const value = show.images?.[key];
      if (value == null) continue;
      let reason;
      try {
        if (typeof value !== 'string' || !value.trim()) {
          reason = 'expected a non-empty image path or URL';
        } else if (value.startsWith('/') && !value.startsWith('//')) {
          const pathname = decodeURIComponent(value.split(/[?#]/)[0]);
          const file = path.resolve(publicDir, `.${pathname}`);
          const relative = path.relative(imagesDir, file);
          if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
            reason = 'local image must be under public/images/';
          } else if (!(sparse && inSlimExcluded(pathname)) && (!fs.existsSync(file) || !fs.statSync(file).isFile())) {
            reason = 'local image file does not exist';
          }
        } else {
          const url = new URL(value);
          if (!['https:', 'http:'].includes(url.protocol) || !remotePatterns.some(p => matchRemotePattern(p, url))) {
            reason = 'remote image is not allowed by next.config.js images.remotePatterns';
          }
        }
      } catch {
        reason = 'invalid or unreadable image pointer';
      }
      if (reason) problems.push({ id: show.id, key, value, reason });
    }
  }
  return problems;
}

/**
 * BRO-6221: local /images/ pointers (thumbnail, poster, hero) whose file is not
 * in public/. Each one is a 404 on prod; nulling it shows the placeholder and
 * lets fetch-show-images refill the slot. Pure apart from existence checks.
 * Returns [{ id, key, value }] in show order.
 */
const DANGLING_IMAGE_KEYS = ['thumbnail', 'poster', 'hero'];
function findDanglingLocalImageRefs(shows, { publicDir, keys = DANGLING_IMAGE_KEYS } = {}) {
  const out = [];
  const sparse = isSparseTree(publicDir);
  for (const show of shows || []) {
    for (const key of keys) {
      const value = show && show.images && show.images[key];
      if (typeof value !== 'string' || !value.startsWith('/images/')) continue;
      let pathname;
      try { pathname = decodeURIComponent(value.split(/[?#]/)[0]); } catch { pathname = null; }
      if (sparse && pathname && inSlimExcluded(pathname)) continue; // not checked out in a slim tree: proves nothing
      const file = pathname && path.resolve(publicDir, `.${pathname}`);
      let present = false;
      try { present = Boolean(file) && fs.statSync(file).isFile(); } catch { present = false; }
      if (!present) out.push({ id: show.id, key, value });
    }
  }
  return out;
}

/** One whole-object `images` data-edit per show, nulling only the dangling keys. Pure. */
function danglingImageNullingActions(shows, dangling) {
  const byId = new Map();
  for (const d of dangling) {
    if (!byId.has(d.id)) byId.set(d.id, []);
    byId.get(d.id).push(d.key);
  }
  const actions = [];
  for (const show of shows) {
    const keys = byId.get(show.id);
    if (!keys) continue;
    const newValue = { ...show.images };
    for (const k of keys) newValue[k] = null;
    actions.push({
      type: 'data-edit', file: 'shows.json', showId: show.id, field: 'images',
      oldValue: show.images, newValue,
      description: `shows.json: ${show.id}.images ${keys.join('+')} -> null (file missing from public/, BRO-6221)`,
    });
  }
  return actions;
}

/**
 * Clears hero/poster URLs the site cannot show: a remote host next.config.js does not allow, left in the row
 * because the archiver could not download it (the-ocean-at-the-end-of-the-lane-west-end-2023, 28 red runs on
 * 2026-12-26). The next image run searches again. Mutates `shows`; returns [{ id, key, value }].
 */
function dropUnservableRemoteImages(shows, { remotePatterns = [] } = {}) {
  const dropped = [];
  for (const show of shows || []) {
    for (const key of ['hero', 'poster']) {
      const value = show && show.images && show.images[key];
      if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) continue;
      let allowed = false;
      try { allowed = remotePatterns.some((p) => matchRemotePattern(p, new URL(value))); } catch { /* unparseable: not servable */ }
      if (allowed) continue;
      show.images[key] = null;
      dropped.push({ id: show.id, key, value });
    }
  }
  return dropped;
}

module.exports = {
  pointerReplacedByPendingPlan, loadPendingPlans, dropUnservableRemoteImages,
  findImagePointerProblems, imagePointerSeverity, fileOnOriginMain, isSparseTree,
  findDanglingLocalImageRefs, danglingImageNullingActions, DANGLING_IMAGE_KEYS,
};
