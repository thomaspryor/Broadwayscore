'use strict';
// shared-art-guard-ok: writes run-control files only (BRO-7390 coverage test)
/**
 * codex-runner.js — pure helpers for the daily unattended Codex card runner
 * (scripts/codex/daily-runner.js, BRO-4745). No I/O here, so every decision
 * the runner makes is unit-tested (tests/unit/codex-runner.test.mjs).
 *
 * Pieces:
 *  - encryptAuth / decryptAuth / authCommentBody / parseAuthComment: the
 *    Codex ChatGPT login (~/.codex/auth.json) is stored AES-256-GCM encrypted
 *    in one comment on the storage card, so each fresh cloud session can
 *    restore it and save the refreshed one (refresh tokens rotate, so the
 *    newest file must always be the one stored).
 *  - parseVerdict: the Claude check's last `VERDICT:` line.
 *  - latestWeeklyPercent: Codex's weekly allowance use from a rollout file.
 *  - nextStep: what the runner does after a Codex attempt + Claude check.
 *  - looksLikeSecretLeak: refuse to push a diff carrying token material.
 */

const crypto = require('crypto');
const { dataFixesEnabled, canDispatchWorkflows } = require('./codex-data-fixes.js');
// BRO-6303: the summary format and parser are what the trust ladder grades Codex on, so they live in a
// file Codex can never land an edit to (codex-trust-ladder.js isProtectedPath).
const { LANES, summaryHeading, parseSummaryHeading, laneOfSummary, runnerSummaryFacts, runnerSummaryText } = require('./codex-runner-grading.js');
const TL = require('./codex-trust-ladder.js');
const MOM = require('./mac-only-marker.js');

const AUTH_MARKER = '<!-- codex-auth-v1 -->';
// Opens every comment the runner posts when Codex could not finish a card, so
// the next day's run leaves that card to the Claude worker instead of looping.
const BOUNCED_MARKER = '<!-- codex-runner-bounced -->';
const BOUNCE_MEMORY_MS = 14 * 24 * 3600_000;
// A partial landing made progress, so the remainder returns to Codex sooner (BRO-6129: 40 of the
// 109 cards banned for 14 days were partials); a card that lands only part twice stays out the full 14 days.
const PARTIAL_HEADING = '## Codex runner: landed part of this card';
const PARTIAL_MEMORY_MS = 3 * 24 * 3600_000;
const PARTIAL_MAX_PER_MEMORY = 2;
// BRO-6857: the 14-day ban expired and the card went back to Codex, which bounced it again (113 open cards bounced
// at least once, 8 three or more times). A card Codex has failed this many times inside STRUCTURAL_MEMORY_MS stays with
// the Claude lane until a person comments or a CODEX-OK line follows the newest bounce. The retry note does not reset it:
// the one retry per card (codex-retry-backfill) is the second try, so a bounce after it is the cap.
const BOUNCE_CAP = 2;
// BRO-10428: hand-backs of any kind (bounces plus carried changes) before the card goes to the Claude lane. A card that
// alternated "out of time" and "fix round carried" was never capped: BRO-10169 and BRO-10151 were handed back 7 times
// each over two days (Dec 2026), then a Claude worker finished each in one claim. After three hand-backs, 22 more Codex tries landed 5.
const HANDBACK_CAP = 3;
// BRO-6144: a card Codex cannot work for a structural reason (the work needs the owner, the Mac,
// a credential the runner lacks, or files Codex may not edit; or it is already fixed) was offered
// again whenever the 14-day timer ran out: 5 of 6 cards of the 2026-10-24 live run. The runner writes
// the class on the bounce note, on its own line AFTER the heading (the marker + heading prefix is
// what isPartial/isCrashNote match). A structural bounce keeps the card away from Codex for
// STRUCTURAL_MEMORY_MS, or until a person comments on the card or a CODEX-OK line says go.
const OUT_OF_TIME_CLASS = 'out-of-time';
// BRO-8857: the REJECT fix round only misses for the run's end (fixRoundDeadline gives REJECT runEndMs
// unless CODEX_REJECT_RUN_END=0), so a REJECT with a change that hits that wall is 'out-of-time', and
// only when nothing more specific (owner, Mac, credential...) explains the bounce.
function outOfTimeBounceClass({ verdict, hasDiff, rejectRunEnd = true, raw }) {
  return verdict === 'REJECT' && hasDiff === true && rejectRunEnd && raw === 'genuine-failure' ? OUT_OF_TIME_CLASS : raw;
}
const BOUNCE_CLASS_RE = /^<!-- codex-bounce-class: ([a-z-]+) -->[ \t]*$/m;
// BRO-7133: 'blocked-no-change' is a bounce where Codex changed nothing because something outside the code
// blocks the card (a later date, another repo, the owner's Mac, telemetry or recordings that do not exist yet).
const STRUCTURAL_BOUNCE_CLASSES = new Set(['already-fixed', 'owner-decision', 'mac-or-private', 'missing-credential', 'forbidden-files', 'blocked-no-change', 'ui-approval', 'automation-hold']);
const STRUCTURAL_MEMORY_MS = 60 * 24 * 3600_000;
// Opens every runner note about a landing that leaves card items undone, so whichever
// path settles the landing (this run, reconcileLanded, recoverOrphans) returns the card
// to Todo instead of closing it.
const PARTIAL_MARKER = '<!-- codex-runner-partial -->';
// BRO-6260: one more Codex try for a card Codex bounced. A retry note lifts the bounce memory for every note
// before it (a bounce after it counts as usual), so a card gets one retry per note; scripts/codex-retry-backfill.js
// posts them once. And a plain bounce nobody touched for UNCLAIMED_RETRY_MS returns the card to Codex, once per
// STRUCTURAL_MEMORY_MS: the Claude lane did not take it, so leaving it banned only leaves it undone.
const RETRY_MARKER = '<!-- codex-runner-retry -->';
// BRO-8798: 7 -> 5 days. Measured on the live board 2026-12-05: a Claude worker claims a plain-bounced card in a
// median 0.3 days (p90 3.1, 28 of 31 claimed). One untouched after 5 days is not going to be taken; a claimed one
// keeps the 14-day memory, and BOUNCE_CAP still stops a second bounce.
const UNCLAIMED_RETRY_MS = 5 * 24 * 3600_000;
const HKDF_SALT = 'bsc-codex-runner-auth-v1';

/** Bound card runs to their host; PR landings keep an unlimited default. */
function runnerTimeLimits({ lane = 'cloud', pr = false, maxMinutes, hardStopMinutes } = {}) {
  const limits = {
    maxMinutes: Number(maxMinutes ?? (lane === 'gha' ? 240 : 195)),
    hardStopMinutes: Number(hardStopMinutes ?? (pr ? 0 : lane === 'gha' ? 290 : 232)),
  };
  if (!Number.isFinite(limits.maxMinutes) || limits.maxMinutes <= 0
    || !Number.isFinite(limits.hardStopMinutes)
    || ((hardStopMinutes != null || !pr) && limits.hardStopMinutes < 30)) {
    throw new Error('max-minutes must be positive and hard-stop-minutes must be >= 30; both must be finite');
  }
  return limits;
}

/** Durable, key-free context survives loss of the host and its local log. */
function runnerLockBody({ run, startedMs, hardEndMs, phase }) {
  return [
    `Run: ${run}`,
    `Started: ${new Date(startedMs).toISOString()}`,
    `Hard stop: ${new Date(hardEndMs).toISOString()}`,
    `Phase: ${phase}`,
  ].join('\n');
}

/** A stale lock proves a missing finish, not why the host terminated the process. */
function orphanStopDetails(lock = {}) {
  const body = String(lock.body || '');
  const field = (name) => (body.match(new RegExp(`^${name}: (.+)$`, 'm')) || [])[1] || 'not recorded';
  const phase = field('Phase');
  const hardStop = field('Hard stop');
  const overrun = Number.isFinite(lock.ms) && Number.isFinite(Date.parse(hardStop)) && lock.ms >= Date.parse(hardStop);
  const cause = /^released\b/.test(String(lock.subject || ''))
    ? 'the previous run released its lock with unfinished cards'
    : overrun ? 'the run was still active at or beyond its hard stop; the termination cause was not recorded'
      : 'unreported session termination; no signal or exception was recorded';
  return `Stop cause: ${cause}.`
    + ` Previous run: ${lock.run || 'not recorded'}. Started: ${field('Started')}. Last recorded phase: ${phase}.`
    + ` Last lock stamp: ${Number.isFinite(lock.ms) ? new Date(lock.ms).toISOString() : 'not recorded'}.`
    + ` Configured hard stop: ${hardStop}.`;
}

function deriveKey(keyMaterial) {
  if (!keyMaterial || typeof keyMaterial !== 'string') throw new Error('no key material for the Codex login store');
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(keyMaterial), Buffer.from(HKDF_SALT), Buffer.from('auth.json'), 32));
}

/** Encrypt auth.json bytes. Returns base64 of iv(12) | tag(16) | ciphertext. */
function encryptAuth(plain, keyMaterial) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(keyMaterial), iv);
  const ct = Buffer.concat([cipher.update(Buffer.from(plain)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

/** Inverse of encryptAuth. Throws on a wrong key or a tampered blob. */
function decryptAuth(b64, keyMaterial) {
  const buf = Buffer.from(String(b64).trim(), 'base64');
  if (buf.length < 29) throw new Error('stored Codex login is truncated');
  const decipher = crypto.createDecipheriv('aes-256-gcm', deriveKey(keyMaterial), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}

/** `last_refresh` of an auth.json text, or '' when absent/unparseable. */
function authLastRefresh(text) {
  try { return String(JSON.parse(text).last_refresh || ''); } catch { return ''; }
}

// access_expires (BRO-6139): the access token's expiry, a time and not a secret, so the lane
// alarm can tell from outside whether a refresh was saved after the login expired.
function authCommentBody(blob, lastRefresh, nowIso, accessExpiresIso = '') {
  return [
    AUTH_MARKER,
    'Encrypted Codex login for the daily Codex runner (scripts/codex/auth-store.js). Do not edit or delete.',
    `last_refresh: ${lastRefresh || 'unknown'} · saved: ${nowIso}${accessExpiresIso ? ` · access_expires: ${accessExpiresIso}` : ''}`,
    '```',
    blob,
    '```',
  ].join('\n');
}

/** The access token's expiry of an auth.json text as ISO, '' when unreadable (never the token). */
function authAccessExpires(text) {
  try { const ms = jwtExpMs(JSON.parse(text).tokens.access_token); return Number.isFinite(ms) ? new Date(ms).toISOString() : ''; } catch { return ''; }
}

/**
 * The storage comment's public stamps only (never the blob): { lastRefreshMs, savedMs, accessExpiresMs }
 * (NaN when absent), or null if the body is not the storage comment.
 */
function parseAuthMeta(body) {
  if (typeof body !== 'string' || !body.startsWith(AUTH_MARKER)) return null;
  const at = (k) => Date.parse((body.match(new RegExp(`${k}: (\\S+)`)) || [])[1] || '');
  return { lastRefreshMs: at('last_refresh'), savedMs: at('saved'), accessExpiresMs: at('access_expires') };
}

/** { blob, lastRefresh } from a storage comment body, or null if not one. */
function parseAuthComment(body) {
  if (typeof body !== 'string' || !body.startsWith(AUTH_MARKER)) return null;
  const m = body.match(/```\n([A-Za-z0-9+/=\n]+?)\n```/);
  if (!m) return null;
  const lr = body.match(/last_refresh: (\S+)/);
  return { blob: m[1].replace(/\n/g, ''), lastRefresh: lr && lr[1] !== 'unknown' ? lr[1] : '' };
}

/**
 * Which way to sync. Refresh tokens rotate, so the copy with the newer
 * last_refresh wins; equal stamps mean nothing to do.
 */
function syncDirection(localLastRefresh, storedLastRefresh) {
  if (!localLastRefresh && !storedLastRefresh) return 'none';
  if (!storedLastRefresh) return 'save';
  if (!localLastRefresh) return 'restore';
  if (localLastRefresh === storedLastRefresh) return 'none';
  return localLastRefresh > storedLastRefresh ? 'save' : 'restore';
}

const VERDICTS = ['SHIP-WITH-FIXES', 'SHIP', 'REJECT'];

/** Last `VERDICT: X` line in a reviewer's text, or 'NONE'. Bold/markdown tolerated. */
function parseVerdict(text) {
  // Line-anchored only: a blocking line that mentions "VERDICT: SHIP" mid-sentence must not count.
  const re = /^[\s>*_#-]*VERDICT:\**\s*\**\s*(SHIP-WITH-FIXES|SHIP|REJECT)\b/gm;
  let m; let last = 'NONE';
  while ((m = re.exec(String(text || ''))) !== null) last = m[1];
  return VERDICTS.includes(last) ? last : 'NONE';
}

/**
 * Shares of the weekly ChatGPT Codex allowance each caller may use. The reading is the 7-day
 * usage window Codex itself reports (used_percent of the owner's ChatGPT plan), so the same
 * percentage is more work on a bigger plan. Owner raised the card runner from 60 on 2026-12-19
 * after moving to the top ChatGPT plan (BRO-9517). The order is the point: the shadow
 * cross-check yields first, then the card runner, then thread hand-overs, and the last 5%
 * stays free for the Codex review every landing runs.
 */
const WEEKLY_CAP_PCT = Object.freeze({ crossCheck: 75, runner: 85, delegate: 95 });

/**
 * Newest weekly allowance reading in the Codex rollouts under <codexHome>/sessions, or null.
 * Shared by the daily runner and the Claude cross-check (scripts/codex/check-claude.js), so
 * neither has to require the other. The newest rollout can be one that has not logged a
 * rate-limit reading yet (just started, or aborted early), so it falls back through the next few.
 */
function weeklyPctFromSessions(codexHome) {
  const fs = require('fs');
  const path = require('path');
  const files = [];
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) { try { files.push({ p, m: fs.statSync(p).mtimeMs }); } catch { /* vanished */ } }
    }
  };
  walk(path.join(codexHome, 'sessions'));
  files.sort((a, b) => b.m - a.m);
  for (const f of files.slice(0, 8)) {
    try { const pct = latestWeeklyPercent(fs.readFileSync(f.p, 'utf8')); if (pct != null) return pct; } catch { /* unreadable */ }
  }
  return null;
}

/** Highest weekly (secondary or primary 10080-minute) used_percent in rollout JSONL text. */
function latestWeeklyPercent(rolloutText) {
  let pct = null;
  for (const line of String(rolloutText || '').split('\n')) {
    if (!line.includes('rate_limits')) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    const rl = findRateLimits(row);
    if (!rl) continue;
    for (const w of [rl.primary, rl.secondary]) {
      if (w && Number.isFinite(w.used_percent) && (w.window_minutes == null || w.window_minutes >= 10080)) pct = w.used_percent;
    }
  }
  return pct;
}

function findRateLimits(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return null;
  if (obj.rate_limits && typeof obj.rate_limits === 'object') return obj.rate_limits;
  for (const v of Object.values(obj)) {
    const r = findRateLimits(v, depth + 1);
    if (r) return r;
  }
  return null;
}

// Attempts a card may take: a plain REJECT gets one fix round (like before); a
// SHIP-WITH-FIXES verdict (right approach, specific findings left) gets one more.
const MAX_ATTEMPTS = 2;
const MAX_ATTEMPTS_SHIP_WITH_FIXES = 3;

/**
 * After a Codex attempt and its Claude check:
 *  - SHIP with a diff  -> 'land'
 *  - SHIP with no diff -> 'close-already-fixed' (Claude confirmed nothing was needed)
 *  - no diff because the environment blocked Codex (its ENVIRONMENT-BLOCKED line), once per
 *    card -> 'env-retry': the same attempt again with the findings; it does not use up a round
 *  - SHIP-WITH-FIXES -> 'fix-round' until attempt 3
 *  - REJECT with no diff -> 'bounce' at once (BRO-8838: a second round on a blocked card was empty 7 of 7 times)
 *  - anything else (a REJECT with a diff) -> 'fix-round' on attempt 1, then 'bounce' (card back to Todo with the findings)
 */
function nextStep({ verdict, hasDiff, attempt, envBlocked = false, envRetryUsed = false }) {
  if (verdict === 'SHIP') return hasDiff ? 'land' : 'close-already-fixed';
  if (!hasDiff && envBlocked && !envRetryUsed) return 'env-retry';
  // BRO-8838: a REJECT of an attempt that changed nothing goes straight back. In 37 hours (2026-12-05/06) 7 cards got
  // a second round after an empty first one, and all 7 second rounds were empty too (blocked cards: another repo,
  // npm install, a workflow file, open-ended research), each costing a Codex exec and a Claude check.
  if (!hasDiff && verdict === 'REJECT') return 'bounce';
  const cap = verdict === 'SHIP-WITH-FIXES' ? MAX_ATTEMPTS_SHIP_WITH_FIXES : MAX_ATTEMPTS;
  return attempt >= cap ? 'bounce' : 'fix-round';
}

/** Codex's `ENVIRONMENT-BLOCKED: <what>` report line (runner-prompt.md asks for it), or null. */
function parseEnvBlocked(report) {
  const m = /^[\s>*_#-]*ENVIRONMENT-BLOCKED:\**\s*(.+)$/m.exec(String(report || ''));
  if (!m) return null;
  const what = m[1].trim();
  return what && !/^(none|no|n\/a)\.?$/i.test(what) ? what.slice(0, 500) : null;
}

/**
 * The reviewer's `REMAINING: <item>` lines: card items a correct change leaves undone (a
 * backfill that needs the private data repos, a live scrape). `REMAINING: none` -> [].
 * A SHIP with items lands, then the card goes back to Todo with them, not to Done.
 */
function parseRemaining(text) {
  const out = [];
  const re = /^[\s>*_#-]*REMAINING:\**\s*(.+)$/gm;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const item = m[1].trim();
    if (item && !/^(none|nothing|n\/a)\.?$/i.test(item)) out.push(item.slice(0, 400));
  }
  return out;
}

/**
 * Private data the runner gives each fresh worktree (after `git clean -x` wipes it), by
 * explicit allow-list: never a blanket copy of every gitignored data/ entry (billing PII,
 * subscriber lists and aggregator archives sit there too, and a symlinked directory slips
 * past a trailing-slash .gitignore rule). Files are COPIED, so a test or Codex write never
 * reaches the shared clone; the one directory, review-texts, is a symlink (too big to copy).
 * The gitignored part of scripts/setup-local-data.sh's SYMLINK/COPY/GENERATED lists (tracked
 * ones such as awards.json come with the checkout).
 */
const DATA_FILES = [
  'shows.json', 'reviews.json', 'commercial.json', 'diary-shows.json', 'retired-show-ids.json', 'deleted-shows.json',
  'critic-slug-aliases.json', 'audience-buzz.json', 'critic-consensus.json',
  'critic-registry.json', 'grosses.json', 'grosses-history.json', 'mezzanine-productions-raw.json',
  'cast-manifest.json', 'actor-slugs.json',
];
const DATA_DIRS = ['review-texts'];

/**
 * BRO-9555: env for the Codex land check's lint-workflows gate. land-gauntlet.sh runs its
 * live-data-lane step only when LAND_BASE is set, and that step blocks only when armed;
 * land.yml sets both (LAND_LIVE_DATA_LANE_ARMED from a repo variable), and so does
 * land-local-check.js (BRO-7101). The Codex check passed neither, so it skipped the step and
 * pushed branches land.yml then refused (land/codex-bro-9452, land/codex-bro-9652, Dec 19-20).
 * `base` is the commit the card's branch started from.
 */
function lintWorkflowsGateEnv(base, env = process.env) {
  if (typeof base !== 'string' || !base.trim()) throw new Error('lintWorkflowsGateEnv: base commit required');
  // Kill switch, as in land-local-check.js: LAND_LIVE_DATA_LANE_ARMED=0 in the runner's env (the
  // sandbox does not inherit it, so it is read here) drops the step back to advisory.
  const armed = typeof env.LAND_LIVE_DATA_LANE_ARMED === 'string' ? env.LAND_LIVE_DATA_LANE_ARMED : '1';
  const gate = { GAUNTLET_GATES: 'lint-workflows', LAND_BASE: base, LAND_LIVE_DATA_LANE_ARMED: armed };
  // Only SB.run receives this PATH, on both branch and baseline. Never set
  // process.env.PATH. The slot has a separate uid and cannot modify this pair.
  const dir = env.CODEX_LINT_TOOLS;
  if (env.CI !== 'true' || env.GITHUB_ACTIONS !== 'true' || typeof env.PATH !== 'string' ||
      !env.PATH || typeof dir !== 'string' || !/^\/tmp\/bsc-lint\.[0-9a-f]{24}$/.test(dir)) return gate;
  try {
    const fs = require('node:fs');
    const uid = process.getuid();
    const group = fs.lstatSync(dir);
    if (!group.isDirectory() || group.uid !== uid || (group.mode & 0o7777) !== 0o755 ||
        fs.readdirSync(dir).sort().join(',') !== 'actionlint,gitleaks') return gate;
    // Check the same pins as codex-runner.yml on the opened files, not
    // just their names or metadata. Do not block on an unexpected pipe.
    const { createHash } = require('node:crypto');
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    if (O_NOFOLLOW == null || O_NONBLOCK == null) return gate;
    for (const [tool, length, digest] of [
      ['actionlint', 5132440, '9f7dedb4e23f89f2922073d1a6720405b7b520d4f5832ebb96f0d55a2958886c'],
      ['gitleaks', 7331992, '50b742abd7daad8bbddb6301f3017efb680632d9a5b3b4d8f137b3aac250e359'],
    ]) {
      const fd = fs.openSync(dir + '/' + tool, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
      try {
        const file = fs.fstatSync(fd);
        if (!file.isFile() || file.nlink !== 1 || file.uid !== uid ||
            (file.mode & 0o7777) !== 0o555 || file.size !== length) return gate;
        if (createHash('sha256').update(fs.readFileSync(fd)).digest('hex') !== digest) return gate;
      } finally { fs.closeSync(fd); }
    }
    gate.PATH = dir + ':' + env.PATH;
  } catch { /* No staged pair. The normal audit still runs and reports absent tools. */ }
  return gate;
}

/**
 * Remove a worktree's data dir whether it is the symlink provideData() made or a real
 * directory a test created while the link was dropped (land-check batches and the reviewer
 * run without it). fs.rmSync(p, {force:true}) on a real directory throws EISDIR, which
 * bounced every card of the 2026-10-10 22:47 run. A real directory is removed only when it
 * resolves inside `root` (the disposable worktree); a symlink is unlinked, never followed,
 * so the shared clone it points at is never touched. -> 'none'|'unlinked'|'removed'|'skipped'
 */
function dropDataDir(p, root) {
  const fs = require('fs');
  const path = require('path');
  let st;
  try { st = fs.lstatSync(p); } catch { return 'none'; }
  if (st.isSymbolicLink() || !st.isDirectory()) { fs.unlinkSync(p); return 'unlinked'; }
  const real = fs.realpathSync(p);
  const base = fs.realpathSync(root) + path.sep;
  if (!real.startsWith(base)) return 'skipped';
  fs.rmSync(real, { recursive: true, force: true });
  return 'removed';
}

/** True when a git config text stores a credential in a remote URL (never hand that clone to Codex). */
function hasCredentialRemote(gitConfigText) {
  return /^\s*(?:url|pushurl)\s*=\s*\S*:\/\/[^/\s@]+@/m.test(String(gitConfigText || ''));
}

const SECRET_PATTERNS = [
  /"refresh_token"\s*:/,
  /"access_token"\s*:\s*"ey/,
  /\beyJhbGciOi[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/, // a JWT
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/,
  /\blin_api_[A-Za-z0-9]{20,}/,
];

/** True when an added diff line carries token material (refuse to push). */
// Env vars Codex and the reviewer must not see. GIT_CONFIG_KEY_n/VALUE_n are git's own
// env config (the proxy's github URL rewrites); dropping KEY_n while GIT_CONFIG_COUNT stays
// makes every git command fail, which silently blinded the reviewer.
const SECRET_ENV = /KEY|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|WEBHOOK|ASKPASS|AUTH|PRIVATE|DSN/i;
// The Claude reviewer authenticates with its own session vars; Codex never gets them.
function keepEnvVar(name, { reviewer = false } = {}) {
  if (/^GIT_CONFIG_/.test(name)) return true;
  if (reviewer && /^(CLAUDE_|ANTHROPIC_)/.test(name)) return true;
  return !SECRET_ENV.test(name);
}

/** True when the reviewer's Claude login is an env key the sandbox user can be handed (BRO-5649). */
function reviewerSandboxAuth(env) {
  return Boolean(env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN);
}
// Where runner secrets live, for a reviewer that has to run as the runner (a cloud container's
// login is a root-only file). Its tools are Read/Grep/Glob, so these rules close its reach.
const REVIEWER_READ_DENY = ['/root/**', '/home/*/.claude/**', '/home/*/.ssh/**', '/home/*/.config/**', '/proc/**', '/etc/shadow', '/run/**', '/var/run/**', '**/.env', '**/.env.*', '**/.git/config', '**/.git/credentials']
  .map((p) => `Read(${p.startsWith('/') ? `/${p}` : p})`); // Read rules cover Grep and Glob too

// Pushes from the Codex or reviewer shells go nowhere: only the runner lands, after the check.
const PUSH_BLOCK = 'https://push-blocked.invalid/';
const PUSH_PREFIXES = ['https://github.com/', 'http://github.com/', 'git@github.com:', 'ssh://git@github.com/'];

function scrubEnv(env, opts = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (keepEnvVar(k, opts)) out[k] = v;
  let n = Number(out.GIT_CONFIG_COUNT) || 0;
  for (const prefix of PUSH_PREFIXES) {
    out[`GIT_CONFIG_KEY_${n}`] = `url.${PUSH_BLOCK}.pushInsteadOf`;
    out[`GIT_CONFIG_VALUE_${n}`] = prefix;
    n += 1;
  }
  out.GIT_CONFIG_COUNT = String(n);
  return out;
}

/** Replace known secret values (from env) and token-shaped strings before text is posted anywhere. */
function redactSecrets(text, env = {}) {
  let s = String(text || '');
  const values = Object.entries(env)
    .filter(([k, v]) => SECRET_ENV.test(k) && !/^GIT_CONFIG_/.test(k) && typeof v === 'string' && v.length >= 12)
    .map(([, v]) => v)
    .sort((a, b) => b.length - a.length);
  for (const v of values) s = s.split(v).join('[redacted]');
  return s
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[redacted-jwt]')
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, '[redacted-key]')
    .replace(/\blin_api_[A-Za-z0-9]{20,}/g, '[redacted-key]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted-key]')
    .replace(/\b(?:phx|phc)_[A-Za-z0-9]{20,}/g, '[redacted-key]') // BRO-9566: PostHog keys
    .replace(/\bsntry[su]_[A-Za-z0-9+/=_-]{20,}/g, '[redacted-key]') // BRO-9566: Sentry auth tokens
    .replace(/("(?:refresh_token|access_token|id_token)"\s*:\s*")[^"]+/g, '$1[redacted]');
}

/** Card description plus its comments (oldest first), so acceptance corrections in comments reach both models. */
function cardBody(description, comments, { maxDesc = 30000, maxComments = 14000, maxEach = 2500 } = {}) {
  const desc = String(description || '').slice(0, maxDesc);
  const list = (Array.isArray(comments) ? comments : [])
    .filter((c) => c && String(c.body || '').trim())
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const parts = [];
  let used = 0;
  for (const c of list.slice().reverse()) { // keep the newest when over budget
    const one = `--- comment ${String(c.createdAt || '').slice(0, 16)} ---\n${String(c.body).slice(0, maxEach)}`;
    if (used + one.length > maxComments) break;
    parts.unshift(one);
    used += one.length;
  }
  if (!parts.length) return desc;
  const skipped = list.length - parts.length;
  return `${desc}\n\n## Card comments (oldest first${skipped ? `; ${skipped} older omitted` : ''}; a newer comment can correct the description)\n\n${parts.join('\n\n')}`;
}

function looksLikeSecretLeak(diffText) {
  return String(diffText || '').split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
    .some((l) => SECRET_PATTERNS.some((re) => re.test(l)));
}

/**
 * Fill {{ID}} {{TITLE}} {{DATA}} {{EXTRA}} {{BODY}} {{WORKTREE}} {{BASE}} in a prompt template. One pass, so text
 * inside a card body or report that looks like a placeholder is never expanded.
 */
function fillPrompt(template, { id, title, body, extra = '', data = '', worktree = '', base = '' }) {
  const vals = { ID: id, TITLE: title || '', BODY: body || '', EXTRA: extra || '', DATA: data || '', WORKTREE: worktree || '', BASE: base || '(not available in this run: say which failures you could not compare)' };
  return template.replace(/\{\{(ID|TITLE|BODY|EXTRA|DATA|WORKTREE|BASE)\}\}/g, (_, k) => vals[k]);
}

/**
 * True when the runner posted a partial-landing note (PARTIAL_MARKER) on the card since
 * sinceMs (the claim's startedAt): that landing leaves card items undone, so whichever path
 * settles it sends the card back to Todo, never to Done. No sinceMs: nothing counts.
 */
function landingIsPartial(comments, sinceMs) {
  if (!Number.isFinite(sinceMs)) return false;
  return (Array.isArray(comments) ? comments : []).some((c) => c && String(c.body || '').includes(PARTIAL_MARKER)
    && Number.isFinite(Date.parse(c.createdAt)) && Date.parse(c.createdAt) >= sinceMs - ORPHAN_CLOCK_SKEW_MS);
}

/**
 * True for a runner note that says Codex itself failed the card. A "stopped mid-card" note is
 * the runner's own error (disk full, lost lock), not Codex's: on 2026-10-15 07:41 a full disk
 * crashed 17 cards in two minutes and the marker on those notes banned all 17 from Codex for
 * 14 days (BRO-5287). Those notes no longer carry the marker; older ones are ignored here.
 */
function isCodexBounce(body) {
  const b = String(body || '');
  return b.startsWith(BOUNCED_MARKER) && !b.startsWith(`${BOUNCED_MARKER}\n${CRASH_HEADING}`);
}
const CRASH_HEADING = '## Codex runner: stopped mid-card';
const isCrashNote = (body) => { const b = String(body || ''); return b.startsWith(CRASH_HEADING) || b.startsWith(`${BOUNCED_MARKER}\n${CRASH_HEADING}`); };

// A blocker phrase counts only in a sentence that says something is blocked, and not when negated
// ("no owner decision needed", "DECISION NEEDED: none"). BRO-6144 ship-check: bare keywords banned
// plain failures for 60 days ("works on the Mac", "tests pass without credentials").
const BOUNCE_BLOCKER_VERB_RE = /\b(?:blocked|cannot|can't|could not|couldn't|unable|unavailable|requires?|needs?|remain(?:s|ing)?|waits?|pending|only)\b/i;
const BOUNCE_NEG_BEFORE_RE = /\b(?:no|not|without|none|never|nor)\b[^.\n;]{0,30}$/i;
const BOUNCE_NEG_AFTER_RE = /^[^.\n]{0,12}\b(?:none|not (?:needed|required)|n\/a)\b/i;
const BOUNCE_CRED_RE = /\b(?:missing|unset|lacks?)\s+(?:the\s+)?(?:\w+\s+)?credentials?\b|\bcredentials?\s+(?:are\s+|is\s+)?(?:missing|unavailable|not (?:set|available))|\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:ID|KEY|TOKEN|SECRET)\b[^.\n]{0,40}\b(?:unset|missing|not set)/;
const BOUNCE_MAC_RE = /\bowner'?s Mac\b|\bMac[- ](?:only|host)\b|\bprivate hook\b|\breal dispatch ledger\b/i;
const BOUNCE_OWNER_RE = /\bowner (?:decision|approval|call|judg(?:e)?ment)\b|\bneeds? (?:an? |the )?owner\b|\bACTION NEEDED FROM YOU\b|\bDECISION NEEDED\b|\bpending (?:an? |the )?owner\b/i;
const BOUNCE_FORBIDDEN_RE = /\b(?:workflow|(?:shared|composite)[- ]action) (?:edits?|files?|changes?) (?:were |are |is )?(?:forbidden|not allowed|off[- ]limits)|\b(?:edit(?:s|ing)?|chang(?:e|es|ing)|modif(?:y|ies|ying))\b[^.\n]{0,60}\bworkflows?\b[^.\n]{0,80}\b(?:forbid|prohibit|not allowed|off[- ]limits|expressly|which your instructions)|\.github\/[\w./*-]*[^.\n]{0,60}\b(?:(?<!\bnot )forbidden|not allowed|(?<!\bnot )off[- ]limits)/i;
// The report's verdict says the change is already there; a bare "no files changed" also describes a
// run that found the work undoable, so it does not count (BRO-6144 backtest: 11 of 24 first matches were that).
const BOUNCE_ALREADY_RE = /\balready (?:fixed|implemented|on (?:`?origin\/)?main|met)\b/i;
// A report that still has failing tests is a plain failure whatever else it mentions.
const BOUNCE_FAILING_RE = /\b[1-9]\d* (?:tests?\s+)?(?:fail|failed|failing)\b|\btests? (?:still )?fail/i;

/** True when `re` matches in a sentence of `text` that is not negated at the match. */
function bounceSays(re, text, { needVerb = false } = {}) {
  for (const sentence of String(text).split(/(?<=[.!?])\s+|\n+/)) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of sentence.matchAll(g)) {
      if (BOUNCE_NEG_BEFORE_RE.test(sentence.slice(Math.max(0, m.index - 40), m.index))) continue;
      if (BOUNCE_NEG_AFTER_RE.test(sentence.slice(m.index + m[0].length, m.index + m[0].length + 30))) continue;
      if (needVerb && !BOUNCE_BLOCKER_VERB_RE.test(sentence)) continue;
      return true;
    }
  }
  return false;
}

// How the runner lists changed paths before judging them. -z: git prints paths raw and NUL-separated;
// without it a name with a non-ASCII byte, tab or quote comes back as "\".github/actions/caf\\303\\251/action.yml\"",
// which no prefix test recognises.
const NAME_LIST_FLAGS = ['--name-only', '--no-renames', '-z'];
const parseNameList = (out) => String(out || '').split('\0').filter(Boolean);

/**
 * Paths the runner never lands, whatever the card says. Everything under .github/ is the
 * automation itself: the scheduled jobs, the shared actions every job calls (they run inside
 * every workflow, with its secrets), dependabot and the freeze exemptions. The block used to
 * cover only .github/workflows/, so a Codex edit to a shared action landed after the ordinary
 * check, twice in October 2026 (BRO-9517). Fail closed: a new folder under .github/ is barred
 * until someone decides otherwise. -> the block reason, or null when no path is barred.
 */
const NEVER_LAND_PREFIX = '.github/';
function neverLandBlock(names) {
  const hit = (names || []).map((n) => String(n || '')).find((n) => n.startsWith(NEVER_LAND_PREFIX));
  if (!hit) return null;
  const scope = hit.startsWith('.github/workflows/') ? '.github/workflows/**' : hit.startsWith('.github/actions/') ? '.github/actions/**' : '.github/**';
  return `Codex edited ${scope}, which the runner never lands`;
}

/**
 * Why a card Codex handed back could not be worked, from the runner's own signals: the
 * ENVIRONMENT-BLOCKED line, the pre-review block, the reviewer's REMAINING lines and the head of
 * Codex's report (its verdict line, before the checklist). -> one of 'forbidden-files',
 * 'missing-credential', 'mac-or-private', 'owner-decision', 'already-fixed', 'genuine-failure'.
 * Only a card with a real blocker is structural; everything unmatched stays 'genuine-failure'
 * and keeps the old time-based ban.
 */
function classifyBounce({ envBlocked = null, blocked = null, remaining = [], report = '', uiApproval = false, held = null } = {}) {
  // BRO-9942: the change edits a listed automation file; the whole card is held for a Claude worker. It wins
  // over the UI hold (that note carries the visual-approval step too): the card belongs to the Claude lane either way.
  if (held === 'automation') return 'automation-hold';
  // BRO-7636: a UI diff is held for the visual-approval route; Codex's change is not wrong, so it is no failure.
  if (uiApproval || held === 'ui') return 'ui-approval';
  const text = [envBlocked, blocked, ...(Array.isArray(remaining) ? remaining : []), stripRecovered(report).slice(0, 700)]
    .filter(Boolean).join('\n');
  // A pre-review block is Codex's own slip unless it touched workflows (a symlink or token material is not structural).
  if (/\.github\/workflows|Codex edited \.github\/|trust ladder/.test(String(blocked || '')) || bounceSays(BOUNCE_FORBIDDEN_RE, text)) return 'forbidden-files';
  if (BOUNCE_FAILING_RE.test(text)) return 'genuine-failure';
  if (bounceSays(BOUNCE_CRED_RE, text, { needVerb: true })) return 'missing-credential';
  if (bounceSays(BOUNCE_MAC_RE, text)) return 'mac-or-private';
  if (bounceSays(BOUNCE_OWNER_RE, text)) return 'owner-decision';
  if (bounceSays(BOUNCE_ALREADY_RE, text)) return 'already-fixed';
  return 'genuine-failure';
}
/**
 * BRO-8798. The class a bounce note records. When Codex said "already fixed" and the Done gate refused the close
 * (it runs the card's own VERIFY on a fresh origin/main checkout, so the claim was disproved), the 'already-fixed'
 * reading of Codex's report is wrong: recording it held the card away from Codex for 60 days as a structural
 * bounce. It is Codex's miss, a plain 'genuine-failure'. Every other class (Mac, owner, credential) stands.
 * A refusal whose check never ran (verify-cmd-infra-timeout, linear-cmd-execution.js) disproves nothing, so
 * Codex's own reading stands then.
 */
/**
 * BRO-8838: the opening line of a bounce note when the independent check said SHIP and the land preflight
 * (land-preflight.mjs: rebase, tests, pending-plan checks) refused the push. It used to read "did not pass the
 * checks", which hid that Codex's change had passed review.
 */
const LAND_BLOCKED_WHY = 'The independent check passed Codex\'s change, but the land preflight blocked the push (its reason is below), so nothing was pushed.';
function bounceClassFor({ refusedClose = false, refusalOut = '', ...signals } = {}) {
  const cls = classifyBounce(signals);
  const disproved = refusedClose && !/\bverify-cmd-infra-timeout\b/.test(String(refusalOut || ''));
  return disproved && cls === 'already-fixed' ? 'genuine-failure' : cls;
}
/** The class line a bounce note carries, put on the line after the heading. */
const bounceClassLine = (cls) => `<!-- codex-bounce-class: ${cls} -->`;
/**
 * BRO-7639: the Todo note a bounced card gets. A UI hold whose commit reached a ref carries the
 * CODEX-UI-HOLD line (codex-ui-hold.js) that cloud-worker-pick.js prints as pick.uiHold.
 */
function bounceTodoNote({ bounceClass, holdRef = null, handoffLine = null, appendix = [], why, summary }) {
  // One parseable hand-off line: BRO-9942's automation hold when given, else BRO-7639's UI hold ref.
  const holdLine = handoffLine ? `\n${handoffLine}` : holdRef ? `\n${require('./codex-ui-hold.js').uiHoldHandoffLine(holdRef)}` : '';
  const tailBlock = Array.isArray(appendix) && appendix.length ? `\n${appendix.join('\n')}` : '';
  return `${BOUNCED_MARKER}\n## Codex runner: not landed, left for the Claude worker\n${bounceClassLine(bounceClass)}${holdLine}\n\n${why} Findings for whoever takes it next:\n\n${summary}${tailBlock}`;
}
// Quoted text can never close the fence, nor carry a codex-land-failures line of its own (a report
// quoting an earlier note must not be read as this card's failures).
const fencedBlock = (text) => `\`\`\`\n${String(text).replace(/```/g, "'''").replace(/<!-- codex-land-failures:/g, '<!- codex-land-failures:')}\n\`\`\``;
const lastChars = (text, n) => (text.length > n ? `...${text.slice(-n)}` : text);
/**
 * BRO-10027. One new land-check failure as the runner's report lists it: "- <file>::<name>", with
 * the assertion text (if any) on the lines below.
 */
function landFailureLine(f) {
  return `- ${f.file}::${f.name}${f.payload ? `\n${String(f.payload).slice(0, 600)}` : ''}`;
}
// The file part is any run without spaces (a route test can sit under a [slug] folder). The
// " [testCodeFailure]" kind tag is dropped, so a timeout and an assertion are the same check.
const LAND_FAILURE_LINE_RE = /^- (\S+?)::(.+?)(?: \[[A-Za-z]+\])?\s*$/;
/**
 * BRO-10360. One red gate's block in the runner's land-check report. Compared with fresh main: the
 * gate, its reason, then one landFailureLine per new failure (the lines the note's
 * codex-land-failures line is built from). When the base side gave nothing to compare with
 * (decision.baseUnusable, land-gate-delta.js) the failures are listed only because nothing could be
 * subtracted, so every line is indented and marked: landFailureNamesIn reads no name from the
 * block (not from a payload line either), and no check is counted for it.
 */
// A named function, not an inline arrow: review-write-safety.js follows variable names file-wide, and a
// variable built from ".file" text would mark every later use of its name as a review-file path.
function landUncomparedLine(f) {
  return `${f.file}::${f.name} (not compared)${f.payload ? `\n${String(f.payload).slice(0, 600)}` : ''}`;
}
const LAND_NOT_COMPARED_MARK = '[not compared with fresh main, so nothing shows whether the change causes these; not counted against any check]';
function landGateReport({ gate, decision, branchTail = '' }) {
  const lines = decision.newFailures.map(landFailureLine);
  if (!decision.baseUnusable) return `${gate}: ${decision.reason}\n${lines.join('\n') || branchTail}`;
  const body = decision.newFailures.length ? decision.newFailures.map(landUncomparedLine).join('\n') : String(branchTail);
  return `${gate}: ${decision.reason}\n  ${LAND_NOT_COMPARED_MARK}\n${body.split('\n').map((l) => `  ${l}`).join('\n')}`;
}
const LAND_NOT_JUDGED_LINE = 'LAND CHECKS NOT JUDGED: no failing gate could be compared with fresh main, because the base run gave no usable result. A runner problem until shown otherwise, not a verdict on the change.';
/** blocks: [{ text, baseUnusable }] -> the whole report (null for none), led by LAND_NOT_JUDGED_LINE when no block was compared. */
function landReport(blocks) {
  const list = (Array.isArray(blocks) ? blocks : []).filter((b) => b && b.text);
  if (!list.length) return null;
  const text = list.map((b) => b.text).join('\n\n');
  return list.every((b) => b.baseUnusable) ? `${LAND_NOT_JUDGED_LINE}\n\n${text}` : text;
}
/**
 * For a report that mixes compared and uncompared gates (a REJECT on the compared ones): the sentence
 * that keeps the surrounding words ("failures it adds over fresh main") true. '' for any other report.
 */
const landMixedNote = (text) => (String(text || '').includes(LAND_NOT_COMPARED_MARK) && !landNotJudged(text)
  ? 'Only the gates without a "not compared" mark are confirmed as new over fresh main. For a marked gate fresh main gave no usable result, so nothing shows whether this change causes its failures.'
  : '');
/** True for a land-check report in which no failing gate could be compared with fresh main (landReport). */
const landNotJudged = (text) => String(text || '').startsWith(LAND_NOT_JUDGED_LINE);
/** -> the "<file>::<name>" names in a land-check report built from landFailureLine, in order, each once. */
function landFailureNamesIn(text) {
  const names = [];
  for (const line of String(text || '').split('\n')) {
    const hit = LAND_FAILURE_LINE_RE.exec(line);
    if (hit && !names.includes(`${hit[1]}::${hit[2]}`)) names.push(`${hit[1]}::${hit[2]}`);
  }
  return names;
}
const LAND_FAILURES_MARK_RE = /^<!-- codex-land-failures: (\[.*\]) -->$/gm;
const LAND_FAILURES_MAX = 100; // a card with more new failures than this is a broken runner, which other alarms see
const LAND_CHECKS_HEADING = 'have new failures on this branch that fresh main does not have';
/**
 * The machine-readable line a hand-back note carries when land's checks turned the card back: the
 * full list of failing checks, taken before the note cuts the check text to its tail. ">" is
 * written as its JSON escape, so a test name can never close the comment early. '' for no names.
 * At most LAND_FAILURES_MAX names, each cut to 300 characters.
 */
function landFailuresMark(names) {
  const list = [...new Set((Array.isArray(names) ? names : []).map((n) => String(n).slice(0, 300)))].slice(0, LAND_FAILURES_MAX);
  return list.length ? `<!-- codex-land-failures: ${JSON.stringify(list).replace(/>/g, '\\u003e')} -->` : '';
}
/**
 * The findings block of a hand-back note: Codex's report, then the check that judged it (its last
 * 2000 characters). landFailures (names from landFailureNamesIn, only when land's checks are what
 * rejected the card) adds the line the lane alarm reads.
 */
function handBackFindings({ report, verdict, checkText, landFailures = null }) {
  const mark = landFailuresMark(landFailures);
  return `### Codex report\n${fencedBlock(lastChars(String(report ?? ''), 2500))}\n\n### Independent check (${verdict})\n${fencedBlock(lastChars(String(checkText ?? ''), 2000))}${mark ? `\n${mark}` : ''}`;
}
/**
 * -> the land checks a runner hand-back note says turned the card back ("<file>::<name>"), in
 * order, each once; [] for any other comment. Read only from the note's codex-land-failures line
 * (the last one, which the runner writes after the fenced blocks).
 *
 * legacy: also read a note written before that line existed, from its "### Independent check
 * (REJECT)" block when that block is land's check report or was cut before its heading. A cut
 * reviewer verdict that quotes "- a::b" lines is read the same way, so this is for replaying old
 * notes, never for the alarm.
 */
function landFailureNames(body, { legacy = false } = {}) {
  const b = String(body || '');
  if (!b.startsWith(BOUNCED_MARKER)) return [];
  const marks = [...b.matchAll(LAND_FAILURES_MARK_RE)];
  if (marks.length) {
    try { const list = JSON.parse(marks[marks.length - 1][1]); return Array.isArray(list) ? [...new Set(list.map(String))] : []; } catch { return []; }
  }
  if (!legacy) return [];
  const m = /### Independent check \(REJECT\)\n```[^\n]*\n([\s\S]*?)\n```/.exec(b);
  if (!m || !(m[1].includes(LAND_CHECKS_HEADING) || m[1].startsWith('...'))) return [];
  return landFailureNamesIn(m[1]);
}
/** -> the class a bounce note records, or null for a note written before BRO-6144. */
function bounceClassOf(body) {
  const m = BOUNCE_CLASS_RE.exec(String(body || ''));
  return m ? m[1] : null;
}

/** The comments after the newest retry note (all of them when there is none). */
// BRO-8838: a CODEX-OK comment resets the bounce history too. Every bounce note says a CODEX-OK line sends the card
// back, but the 14-day plain-bounce ban ignored it, so a re-queued card was skipped as "bounced recently" (live 2026-12-06).
function sinceRetry(comments) {
  const at = comments.reduce((m, c) => (String(c.body || '').startsWith(RETRY_MARKER) || CODEX_OK_RE.test(String(c.body || '')) ? Math.max(m, Date.parse(c.createdAt)) : m), -Infinity);
  return comments.filter((c) => Date.parse(c.createdAt) > at);
}
/**
 * BRO-9517. A card that two or more earlier non-Codex workers claimed and left open is a hand-me-down: what is
 * left is usually outside the code (a live check, the Mac, an owner step). Dec 10-17 2026: such cards were 14 of
 * Codex's 44 failed attempts (10 "blocked, nothing changed", 4 rejected or out of time) and 2 of its 43 landings.
 * They go to the Claude worker, which has the keys to check live state. A retry note restarts the count
 * (sinceRetry); a CODEX-OK line lifts the skip for good, like the other judgment skips (someone decided the card
 * is Codex's); a pending SHIP-WITH-FIXES round is Codex's own unfinished work, so it is never skipped.
 * Off: CODEX_WORKED_OVER_SKIP_DISABLED=1 in the cloud environment (where 9 in 10 runs happen). codex-runner.yml
 * does not pass the variable through, so the GitHub lane is turned off by reverting this. -> the number of earlier non-Codex workers (distinct claim holders) when it is >= the floor, else 0.
 */
const WORKED_OVER_CLAIMS = 2;
function workedOverClaims(comments, { floor = WORKED_OVER_CLAIMS, env = process.env } = {}) {
  if (env.CODEX_WORKED_OVER_SKIP_DISABLED === '1') return 0;
  const list = sinceRetry((Array.isArray(comments) ? comments : []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt))));
  // The one definition of a machine claim (a person's "Claimed by me" note is not one). Required here: that module loads others.
  const { CLAIM_RE } = require('./claim-holder-guard.js');
  // Workers, not claim notes: one session that claims twice (a resume, a re-claim) is still one worker.
  const holders = new Set(list.map((c) => String(c.body || ''))
    .filter((b) => CLAIM_RE.test(b) && !/^Worker model:\s*codex\b/im.test(b))
    // "a session on <host>" names a machine, not a session (claimSessionRef's fallback): each such claim is its own worker.
    .map((b) => (/^Claimed by a session on /.test(b) ? b : (/^Claimed by (.+?)(?: at \d{4}-\d\d-\d\dT|$)/m.exec(b) || [])[1] || b)));
  return holders.size >= floor ? holders.size : 0;
}
/** BRO-8838. True when the newest comment is a CODEX-OK line: someone just sent the card back to Codex, so the picker's
 * 6 h recent-activity wait must not hold it (the go note itself was the only activity). */
function codexOkIsNewest(comments) {
  const list = (Array.isArray(comments) ? comments : (comments && comments.nodes) || []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt)));
  if (!list.length) return false;
  const newest = list.reduce((m, c) => (Date.parse(c.createdAt) > Date.parse(m.createdAt) ? c : m));
  return CODEX_OK_RE.test(String(newest.body || ''));
}
/** The retry to run: the newest comment is a retry note (no Codex run has taken the card since). */
function parseCodexRetry(comments) {
  const list = (Array.isArray(comments) ? comments : (comments && comments.nodes) || [])
    .filter((c) => c && Number.isFinite(Date.parse(c.createdAt)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return list[0] && String(list[0].body || '').startsWith(RETRY_MARKER) ? { findings: String(list[0].body).split('\n').slice(1).join('\n').trim() } : null;
}
/** The retry note: the reviewer's findings from the bounce note, for Codex to address this time. */
function retryBody({ findings = '', reason = '' } = {}) {
  return [
    RETRY_MARKER,
    '## Codex runner: one more Codex try',
    '',
    `${reason || 'Codex bounced this card and no Claude worker has taken it.'} The next Codex run takes it first. Address the findings from the earlier attempt below; if a finding is wrong, show the evidence in your report.`,
    '',
    findings ? String(findings).slice(0, 6000) : '(No findings were recorded; see the earlier Codex runner note.)',
  ].join('\n');
}

/**
 * True when Codex failed this card within the last 14 days (a 'landed part' note counts for only 3 days,
 * and two of them in 14 days ban it for the full 14), or the runner crashed on it twice
 * (a card that breaks the runner every time must not take a slot on every run).
 * A retry note (BRO-6260) forgets the plain and partial bounces before it; structural holds and crash
 * notes still count across it. A card's first plain bounce in 60 days that nobody answered for 5 days (UNCLAIMED_RETRY_MS)
 * stops counting (no Claude worker took it); a second one bans it for the usual 14 days.
 */
function codexBouncedRecently(comments, nowMs) {
  const raw = Array.isArray(comments) ? comments.filter((c) => c && Number.isFinite(Date.parse(c.createdAt))) : [];
  if (structuralBounceHolds(raw, nowMs) || codexBounceCapped(raw, nowMs)) return true;
  const all = sinceRetry(raw);
  const recent = all.filter((c) => nowMs - Date.parse(c.createdAt) < BOUNCE_MEMORY_MS);
  const isPartial = (c) => String(c.body || '').startsWith(`${BOUNCED_MARKER}\n${PARTIAL_HEADING}`);
  const partials = recent.filter(isPartial);
  const full = all.filter((c) => isCodexBounce(c.body) && !isPartial(c) && nowMs - Date.parse(c.createdAt) < STRUCTURAL_MEMORY_MS);
  const newest = full.reduce((m, c) => (!m || Date.parse(c.createdAt) > Date.parse(m.createdAt) ? c : m), null);
  const unclaimed = (c) => c === newest && full.length === 1 && nowMs - Date.parse(c.createdAt) >= UNCLAIMED_RETRY_MS
    && !all.some((o) => Date.parse(o.createdAt) > Date.parse(c.createdAt));
  // A full disk is the machine's fault, so it never counts toward the card's two crashes (BRO-5384).
  // BRO-8857: a REJECT the run had no time to answer with a fix round ('out-of-time') is the runner's
  // clock, not Codex failing the card, so it does not start the 14-day wait. It still counts toward
  // BOUNCE_CAP (codexBounceCapped), so a card that keeps running out of time goes to the Claude lane. The plain
  // out-of-time hand-back (outOfTimeBody, BRO-9921) is the same class and counts the same way.
  return recent.some((c) => isCodexBounce(c.body) && !isPartial(c) && !unclaimed(c) && bounceClassOf(c.body) !== OUT_OF_TIME_CLASS)
    || partials.length >= PARTIAL_MAX_PER_MEMORY
    || partials.some((c) => nowMs - Date.parse(c.createdAt) < PARTIAL_MEMORY_MS)
    || raw.filter((c) => nowMs - Date.parse(c.createdAt) < BOUNCE_MEMORY_MS && isCrashNote(c.body) && !DISK_FULL_RE.test(String(c.body))).length >= 2;
}

/**
 * BRO-6857. True when Codex has failed this card BOUNCE_CAP times (plain or structural bounce notes, not partial
 * landings or runner crashes) within STRUCTURAL_MEMORY_MS and nothing has lifted it since: a person's comment or a
 * CODEX-OK line after the newest bounce. Retry notes are ignored. Pure; `comments` are the card's comment nodes.
 * BRO-10428: HANDBACK_CAP hand-backs of any kind cap it too, carried changes included, counted since the last lift
 * (so a CODEX-OK really gives Codex a fresh start). A change carried because fresh main gave nothing to compare with
 * is the runner's trouble, never the card's, and is not counted.
 */
function isCountedCarry(body) {
  const b = String(body || '');
  return b.startsWith(SWF_CARRY_MARKER) && !b.startsWith(`${SWF_CARRY_MARKER}\n${NOT_COMPARED_CARRY_HEADING}`);
}
function codexBounceCapped(comments, nowMs) {
  const raw = (Array.isArray(comments) ? comments : []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt)));
  const isPartial = (c) => String(c.body || '').startsWith(`${BOUNCED_MARKER}\n${PARTIAL_HEADING}`);
  const bounces = raw.filter((c) => isCodexBounce(c.body) && !isPartial(c) && nowMs - Date.parse(c.createdAt) < STRUCTURAL_MEMORY_MS);
  const lifts = raw.filter((c) => CODEX_OK_RE.test(String(c.body || '')) || (!String(c.body || '').startsWith(SWF_CARRY_MARKER) && isPersonComment(c.body))).map((c) => Date.parse(c.createdAt));
  const lastLift = lifts.length ? Math.max(...lifts) : -Infinity;
  if (bounces.length >= BOUNCE_CAP && lastLift <= Math.max(...bounces.map((c) => Date.parse(c.createdAt)))) return true;
  const handBacks = raw.filter((c) => (bounces.includes(c) || isCountedCarry(c.body)) && nowMs - Date.parse(c.createdAt) < STRUCTURAL_MEMORY_MS && Date.parse(c.createdAt) >= lastLift);
  return handBacks.length >= HANDBACK_CAP;
}

/**
 * A person's word, not the Claude worker's own session report or an automatic note. Every comment on this
 * board posts under the owner's account, so the body decides, never the author.
 */
function isPersonComment(body) {
  const { isMachineComment } = require('./cloud-worker-pick.js');
  const { parseSessionReportStatus } = require('./linear-session-reporting.js');
  return !(isMachineComment(body) || parseSessionReportStatus(body) != null || /^\W*(?:Outcome\b|Auto-filed\b|Session report\b|Checkpoint\b|#+ *(?:Progress|Board worker)\b)/i.test(String(body || '')));
}

// The markers are copied, not required: dead-end-card-handler.js and recheck-reopen.js pull in the
// scraper and browser libraries, and workflows that load this file (the morning digest, the SERP-key
// audit) must stay free of them. tests/unit/codex-throughput-guards.test.mjs pins each copy to its source.
const AUTOMATED_RETRY_NOTE_MARKERS = Object.freeze([
  '<!-- recheck-handoff -->', // RECHECK_HANDOFF_MARKER, recheck-stamp.js
  'RECHECK-REOPENED:', // RECHECK_REOPEN_MARKER, recheck-reopen.js
  'RE-SCOPE (dead-end handler, BRO-8498)', // RESCOPE_MARKER, dead-end-card-handler.js
]);
/**
 * BRO-8838. Automatic notes that send a card back to the workers (the nightly recheck's handoff and reopen, the
 * dead-end handler's one-time re-scope). They are not machine comments for the Claude picker on purpose (they
 * re-arm a card for a Claude worker), but they carry no new fact for Codex: in 37 hours (2026-12-05/06) they
 * lifted the "Codex changed nothing" park on BRO-7754, BRO-5018 and BRO-2453, and each got the same rejection
 * again. So they do not release that park (codexFoundBlocked only); the owner's comment or CODEX-OK still does.
 * Not in isPersonComment: there a RECHECK-REOPENED after a structural bounce ("already fixed", "blocked") is new
 * evidence that disproves the bounce and must keep releasing it (structuralBounceHolds, codexBounceCapped).
 */
function isAutomatedRetryNote(body) {
  const text = String(body || '').trimStart();
  return AUTOMATED_RETRY_NOTE_MARKERS.some((m) => text.startsWith(m));
}

/**
 * True while a structural bounce (BRO-6144) still stands: a Codex bounce note with a structural class,
 * under STRUCTURAL_MEMORY_MS old, with no person's comment after it (the owner answered, a credential
 * arrived: the card is worth another try) and no CODEX-OK line anywhere on the card.
 */
function structuralBounceHolds(comments, nowMs) {
  const sorted = [...comments].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  let last = -1;
  sorted.forEach((c, i) => {
    if (isCodexBounce(c.body) && !String(c.body).startsWith(`${BOUNCED_MARKER}\n${PARTIAL_HEADING}`) && STRUCTURAL_BOUNCE_CLASSES.has(bounceClassOf(c.body))
      && nowMs - Date.parse(c.createdAt) < STRUCTURAL_MEMORY_MS) last = i;
  });
  if (last < 0) return false;
  const after = sorted.slice(last + 1);
  if (after.some((c) => CODEX_OK_RE.test(String(c.body || '')))) return false;
  return !after.some((c) => isPersonComment(c.body));
}

// What a lock commit's tree holds (BRO-10280). No runner reads it, but servers do: Vercel
// takes git.deploymentEnabled from the pushed branch's own vercel.json, and GitHub reads
// workflows from the pushed commit. So never the empty tree; and not the whole of main,
// which made every renewal walk ~95,000 objects.
const LOCK_TREE_ENTRIES = [['040000 tree', '.github'], ['100644 blob', 'vercel.json']];
const LOCK_TREE_PATHS = LOCK_TREE_ENTRIES.map(([, p]) => p);
/** `git ls-tree <ref> -- LOCK_TREE_PATHS` output -> `git mktree` input, or null unless it is exactly those entries. */
function lockTreeInput(lsTreeOut) {
  const lines = String(lsTreeOut || '').split('\n').filter(Boolean);
  const ok = lines.length === LOCK_TREE_ENTRIES.length && LOCK_TREE_ENTRIES.every(([kind, p]) =>
    lines.some((l) => { const [meta, name] = l.split('\t'); return name === p && new RegExp(`^${kind} [0-9a-f]{40,64}$`).test(meta); }));
  return ok ? `${lines.join('\n')}\n` : null;
}

/**
 * Run-lock commit message. It names the cards the run has claimed but not finished, so a
 * run that takes over a dead run's stale lock knows which cards to land or hand back.
 */
function lockMessage(iso, cardIds = [], verb = 'locked') {
  const ids = [...new Set(cardIds)].filter((id) => /^BRO-\d+$/.test(id));
  return `${verb} ${iso}${ids.length ? ` cards=${ids.join(',')}` : ''}`;
}
/**
 * -> card ids named by a lock message ([] for "unlocked" or an older message without them).
 * "released <iso> cards=..." is a free lock left by a run that stopped with landings
 * unfinished: the next run takes it at once and adopts those cards.
 */
function lockCards(message) {
  const m = String(message || '').match(/^(?:locked|released) \S+ cards=([A-Z0-9,-]+)\s*$/);
  return m ? m[1].split(',').filter((id) => /^BRO-\d+$/.test(id)) : [];
}

/**
 * Who stamped a lock: the session (or host) plus pid, written as a `Run: <id>` line in the
 * lock commit's body. The subject keeps its old shape so lockCards and older runners still
 * read it (BRO-5287: a stamp with no owner could not be told apart from another run's).
 */
function runnerId(env = process.env, host = require('os').hostname(), pid = process.pid) {
  const who = env.CLAUDE_CODE_REMOTE_SESSION_ID || (env.GITHUB_RUN_ID ? `gha-${env.GITHUB_RUN_ID}` : host);
  return `${String(who || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80)}/${pid}`;
}
/** -> the `Run: <id>` of a lock commit body, or '' for an older stamp without one. */
function lockRun(body) {
  const m = String(body || '').match(/^Run: (\S+)\s*$/m);
  return m ? m[1] : '';
}

/**
 * After a failed lock push, what the remote tip says. The runner made every lock commit it
 * pushed (commit-tree), so a tip among ownShas is still this run's lock (its stamp landed
 * with the reply lost, or the push failed and the old stamp stands). Unreadable or empty:
 * 'retry'. Only a tip this run never made means another run moved it: 'lost'. Before
 * BRO-5287 three failed pushes alone read as lost, and the 2026-10-13 runs stopped with
 * "another run took the lock" while the tip was still their own stamp.
 */
function lockTipVerdict({ tip, ownShas }) {
  if (!tip) return 'retry';
  return ownShas && ownShas.has(tip) ? 'ours' : 'lost';
}

/**
 * True when a lock this run could not re-stamp may go stale (another run may then take it)
 * before the next blocking step ends: stop rather than run on unprotected. 5 min margin.
 */
function lockStampTooOld({ lastStampOkMs, nowMs, staleMs, nextBlockMs = 0 }) {
  if (!Number.isFinite(lastStampOkMs)) return true;
  return nowMs - lastStampOkMs + nextBlockMs >= staleMs - 5 * 60_000;
}

// A failed `codex exec` the next try may not hit: provider capacity, overload, rate limits,
// 5xx, dropped streams (2026-10-13 06:55: "Selected model is at capacity" stopped a whole run).
const CODEX_TRANSIENT_RE = /model is at capacity|\boverloaded\b|rate.?limit|\b(?:429|500|502|503|504)\b|stream (?:disconnected|error)|connection (?:reset|refused|closed)|ETIMEDOUT|ECONNRESET|temporarily unavailable|server_error/i;
/** The capacity/transient line of a failed Codex exec's full output, or null. */
function codexExitTransient(output) {
  // Codex's own ERROR lines near the end only: tool output (tests, curl) inside a long exec can
  // mention a 503 and must not make a timeout or crash look like a provider hiccup.
  const line = String(output || '').split('\n').slice(-40).find((l) => /^\s*(?:ERROR|error):/.test(l) && CODEX_TRANSIENT_RE.test(l));
  return line ? line.trim().slice(0, 200) : null;
}

/** Drop Codex's `hook: <Event>[ Completed]` progress lines, which crowd the real error out of a tail. */
function stripHookNoise(text) {
  return String(text || '').split('\n').filter((l) => !/^\s*hook: \w+(?: Completed| Failed)?\s*$/.test(l)).join('\n');
}

/**
 * BRO-10148. `codex exec -o` keeps only the final message, so a short answer to a stop hook replaces
 * the report and the close lines written before it are lost. These read them back from the exec
 * transcript's own "codex" blocks (never the "user" block, which quotes the template).
 */
const RECOVERED_START = '--- close lines recovered from an earlier Codex message ---';
const RECOVERED_END = '--- end of recovered close lines ---';
const CLOSE_LINE_RE = /^[ \t>*_-]*(ROOT-CAUSE|CLASS-GUARD|NO-CLASS-GUARD|RED-THEN-GREEN|COUSINS|NO-ROOT-CAUSE|PREVENTION|EFFECT|NO-EFFECT-CHECK|INBOX-RESOLUTION|CASES-COVERED|ALARM-ONLY)(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(\S.*)$/;
const TRANSCRIPT_MARKER_RE = /^(?:codex|exec|user|thinking|tokens used|apply patch|patch: .*|hook: .*|diff --git .*|file update.*|web search:.*|mcp: .*|collab.*)$/;

/** The close lines of one message, or [] when it has no real (non-template) root-cause line. */
function closeLinesOf(message) {
  const lines = String(message || '').split('\n').filter((l) => {
    const m = l.match(CLOSE_LINE_RE);
    return m && !/^[`'"]*</.test(m[2]);
  });
  return lines.some((l) => /^(?:NO-)?ROOT-CAUSE$/.test(l.match(CLOSE_LINE_RE)[1])) ? lines : [];
}

/** Codex's own messages from the exec output, oldest first. */
function agentMessages(execOut) {
  const messages = [];
  let current = null;
  for (const line of String(execOut || '').split('\n')) {
    if (TRANSCRIPT_MARKER_RE.test(line)) {
      if (current) messages.push(current.join('\n'));
      current = line === 'codex' ? [] : null;
    } else if (current) current.push(line);
  }
  if (current) messages.push(current.join('\n'));
  return messages;
}

/**
 * The report, with the fields its final message lacks filled from earlier messages, newest value of
 * each first. A field the report has is never appended: the close parser takes the last value of each.
 */
function recoverCloseLines(report, execOut) {
  const text = String(report || '');
  const name = (l) => l.match(CLOSE_LINE_RE)?.[1];
  const have = new Set();
  // Each pair answers one question, so either half blocks the other.
  const PAIRS = [['ROOT-CAUSE', 'NO-ROOT-CAUSE'], ['CLASS-GUARD', 'NO-CLASS-GUARD'], ['EFFECT', 'NO-EFFECT-CHECK']];
  const take = (n) => (PAIRS.find((p) => p.includes(n)) || [n]).forEach((x) => have.add(x));
  text.split('\n').map(name).filter(Boolean).forEach(take);
  const found = [];
  // Every message is read: a later root-cause-only note must not hide an older complete set.
  for (const message of agentMessages(execOut).reverse()) {
    const lines = closeLinesOf(message).filter((l) => !have.has(name(l)));
    lines.map(name).forEach(take);
    found.push(...lines);
  }
  return found.length ? `${text.trimEnd()}\n\n${RECOVERED_START}\n${found.join('\n')}\n${RECOVERED_END}` : text;
}

/** The report without recovered sections: those are for the close comment, never for routing a bounce. */
function stripRecovered(report) {
  const whole = String(report || '').replace(new RegExp(`\\n*${RECOVERED_START}\\n[\\s\\S]*?\\n${RECOVERED_END}`, 'g'), '');
  // Card comments keep only a report's tail, which can cut a section's start marker off.
  const end = whole.indexOf(RECOVERED_END);
  return end < 0 ? whole : whole.slice(end + RECOVERED_END.length);
}

/**
 * How well a card suits an unattended Codex run (BRO-5287: 18 cards bounced on 2026-10-12/13,
 * most of them Mac-only, credential- or credit-bound, workflow wiring the runner never lands,
 * private-data or live-site work, or multi-phase). -> { skip: reason|null, score } where a
 * higher score goes first. Mac-only is a skip; the rest only lowers the score, and a score at
 * or under minScore is a skip ('too-broad').
 *
 * BRO-6303: what Codex may take comes from the trust ladder (codex-trust-ladder.js): minScore (-6,
 * or -9 once the larger-cards rung is earned), the cloud lane's data route and review-texts. A
 * caller scoring many cards reads codexLadderAccess() once and passes `ladder`. In shadow mode, or
 * with no ladder, access is the pre-ladder baseline, so the result is what it was before.
 */
const CODEX_MIN_SCORE = TL.BASELINE_MIN_SCORE; // the pre-ladder floor; the live one is ladder.minScore
const codexLadderAccess = (opts) => TL.ladderAccess(opts);
const CODEX_REVIEW_TEXTS_RE = /review-texts\b/i;
/**
 * Whether daily-runner.js provideData links the private review-texts clone into a worktree. An
 * explicit reviewTexts (false for the land-check batches) wins; the default is the ladder's
 * review-texts rung, and a locked rung tells Codex why it is missing.
 * -> { link, note: prompt text when not linked because of the ladder, else null }
 */
function reviewTextsPlan({ ladder, reviewTexts } = {}) {
  const locked = !!(ladder && ladder.reviewTextsLocked);
  const link = reviewTexts === undefined ? !locked : !!reviewTexts;
  return { link, note: !link && locked && reviewTexts === undefined ? 'locked for Codex by the trust ladder. If the card needs it, say so in a REMAINING line.' : null };
}
// BRO-8798: 'launchd log' is a narrative mention (the canary cards: "no trace but a /tmp launchd log"), not Mac work.
// ...but reading those logs is Mac work: an action verb before 'launchd log' keeps the card on the Mac.
const CODEX_MAC_RE = /\b(?:launchd(?!\s+logs?\b)|(?:read|inspect|check|tail|look at|open|grep)\s+(?:the\s+)?launchd\s+logs?|launchctl|LaunchAgents?|cmux|Keychain|Mac[- ]only|on the Mac|Mac launcher|~\/Library)\b/i;
const CODEX_PENALTIES = [
  [/\.github\/(?:workflows|actions)\/|\b(?:new|weekly|daily|nightly) (?:cron|workflow)\b|\bwire\b[^.\n]{0,60}\b(?:cron|workflow)\b/i, 4, 'workflow'],
  [/\bcredentials?\b|\bcredits\b|\bAPI key\b|\bsecrets?\b/i, 3, 'credentials'],
  [/\bbackfill\b|corpus[- ]wide|\bevery (?:show|review)\b|\blifetime sweep\b|\bre-?scrape\b/i, 3, 'bulk-data'],
  [new RegExp(`\\blive (?:site|page|pages|scrape|fetch)\\b|\\bprivate (?:data|repo)\\b|${CODEX_REVIEW_TEXTS_RE.source}|core-data\\b`, 'i'), 3, 'private-or-live-data'],
  [/\bPhase \d\b|\bmulti-part\b|\bfollow-?ups?\b/i, 2, 'multi-phase'],
];
// BRO-7141. Work that lands in the iOS app repo: an edit verb (or in/to/inside/into/within/for) before the repo name,
// the repo name followed by a path or an app-source path, or the "app repo" phrases.
const APP_REPO_NAME = '(?:thomaspryor\\/)?BroadwayScorecard-app';
const APP_REPO_TARGET_RE = new RegExp(
  // edit verb right before the repo, or a placement verb then in/into/inside/to the repo
  `\\b(?:edit|change|update|patch|modify|mirror (?:it )?in|port (?:it )?to|make)\\s+(?:the\\s+)?${APP_REPO_NAME}\\b`
  + `|\\b(?:put|add|implement|land|ship|build|write|apply|commit)\\b[^.\\n]{0,40}\\b(?:in|into|inside|to)\\s+(?:the\\s+)?${APP_REPO_NAME}\\b`
  // the repo (or "the iOS app repo") as the subject that needs work
  + `|\\b(?:${APP_REPO_NAME}|(?:the )?(?:iOS )?app repo)\\s+(?:needs?|must|should|requires?|has to)\\b`
  // the repo followed by an app source path or file
  + `|\\b${APP_REPO_NAME}[\\/\\s]+(?:components|screens|src|app|ios|Sources|Views|ViewModels)\\b[\\w\\/.-]*`
  + `|\\b${APP_REPO_NAME}\\b[^.\\n]{0,60}\\.(?:swift|tsx?)\\b`
  + `|\\b(?:in|to) the (?:iOS )?app repo\\b`);
// Work the runner cannot finish however small the card (BRO-5384: 12 of 24 cards rejected on
// 2026-10-13/15; BRO-3475 needed a workflow step, BRO-4299 land/ pushes, BRO-4427 and BRO-4855
// hundreds of shipped reviews, BRO-5223 a data repair). The runner never lands
// .github/** (neverLandBlock), cannot move land/ refs or write the private data repos, and a data fix
// needs an approved-fix plan run after landing. These go to the Claude lane.
const CODEX_HARD_SKIPS = [
  ['workflow-edit', /\b(?:edit|change|modify|patch|add|update|wire|move|bump|delete|remove|rename)\b[^.\n]{0,80}\.github\/|\.github\/workflows\/[\w.-]+\.ya?ml\b[^.\n]{0,40}\b(?:step|job|cron|schedule|inputs?|env)\b|\bworkflow(?:'s)?\s+(?:\w+\s+)?(?:step|job)s?\b|\b(?:edit|change|modify|patch)\b[^.\n]{0,30}\b[\w-]+\.ya?ml\b|\bworkflow_dispatch\b[^.\n]{0,20}\binputs?\b|\b(?:delet|retir)\w*\b[^\n]{0,120}\b(?:workflows?|automation jobs?)\b|\b(?:workflows?|automation jobs?)\b[^\n]{0,120}\b(?:delet|retir)\w*/i],
  ['land-ref', /\bland\/\*|\b(?:stranded|refused|evicted)\s+land(?:ing)?s?\b|\bland(?:ing)?\s+refs?\b|\brebas\w*\b[^.\n]{0,40}\bland\b/i],
  ['private-repo-write', /\bbroadway-(?:review-texts|scorecard-data)\b|\bpending-fixes\b|\bexecute-approved-fix\b|\bapproved-fix\s+plan\b|\bdata repair\b/i, 'data-route'],
  // BRO-6129: 6 of the 69 "not landed" bounces were "nothing needed landing, items still open": work that waits on a date,
  // a scheduled run or the owner. One Codex attempt cannot finish it, so it never starts.
  // BRO-8916: 'check the first scheduled ... run' is the same wait as 'confirm the next scheduled ... run'.
  ['waits-on-later-event', /^\s*RECHECK-AFTER:?\s*\d{4}-\d\d-\d\d|\bconfirm the next scheduled [\w.-]+ run\b|\bcheck the first scheduled\b[^.\n]{0,40}\brun\b|\bowner (?:presses|(?:must|needs to) (?:decide|approve|press|answer|settle)|settles (?:the|this|which))\b/im],
  // BRO-7133: 12 of 62 bounced cards were blocked outside the code, which Codex found only after two attempts:
  // the work is in another repo or ~/.claude, needs the owner's Mac or login, or waits on telemetry or recordings.
  // BRO-7141: the app repo only counts when the card's work is IN it (an edit/target cue), not when it merely names it
  // ("Fix the API that BroadwayScorecard-app calls" is web work). tech-scorecard and ~/.claude stay plain mentions.
  // BRO-8916: a card headed `Repo: ~/BroadwayScorecard-app` (BRO-7754) and one about copies that differ from ~/.claude (BRO-8077) bounced too.
  ['other-repo', new RegExp(`${APP_REPO_TARGET_RE.source}|\\bRepo:\\s*\\\\?~\\/${APP_REPO_NAME}\\b|\\btech-scorecard\\b|\\bthomaspryor\\/(?!Broadwayscore\\b|BroadwayScorecard-app\\b|broadway-(?:review-texts|scorecard-data)\\b)[\\w.-]+|~\\/\\.claude\\b|\\bprivate hooks?\\b`, 'i')],
  ['owner-device', /\bowner'?s (?:Mac|laptop|browser|device)\b|\bMac[- ]host\b|\bowner (?:must|needs? to|has to|should) (?:[\w']+ ){0,3}(?:enter|type|log ?in|sign in|re-?login|re-?authenticate)\b|\bowner'?s (?:password|2FA|one-time code)\b|\b(?:password|2FA|one-time code)\b[^.\n]{0,40}\bfrom the owner\b/i],
  ['missing-prerequisite', /\b(?:needs?|requires?|waits? (?:on|for)|until|once)\b[^.\n]{0,40}\b(?:telemetry|recordings?)\b[^.\n]{0,30}\b(?:exists?|lands?|landed|arrives?|arrived|captured|collected|accumulat(?:es|ed|e))\b|\bno (?:fleet |structured |real )?(?:telemetry|recordings?) (?:exists?|yet|available)\b|\b(?:telemetry|recordings?) (?:do(?:es)?n[o']?t|do(?:es)? not) exist\b|\bprivate recordings archive\b/i],
  // BRO-8916: 19 of the 66 blocked-no-change bounces in 30 days were "Root cause: ... keeps coming back" cards whose VERIFY is
  // recurrence-detector --check-class: it passes only after a quiet window (21 days) with no new case ("last case 5d ago, needs 21"),
  // which no code change can bring forward. The check never needs to be run to know that.
  ['recurrence-quiet-window', /\brecurrence-detector\.js\s+--check-class\b/],
  ['corpus-wide-data', /\bcorpus[- ]wide\b|\bbulk[- ](?:edit|fix|update|rewrite|repair|rescore)\b|(?<![\d,])(?!(?:19|20)\d\d\b)\d[\d,]{2,}\s+(?:shipped\s+|existing\s+|affected\s+|scored\s+)?(?:reviews|shows|files|rows|records)\b/i],
];
// Card shapes the independent Claude check rejected most (BRO-6086: 98 "not landed, left for the Claude
// worker" cards in 14 days, ~$0.27 per check). Matched on the TITLE only, so a description that merely
// mentions one of these words stays eligible. Each is a card whose fix is private-data, research or
// board work, or a sweep over many call sites, which one Codex attempt leaves half done.
// BRO-8798: the digest's canary cards probe the autofix dispatch pipeline itself (scripts/lib/autofix-canary.js);
// Codex closing one would hide a dead pipeline. Before this they stayed off Codex only by an accidental launchd
// match. A probe is never Codex's work, so CODEX-OK does not lift this (checked before it, like mac-only).
const CODEX_PROBE_TITLE_RE = /^\W*CANARY:/i;
const CODEX_TITLE_SKIPS = [
  // Auto-filed health/incident cards (12 of 98 rejections, BRO-6086). Since BRO-8794 a repeat alert reuses one
  // card (ALERT-KEY funnel) and BRO-8798 gave Codex read access to private data, so this skip applies only while
  // CODEX_DATA_FIXES_DISABLED turns the data-fix route off, the runner cannot dispatch, or the route rung is locked
  // (BRO-8774 plan step 6).
  ['auto-filed-alert', /^\W*(?:P\d:\s*)?BSC (?:Daily|Rebuild):/i, 'data-fixes-off-only'],
  // One show's data: research a venue/date/author or recover a review (needs web research + private data).
  ['show-data-research', /^(?:P\d:\s*)?(?:Verify|Recover|Backfill|Find sources?)\b[^\n]{0,60}(?:\b\d[\d,]*\s+(?:\w+\s+){0,3}(?:shows?|reviews?|flags?|pairs?|deals?)\b|\btrue author\b|\bprovenance\b|\bverdict\b)|^[a-z0-9]+(?:-[a-z0-9]+)+-(?:19|20)\d\d\b[^:\n]{0,40}:|\(\d{4} id\)/i],
  // BRO-8838: landing a Dependabot PR needs `npm install` and a lockfile rebuild, which runner-prompt.md forbids Codex;
  // BRO-8662 got two empty attempts and two rejections in one day. A Claude worker lands these.
  ['dependency-update', /^\W*(?:P\d:\s*)?(?:Land |Merge |Review )?Dependabot\b|\bchore\(deps(?:-dev)?\):|\bBump (?:the )?[\w@./-]+ (?:group )?(?:from \S+ to \S+|across \d+ director)/i],
  // A sweep over a counted or "remaining" set of call sites: Codex migrates some and stops.
  ['multi-site-sweep', /^(?:P\d:\s*)?(?:Migrate|Wire|Version|Extend|Generalize|Consolidate|Audit)\b[^\n]{0,50}\b(?:remaining \d+|remaining (?:\w+ ){0,2}(?:generators|callers|paths|ledgers|sites|scripts)|the \d+)\b|\brepo-wide\b|\bAudit\b[^\n]{0,40}\bcall sites\b|\bsame\b[^\n]{0,60}\b(?:in|at|across) \d+\b/i],
];
// The route's own vocabulary (.claude/CLOUD.md "Fixing private data from cloud") and a direct private-repo edit.
const CODEX_DATA_ROUTE_RE = /\b(?:pending-fixes|new-fix-plan|execute-approved-fix|approved-fix\s+plan|data-edit|review-field-edit)\b/i;
const CODEX_DIRECT_PRIVATE_RE = /\bbroadway-(?:review-texts|scorecard-data)\b/i;
// A `CODEX-OK` line (description or a comment) sends a card to Codex despite the hard skips.
const CODEX_OK_RE = /^[\s>*_#-]*CODEX-OK\b/m;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DEFER_DATE_RE = /\b(?:not before|no earlier than|until|on or after|after|defer(?:red)? (?:to|until)|wait (?:until|for))\b:?\s+(?:(\d{4}-\d\d-\d\d)(?!\d)|((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.? \d{1,2})(?:st|nd|rd|th)?(?:,? (\d{4}))?\b)/ig;
// BRO-7141. Triggers that are a deferral on their own ("not before", "defer until", "wait for", "on or after",
// "RECHECK-AFTER:"). A bare "until"/"after" needs a deferring word in the same sentence: "Cache entries are valid
// until 2026-12-01" is a fact about the code, not a wait.
const STRONG_DEFER_RE = /^(?:not before|no earlier than|on or after|defer|wait)/i;
const DEFER_CUE_RE = /\b(?:defer\w*|wait\w*|freeze\w*|frozen|hold(?:s|ing)? off|postpone\w*|paused?|blocked|do not|don'?t|change nothing|no (?:edits?|changes?|work)|not yet|only after|until further|resume|revisit|retry|re-?run|come back|check back)\b/i;
// A bare "after <date>" also defers when the sentence is an instruction to do something then ("Run the backfill after Nov 20").
const DO_AFTER_RE = /\b(?:run|start|ship|merge|enable|launch|pull|rescore|rebuild|deploy)\b/i;
function isDeferringMatch(text, m) {
  const before = text.slice(Math.max(0, m.index - 12), m.index);
  if (STRONG_DEFER_RE.test(m[0]) || /(?:on\/|recheck-)$/i.test(before)) return true;
  const sentenceStart = Math.max(text.lastIndexOf('. ', m.index), text.lastIndexOf('\n', m.index), text.lastIndexOf('; ', m.index));
  const sentence = text.slice(sentenceStart + 1, m.index + m[0].length);
  return DEFER_CUE_RE.test(sentence) || (/^after\b/i.test(m[0]) && DO_AFTER_RE.test(sentence));
}
const HALF_YEAR_MS = 183 * 24 * 3600_000;
/**
 * BRO-7133. The first date the text says to wait for ("until 2026-11-09", "not before Nov 13",
 * "RECHECK-AFTER: 2026-11-22", "freeze lasts until October 30") that is still after nowMs, as
 * { ms, text, iso }, or null. A month-day without a year is the nearest such day. A past date is not a wait.
 */
function futureDeferral(text, nowMs = Date.now()) {
  for (const m of String(text || '').matchAll(DEFER_DATE_RE)) {
    let ms = NaN;
    if (m[1]) ms = Date.parse(`${m[1]}T00:00:00Z`);
    else {
      const [mon, day] = m[2].replace('.', '').split(' ');
      const year = m[3] ? Number(m[3]) : new Date(nowMs).getUTCFullYear();
      const mi = MONTHS.indexOf(mon.slice(0, 3).toLowerCase());
      if (mi >= 0) ms = Date.UTC(year, mi, Number(day));
      // No year: the nearest such day ("broke after Dec 30" read on Jan 2 is last year's, "not before Jan 5" in late December is next year's).
      if (!m[3] && ms - nowMs > HALF_YEAR_MS) ms = Date.UTC(year - 1, mi, Number(day));
      else if (!m[3] && nowMs - ms > HALF_YEAR_MS) ms = Date.UTC(year + 1, mi, Number(day));
    }
    // Feb 30 / Apr 31 roll over in Date.UTC (to Mar 2 / May 1): not a real date, so no wait.
    if (!m[1] && Number.isFinite(ms) && new Date(ms).getUTCDate() !== Number(m[2].replace('.', '').split(' ')[1])) continue;
    if (Number.isFinite(ms) && ms > nowMs && isDeferringMatch(text, m)) return { ms, text: m[0], iso: new Date(ms).toISOString().slice(0, 10) };
  }
  return null;
}

// A legacy bounce note (before BRO-7133 wrote 'blocked-no-change') whose Codex report says it changed nothing.
const NO_CHANGE_RE = /\bNo (?:files|code) (?:were )?changed\b|\bchanged nothing\b|\bmade no (?:code )?change\b|^Nothing needed landing\b/im;
/**
 * BRO-7133. The newest Codex bounce note when Codex changed nothing on its last try ('blocked-no-change',
 * or an older note whose report says no files changed), under STRUCTURAL_MEMORY_MS old, and no person's
 * comment, CODEX-OK line or retry note came after it, and its RECHECK-AFTER date (if any) is still ahead:
 * the card was blocked outside the code, so another Codex run changes nothing again.
 * -> the note's first reason line (<= 160 chars) or null.
 */
function codexFoundBlocked(comments, nowMs = Date.now()) {
  const raw = sinceRetry((Array.isArray(comments) ? comments : []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt))))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  let last = -1;
  raw.forEach((c, i) => { if (isCodexBounce(c.body) && !String(c.body).startsWith(`${BOUNCED_MARKER}\n${PARTIAL_HEADING}`)) last = i; });
  if (last < 0 || nowMs - Date.parse(raw[last].createdAt) >= STRUCTURAL_MEMORY_MS) return null;
  const body = String(raw[last].body);
  // A Done-gate refusal of "already fixed" is Codex's miss, not a block; a passed RECHECK-AFTER date frees the card.
  if (/^### Not fixed after all$/m.test(body)) return null;
  const { parseRecheckAfter } = require('./recheck-stamp.js');
  const recheck = parseRecheckAfter(body);
  if (recheck != null && recheck <= nowMs) return null;
  const cls = bounceClassOf(body);
  // The heading, the runner's why line and the head of Codex's report (its verdict), not the report's tail.
  const [before, after = ''] = body.split('### Independent check')[0].split('### Codex report');
  const report = `${before}\n${stripRecovered(after).slice(0, 700)}`;
  if (cls !== 'blocked-no-change' && !NO_CHANGE_RE.test(report)) return null;
  if (raw.slice(last + 1).some((c) => CODEX_OK_RE.test(String(c.body || '')) || (isPersonComment(c.body) && !isAutomatedRetryNote(c.body)))) return null;
  const tagged = /^BLOCKED: (.+)$/m.exec(body);
  if (tagged) return tagged[1].trim().slice(0, 160);
  const m = NO_CHANGE_RE.exec(report);
  const at = m ? m.index : -1;
  const sentence = at < 0 ? '' : report.slice(report.lastIndexOf('\n', at) + 1).split('\n')[0];
  return (sentence.replace(/[`*]/g, '').trim() || 'Codex changed nothing on its last try').slice(0, 160);
}

/**
 * BRO-7133. What the runner parks a card with when Codex changed nothing: the reason (Codex's own
 * verdict line, else the first REMAINING item) and a RECHECK-AFTER date when the report names a
 * later date it waits for. -> { reason, recheckAfter: 'YYYY-MM-DD'|null }
 */
function blockedParkNote({ report = '', remaining = [], nowMs = Date.now() } = {}) {
  const head = stripHookNoise(stripRecovered(report)).replace(/^\.\.\./, '').trim();
  const first = head.split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
  const items = Array.isArray(remaining) ? remaining.filter(Boolean) : [];
  const reason = (first || items[0] || 'Codex made no change and gave no reason').slice(0, 300);
  const wait = futureDeferral([head.slice(0, 1500), ...items].join('\n'), nowMs);
  return { reason, recheckAfter: wait ? wait.iso : null };
}

/**
 * BRO-7133. Park (instead of a plain bounce) only when Codex left no commit AND named a block: a
 * structural class, an ENVIRONMENT-BLOCKED line, items left open, or a blocker sentence at the head of
 * its report. A land-blocked change or a refused "already fixed" claim is Codex's miss and bounces.
 */
function parkOnNoChange({ hasDiff, landBlocked = false, refusedClose = false, bounceClass = 'genuine-failure', envBlocked = null, remaining = [], report = '' } = {}) {
  if (hasDiff !== false || landBlocked || refusedClose) return false;
  if (bounceClass !== 'genuine-failure' || envBlocked || (Array.isArray(remaining) && remaining.length)) return true;
  return bounceSays(BOUNCE_BLOCKER_VERB_RE, stripRecovered(report).replace(/^\.\.\./, '').slice(0, 700));
}

/** The parked card's runner note: the bounce marker and class, then the BLOCKED (and RECHECK-AFTER) lines. */
function blockedParkBody({ reason, recheckAfter = null, summary = '' }) {
  return [
    BOUNCED_MARKER,
    '## Codex runner: blocked, nothing changed (parked)',
    bounceClassLine('blocked-no-change'),
    '',
    `BLOCKED: ${String(reason || '').replace(/\s+/g, ' ').trim()}`,
    ...(recheckAfter ? [`RECHECK-AFTER: ${recheckAfter}`] : []),
    '',
    `Codex changed nothing: the card is blocked outside this repo's code, so it does not go back to Codex. ${recheckAfter
      ? `Next: the nightly recheck runs its check on ${recheckAfter}.`
      // BRO-10028: this used to say a person's comment sends it back, and nobody ever came.
      : 'Next: a Claude worker, or the 4-hourly stalled-card check (docs/cloud-routines/stalled-cards.md) when no worker can take it as written.'}`,
    '',
    summary,
  ].join('\n');
}

// BRO-7133: a REMAINING item the owner does by hand (on their Mac, a login, a visual approval). An owner
// DECISION is not split: its card needs a DECISION NEEDED question the runner cannot write (owner-judgment-limbo-guard).
const OWNER_STEP_RE = new RegExp(`${BOUNCE_MAC_RE.source}|\\b(?:on|from) the Mac\\b|\\bvisual approval\\b|\\bapprove the (?:\\w+[- ]){0,3}(?:visuals?|screenshots?|render|video|reel|post)\\b|\\bowner (?:must|needs? to|has to) (?:log ?in|sign in|re-?login|export|paste|enter|run)\\b`, 'i');
// An item that also asks for code is not the owner's alone.
const CODE_WORK_RE = /\b(?:implement|add|fix|write|edit|change|refactor|patch|wire|extract|remove|delete)\b/i;
// BRO-8844: items that never keep a landed card in Todo. An optional follow-up does not block; an "apply the plan"
// item is done once the runner applied the plan; "confirm the next scheduled run" is a wait (waitOnlyRemaining).
const OPTIONAL_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:\(?optional\)?\b|nice[- ]to[- ]have\b)/i;
const APPLY_PLAN_RE = /^\s*(?:[-*]\s*)?(?:apply|approve)\s+(?:the\s+)?(?:pending[- ]fix(?:es)?\s+)?(?:fix\s+)?plan\b.*?(?:,?\s+then\s+|[;.]\s+|$)/i;
const NEXT_RUN_RE = /\b(?:next|upcoming|following)\s+(?:(?:scheduled|nightly|daily|weekly|hourly|cron|live|regular)\s+)*(?:[\w./-]+\s+){0,3}?(?:run|check|cron|workflow|sweep|poll)\b/i;
const NEXT_RUN_WAIT_DAYS = 2;
// An undated next-run wait must ask to confirm/verify (not to do something before the run), and carry a safe check
// command, or the recheck has nothing to run when the date comes.
const NEXT_RUN_CONFIRM_RE = /\b(?:confirm|verify|check that|ensure|watch|wait for)\b/i;
const NEXT_RUN_WORK_RE = /\b(?:before|investigate|why|backfill|re-?run|re-?score|update|create|ask|reply|owner|failed|failing)\b/i;
function hasSafeCheck(item) {
  const { isSafeCheckCommand } = require('./autonomous-triage-core.js');
  const { candidatesFrom } = require('./autonomous-verify-cmd.js');
  return candidatesFrom(item).some((c) => isSafeCheckCommand(c.trim()));
}
/**
 * BRO-8844. Drop what no longer blocks a partial landing: optional items, and (planApplied) the "apply the plan"
 * item or clause. -> { open, optional, applied }. open empty = nothing left, the card can close.
 */
// File names like execute-approved-fix.yml are not a request to fix anything.
const hasCodeWork = (t) => CODE_WORK_RE.test(String(t).replace(/[\w./-]+\.(?:ya?ml|json|jsonl|js|mjs|ts|md)\b/gi, ''));
function trimRemaining(remaining, { planApplied = false, appliedFiles = null } = {}) {
  const open = []; const optional = []; const applied = [];
  for (const raw of Array.isArray(remaining) ? remaining : []) {
    const item = String(raw || '').trim();
    if (!item) continue;
    // Only a pure follow-up is optional; "Optional: fix the parser" still names code work.
    if (OPTIONAL_RE.test(item) && !CODE_WORK_RE.test(item)) { optional.push(item); continue; }
    const m = planApplied ? APPLY_PLAN_RE.exec(item) : null;
    // The apply clause is done only when the item names no other work and, if it names a plan id, that plan was applied.
    const ids = m ? item.match(/\bbro-\d+\b/gi) || [] : [];
    const idOk = !ids.length || !Array.isArray(appliedFiles) || ids.every((id) => appliedFiles.some((f) => String(f).toLowerCase().includes(id.toLowerCase())));
    if (m && idOk && !hasCodeWork(item.slice(m[0].length)) && !hasCodeWork(m[0].replace(/^\s*(?:[-*]\s*)?(?:apply|approve)\s+(?:the\s+)?(?:pending[- ]fix(?:es)?\s+)?(?:fix\s+)?plan\b/i, ''))) {
      applied.push(item);
      const rest = item.slice(m[0].length).trim();
      if (rest) open.push(rest);
      continue;
    }
    open.push(item);
  }
  return { open, optional, applied };
}

/**
 * BRO-8215. A partial landing whose open items are all dated waits (the recurrence detector's
 * 21-day quiet window: "RECHECK-AFTER 2026-12-20 ...; run <check> and confirm it passes") has
 * nothing any worker can do before that date. Sent to Todo it is re-picked and re-claimed for
 * nothing; it belongs in Paused with the stamp, where the nightly recheck takes it on the day.
 * -> { recheckAfter: 'YYYY-MM-DD' (the LATEST wait: the card's check cannot pass before it) } when
 * every item is a future wait and asks for no code work, else null (an empty list is null).
 */
function waitOnlyRemaining(remaining, nowMs = Date.now()) {
  const items = (Array.isArray(remaining) ? remaining : []).filter((x) => String(x || '').trim());
  if (!items.length) return null;
  let latest = null;
  for (const item of items) {
    if (CODE_WORK_RE.test(item)) return null;
    // BRO-8844: "confirm the next scheduled run clears it" has no date but is a wait: recheck in 2 days.
    let wait = futureDeferral(item, nowMs);
    if (!wait && NEXT_RUN_RE.test(item) && NEXT_RUN_CONFIRM_RE.test(item) && !NEXT_RUN_WORK_RE.test(item) && hasSafeCheck(item)) {
      const ms = nowMs + NEXT_RUN_WAIT_DAYS * 24 * 3600_000;
      wait = { ms, text: 'next scheduled run', iso: new Date(ms).toISOString().slice(0, 10) };
    }
    if (!wait) return null;
    if (!latest || wait.ms > latest.ms) latest = wait;
  }
  // The check the wait is for, when an item names one in backticks the recheck can run (safe form), so the nightly
  // recheck runs it on the day instead of handing the card to a worker as untestable.
  const { isSafeCheckCommand } = require('./autonomous-triage-core.js');
  const { candidatesFrom } = require('./autonomous-verify-cmd.js');
  const verify = items.flatMap((x) => candidatesFrom(x)).map((c) => c.trim()).find((c) => isSafeCheckCommand(c)) || null;
  const { isOnlyQuietDays } = require('./quiet-wait.js');
  // BRO-10359: only quiet days are left, so the landing is finished.
  return { recheckAfter: latest.iso, verify, quietOnly: items.every(isOnlyQuietDays) };
}

/** BRO-8215. The note a wait-only partial landing is paused with: the stamp line first, so the recheck reads that date. */
function waitParkBody({ recheckAfter, verify = null, remaining = [], body = '' }) {
  return [
    `## Codex runner: landed, now waiting until ${recheckAfter}`,
    '',
    `RECHECK-AFTER: ${recheckAfter}`,
    ...(verify ? [`VERIFY: ${verify}`] : []),
    '',
    'The change is on main. What is left on this card is a dated wait, so it is paused (not sent back to Todo) and the nightly recheck runs its check on that day.',
    '',
    'Waiting on:',
    ...remaining.map((x) => `- ${x}`),
    '',
    body,
  ].join('\n');
}

/** -> { owner: [items only the owner can do], code: [the rest] } for a partial landing's REMAINING items. */
function splitOwnerSteps(remaining) {
  const owner = [];
  const code = [];
  for (const item of Array.isArray(remaining) ? remaining : []) {
    const ownerOnly = bounceSays(OWNER_STEP_RE, item) && !bounceSays(BOUNCE_OWNER_RE, item) && !CODE_WORK_RE.test(item);
    (ownerOnly ? owner : code).push(item);
  }
  return { owner, code };
}
/** The card id linear-brain create filed or reused, from its marker line (never the source card's id in a title). */
function filedCardId(out) {
  const m = /^(?:PARKED|ISSUE-FILED|ISSUE-REUSED|ROLLED-UP):\s*(BRO-\d+)\b/m.exec(String(out || ''));
  return m ? m[1] : null;
}

// BRO-9691: an item that only needs the Mac (a shell check, a script run) has its own lane; the owner's
// logins, money, keys, 2FA and visual approvals stay the owner's. The Mac lane takes only a card with a safe
// VERIFY command, so an item needs a concrete command in it, or it stays an owner park.
const OWNER_HANDS_RE = /\bvisual approval\b|\bapprove\b|\bowner (?:must|needs? to|has to)\b|\bsign[- ]?in\b|\b2fa\b|\bpasscode\b|\bkeychain\b|\bunlock\b|\b(?:tap|click|install)\b/i;
const MAC_SHELL_CMD_RE = /`([^`\r\n]+)`|\b((?:node|npm|npx|bash|sh)\s+[\w./=:@-]+(?:\s+(?:-[\w=.:/@-]+|[\w@-]*[./=][\w./=:@-]*))*)/;
function macStepCommand(item) {
  const t = String(item || '');
  // The Mac drain only takes a card whose reason names something only the Mac has (macLaneVerdict); a bare "Mac" is cloud-fit and no lane would take it.
  if (!MOM.MAC_WORK_RE.test(t) || !MOM.MAC_SPECIFIC_RE.test(t) || MOM.REAL_BLOCK_RE.test(t) || MOM.EXTRA_OWNER_BLOCK_RE.test(t) || OWNER_HANDS_RE.test(t)) return null;
  const m = MAC_SHELL_CMD_RE.exec(t);
  const cmd = m && (m[1] || m[2]).trim();
  if (!cmd || !/^(?:node|npm|npx|bash|sh)\s/.test(cmd)) return null;
  // Whitelist, not denylist: what is left around the command may only be filler like "On the Mac, run ... to confirm it passes".
  const rest = t.replace(m[0], ' ').replace(/`/g, ' ').replace(new RegExp(MOM.MAC_SPECIFIC_RE.source, 'gi'), ' ');
  if (!/^(?:[\s.,:;()-]|\b(?:on|from|the|owner'?s?|mac|studio|run|then|and|to|confirm|check|verify|that|it|they|passes|pass|again|also|once|with|in|a|terminal|shell|script)\b)*$/i.test(rest)) return null;
  const ok = require('./verify-gate.js').evaluateVerifiability(`VERIFY: ${cmd}`, []).cmd;
  return ok ? cmd : null;
}
function isPlainMacStep(item) { return macStepCommand(item) !== null; }

/** linear-brain create args for the parked card that carries a partial landing's owner steps. */
function ownerStepCardArgs(id, title, owner) {
  const short = String(title || '').replace(/\s+/g, ' ').slice(0, 70);
  const list = Array.isArray(owner) ? owner : [];
  // One VERIFY covers the card, so every step must resolve to the same single command.
  if (list.length && list.every(isPlainMacStep) && new Set(list.map(macStepCommand)).size === 1) {
    const verifyCmd = macStepCommand(list[0]);
    return ['create', `Mac step from ${id}: ${short}`,
      '--dispatch', '--mac-only', `plain shell step on the owner's Mac (${(MOM.MAC_SPECIFIC_RE.exec(list.join(' ')) || ['Mac'])[0]}): ${String(list[0]).replace(/\s+/g, ' ').slice(0, 120)}`,
      '--source', 'codex-runner',
      '--notes', [`Split from ${id} by the Codex runner (BRO-9691): Codex landed the code part; these steps only need the Mac, so the Mac lane runs them.`, '', ...list.map((x) => `- ${x}`), '', `VERIFY: ${verifyCmd}`].join('\n')];
  }
  return ['create', `Owner step from ${id}: ${short}`,
    '--park', `needs the owner's own hands: ${String(owner[0]).replace(/\s+/g, ' ').slice(0, 120)}`,
    '--source', 'codex-runner',
    '--notes', [`Split from ${id} by the Codex runner (BRO-7133): Codex landed the code part; these steps need the owner.`, '', ...owner.map((x) => `- ${x}`)].join('\n')];
}

/**
 * BRO-9832. Split a mixed owner-step list by kind: one Mac-lane card per distinct safe command (the plain Mac
 * shell steps), and one parked card for everything else (owner hands, mutating or non-safe-form steps).
 * -> [{ items, args }]; a list with no plain Mac step is one park card, exactly as ownerStepCardArgs makes it.
 */
function ownerStepCardPlans(id, title, owner) {
  const list = Array.isArray(owner) ? owner : [];
  const byCmd = new Map();
  const rest = [];
  for (const item of list) {
    const cmd = macStepCommand(item);
    if (cmd) { if (!byCmd.has(cmd)) byCmd.set(cmd, []); byCmd.get(cmd).push(item); } else rest.push(item);
  }
  // Distinct commands need distinct titles: linear-brain reuses an open card with the same title, which would drop the second command.
  const plans = [...byCmd.entries()].map(([cmd, items]) => {
    const args = ownerStepCardArgs(id, title, items);
    if (byCmd.size > 1) args[1] = `${args[1]} [${cmd.slice(0, 60)}]`;
    return { items, args };
  });
  if (rest.length) plans.push({ items: rest, args: ownerStepCardArgs(id, title, rest) });
  return plans;
}

function codexCardFit({
  title = '', description = '', verify = '', comments = [], nowMs = Date.now(), canDispatch = canDispatchWorkflows(),
  ladder = codexLadderAccess(), minScore = ladder.minScore,
  // The GHA lane stays outside the ladder for the data route: it can always dispatch the apply (BRO-6260).
  dataRouteLocked = process.env.GITHUB_ACTIONS !== 'true' && !!ladder.cloudDataRouteLocked,
  reviewTextsLocked = !!ladder.reviewTextsLocked,
} = {}) {
  const text = `${title}\n${description}`;
  // The hard skips also read the card's VERIFY command (it can be passed without being in the description).
  const hardText = verify ? `${text}\nVERIFY: ${verify}` : text;
  if (CODEX_MAC_RE.test(text)) return { skip: 'mac-only', score: -Infinity, why: ['mac-only'] };
  if (CODEX_PROBE_TITLE_RE.test(String(title || ''))) return { skip: 'pipeline-probe', score: -Infinity, why: ['pipeline-probe: an autofix canary card'] };
  // The runner refuses to land a change to a protected file (TL.isProtectedPath), so a card naming one never starts.
  const prot = TL.PROTECTED_CARD_RE.exec(text);
  if (prot) return { skip: 'protected-path', score: -Infinity, why: [`protected-path: ${prot[0]}`] };
  // A locked rung is a capability, like data-route-gha-only below: CODEX-OK does not lift it.
  if (reviewTextsLocked && CODEX_REVIEW_TEXTS_RE.test(text)) return { skip: 'review-texts-locked', score: -Infinity, why: ['review-texts-locked: the trust ladder has review-texts locked for Codex'] };
  const ok = CODEX_OK_RE.test(String(description)) || (Array.isArray(comments) ? comments : []).some((c) => c && CODEX_OK_RE.test(String(c.body || '')));
  // BRO-6175: a card that names the reviewed pending-fixes route can be done by the Codex lane, which writes
  // the plan and the runner applies it after the landing (codex-data-fixes.js). 'data-route' skips then fire
  // only for a direct private-repo edit with no plan route named; CODEX_DATA_FIXES_DISABLED restores them all.
  const viaRoute = dataFixesEnabled() && CODEX_DATA_ROUTE_RE.test(text);
  // BRO-6194: the route's apply step is a workflow dispatch, which only the GHA lane is known to be able to make.
  // A runner that cannot dispatch never picks a route card (CODEX-OK does not lift this: it is a capability, not a judgment).
  if (viaRoute && !canDispatch) return { skip: 'data-route-gha-only', score: -Infinity, why: ['data-route-gha-only: the data-fix route needs a runner that can dispatch workflows'] };
  if (viaRoute && dataRouteLocked) return { skip: 'data-route-locked', score: -Infinity, why: ['data-route-locked: the trust ladder has the cloud data route locked'] };
  for (const [name, re, flag] of ok ? [] : CODEX_HARD_SKIPS) {
    if (flag === 'data-route' && dataFixesEnabled()) {
      const direct = CODEX_DIRECT_PRIVATE_RE.exec(text);
      if (!direct || viaRoute) continue;
      return { skip: name, score: -Infinity, why: [`${name}: ${direct[0].slice(0, 60)}`] };
    }
    const m = re.exec(hardText);
    if (m) return { skip: name, score: -Infinity, why: [`${name}: ${m[0].slice(0, 60)}`] };
  }
  if (!ok) {
    const wait = futureDeferral(text, nowMs);
    if (wait) return { skip: 'deferred-date', score: -Infinity, why: [`deferred-date: ${wait.text.slice(0, 60)}`] };
    const blocked = codexFoundBlocked(comments, nowMs);
    if (blocked) return { skip: 'codex-found-blocked', score: -Infinity, why: [`codex-found-blocked: ${blocked.slice(0, 80)}`] };
    const worked = workedOverClaims(comments);
    if (worked && !parseSwfCarry(comments, nowMs)) return { skip: 'worked-over', score: -Infinity, why: [`worked-over: ${worked} earlier workers claimed it and left it open`] };
    for (const [name, re, flag] of CODEX_TITLE_SKIPS) {
      if (flag === 'data-route' && viaRoute) continue;
      // An alert's fix is usually a private-data repair through the route, so it needs the route's capability too
      // (Codex review on BRO-8774 step 6): a runner that cannot dispatch, or a locked rung, keeps skipping it.
      if (flag === 'data-fixes-off-only' && dataFixesEnabled() && canDispatch && !dataRouteLocked) continue;
      const m = re.exec(String(title));
      if (m) return { skip: name, score: -Infinity, why: [`${name}: ${m[0].slice(0, 60)}`] };
    }
  }
  let score = 0;
  const why = [];
  if (/^node --test (?:--\S+ )*\S+\.test\.m?js$/.test(String(verify || '').trim())) { score += 3; why.push('single-test-verify'); }
  for (const [re, cost, name] of CODEX_PENALTIES) if (re.test(text)) { score -= cost; why.push(name); }
  const extraK = Math.floor(Math.max(0, String(description).length - 1500) / 1000);
  if (extraK) { score -= extraK; why.push(`long+${extraK}k`); }
  const accept = String(description).split(/^##+ *Acceptance[^\n]*$/im)[1] || '';
  const items = (accept.split(/^##+ /m)[0].match(/^\s*(?:[-*]|\d+\.)\s+/gm) || []).length;
  if (items > 3) { score -= 2; why.push(`acceptance-items:${items}`); }
  // A fix round an earlier run could not fit goes first, so a SHIP-WITH-FIXES always gets it.
  // An unjudged out-of-time carry (BRO-8497) gets no bonus: a card that timed out may simply be too broad.
  const swfCarry = parseSwfCarry(comments, nowMs);
  if (swfCarry && !swfCarry.unjudged) { score += 10; why.push('swf-carry'); }
  else if (swfCarry) why.push('unjudged-carry');
  // A retry is a fresh attempt, so it never lifts a too-broad card over the line.
  else if (score > minScore && parseCodexRetry(comments)) { score += 10; why.push('retry'); }
  return { skip: score <= minScore ? 'too-broad' : null, score, why };
}

/**
 * Slot k's worktree, base worktree and run lock (BRO-5384: several runners in parallel, each
 * with its own lock, so overlapping firings never run two runners on one slot). Slot 0 keeps
 * the single-runner names, so --lock-status and check-claude.js read the same lock as before.
 */
function slotNames(slot = 0) {
  const k = Number(slot) || 0;
  return k === 0
    ? { wt: 'codex-runner', base: 'codex-runner-base', lockRef: 'refs/heads/codex-runner-lock' }
    : { wt: `codex-runner-${k}`, base: `codex-runner-base-${k}`, lockRef: `refs/heads/codex-runner-lock-${k}` };
}

/** `exp` of a JWT in ms, NaN when unreadable. Reads the claims only; never logs the token. */
function jwtExpMs(token) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return Number(claims.exp) * 1000 || NaN;
  } catch { return NaN; }
}

/**
 * How many slots may run Codex at once with this login. Every Codex process shares one
 * ~/.codex/auth.json, and its refresh token rotates: two processes refreshing at once would
 * spend the same token. Codex refreshes when the access token expires (the stored login went
 * 10 days, 2026-10-05 to 10-15, without a refresh), so a run during which it could expire uses
 * one slot, and so does an unreadable login. -> { slots, why }
 */
function slotsForLogin({ slots, authText, nowMs, runMs, marginMs = 30 * 60_000 }) {
  if (!(slots > 1)) return { slots: 1, why: null };
  const why = loginExpiryWhy({ authText, nowMs, runMs, marginMs });
  return why ? { slots: 1, why } : { slots, why: null };
}

/** Why the Codex login could be refreshed during a run of runMs (null: it outlives the run plus margin). */
function loginExpiryWhy({ authText, nowMs, runMs, marginMs = 30 * 60_000 }) {
  let exp = NaN;
  try { exp = jwtExpMs(JSON.parse(authText).tokens.access_token); } catch { /* unreadable */ }
  if (!Number.isFinite(exp)) return 'the Codex login expiry is unreadable';
  if (exp - nowMs < runMs + marginMs) return `the Codex login expires ${new Date(exp).toISOString()}, within this run, so one Codex process refreshes it`;
  return null;
}

/**
 * Slots are gated on the access token's expiry only (loginExpiryWhy). BRO-6086 also gated on the
 * login's AGE (cloud lane one slot from 6 days, gha lane idle from ~7), assuming the Codex CLI
 * refreshes itself at 8 days. It does not: the stored login stayed at last_refresh 2026-10-15
 * through 2026-10-24 (8.6 days, every `codex exec` ran and saved), and the only refresh seen came
 * at token expiry (2026-10-05 -> 10-15). The age gate therefore never cleared: the cloud lane ran
 * one slot and the gha lane none, from 2026-10-24 01:00Z on (BRO-6129: 4 cards in 12 h vs ~45 a day).
 * The CLI refreshes when the access token expires, which loginExpiryWhy already guards: inside
 * run + margin of expiry the cloud lane runs one slot and the gha lane falls back to slot 0.
 * Assumption: the CLI does not refresh earlier than margin (30 min) before expiry.
 */

// Codex lanes (BRO-5730): LANES lives in codex-runner-grading.js, since which lane posted a summary is graded.
// MAX_SLOTS covers every lane: --lock-status reads all of their locks.
const MAX_SLOTS = Math.max(...Object.values(LANES).map((l) => l.base + l.max));
/** The slot numbers of a lane, or of every lane for 'all'; null for an unknown lane. */
function laneSlotList(lane) {
  if (lane === 'all') return [...Array(MAX_SLOTS).keys()];
  const l = LANES[lane];
  return l ? [...Array(l.max).keys()].map((k) => l.base + k) : null;
}

/**
 * Where a launch runs: { lane, base, slots, why }. Lanes run at once in separate containers,
 * each with its own copy of the rotating login, so a lane past the first runs only when the
 * login outlives its whole run (no refresh anywhere). If the token could expire it falls back to
 * the cloud lane's slot 0 with one slot (the cloud lane is down to that slot too), so the two
 * never run Codex side by side on a login that may refresh.
 */
function laneForLogin({ lane = 'cloud', slots, offset = 0, authText, nowMs, runMs, marginMs = 30 * 60_000 }) {
  const l = LANES[lane] || LANES.cloud;
  const want = Math.max(1, Math.min(Number(slots) || 1, l.max));
  if (l.base > 0) {
    // Expiry: the cloud lane also drops to slot 0 alone (slotsForLogin), so sharing slot 0 serializes them.
    const expiry = loginExpiryWhy({ authText, nowMs, runMs, marginMs });
    // BRO-10483: with one machine per slot only offset 0 may fall back, so two jobs never both take slot 0.
    if (expiry && offset > 0) return { lane, base: l.base + offset, slots: 0, why: `${expiry}; only one ${lane} job may run on this login` };
    if (expiry) return { lane: 'cloud', base: 0, slots: 1, why: `${expiry}; ${lane} lane falls back to slot 0` };
    return { lane, base: l.base + offset, slots: Math.max(0, Math.min(want, l.max - offset)), why: null };
  }
  const plan = slotsForLogin({ slots: want, authText, nowMs, runMs, marginMs });
  return { lane, base: l.base, ...plan };
}

/**
 * Card ids named by other slots' lock commit subjects. A stamp older than staleMs is skipped: a
 * dead run's lock is only adopted when its own slot runs again, and must not block the card for
 * every other lane until then. A stamp with an unreadable time still counts.
 */
function cardsInLocks(subjects, { nowMs = Date.now(), staleMs = Infinity } = {}) {
  return new Set((subjects || []).flatMap((s) => {
    const ms = Date.parse((String(s).match(/^(?:locked|released) (\S+)/) || [])[1]);
    return Number.isFinite(ms) && nowMs - ms > staleMs ? [] : lockCards(s);
  }));
}

/**
 * A SHIP-WITH-FIXES fix round that did not fit this run (BRO-5384: BRO-5223 got the verdict with
 * no time left and was bounced). The card goes back to Todo without the bounce marker, carrying
 * Codex's change (gzip+base64) and the findings; the next runner re-applies it and runs the fix
 * round first (codexCardFit bonus, and the picker's recent-activity wait does not apply).
 */
const SWF_CARRY_MARKER = '<!-- codex-runner-swf-carry -->';
const SWF_CARRY_MAX_MS = 3 * 24 * 3600_000;
const SWF_PATCH_MAX_CHARS = 60_000;
const SWF_PATCH_LABEL = 'Carried change (gzip, base64):';
const escapeRe = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * A patch as the lines of a note block: ['', label, '```', base64 of the gzip in 100-char rows, '```'].
 * -> null when there is no patch or its blob is over maxChars (a Linear comment holds SWF_PATCH_MAX_CHARS
 * with a short note around it; larger would not post). One encoder for every note that carries a change
 * (the carry notes, BRO-9942's held change).
 */
function encodeCarriedPatch(patch, label = SWF_PATCH_LABEL, maxChars = SWF_PATCH_MAX_CHARS) {
  const blob = patch ? require('zlib').gzipSync(Buffer.from(String(patch))).toString('base64') : '';
  if (!blob || blob.length > maxChars) return null;
  return ['', label, '```', blob.match(/.{1,100}/g).join('\n'), '```'];
}
// What one carried block may inflate to. A comment is text anyone with board access can write, so the
// decoder never inflates without a bound (a few KB of base64 can hold gigabytes of zeros).
const CARRIED_PATCH_MAX_BYTES = 32 * 1024 * 1024;
const carriedBlockRe = (label, flags) => new RegExp(`${escapeRe(label)}\\n\`\`\`\\n([A-Za-z0-9+/=\\n]+?)\\n\`\`\``, flags);
const inflateCarried = (rows, maxBytes) => {
  try { return require('zlib').gunzipSync(Buffer.from(rows.replace(/\n/g, ''), 'base64'), { maxOutputLength: maxBytes || CARRIED_PATCH_MAX_BYTES }).toString('utf8'); } catch { return null; }
};
/** Every patch a note carries under `label`, in note order (a block that does not decode, or inflates past maxBytes, is left out). */
function decodeCarriedPatches(body, label = SWF_PATCH_LABEL, { maxBytes } = {}) {
  return [...String(body || '').matchAll(carriedBlockRe(label, 'g'))].map((m) => inflateCarried(m[1], maxBytes)).filter((t) => t != null);
}
/** The first patch a note carries under `label`, or null (no block, or it does not decode). */
function decodeCarriedPatch(body, label = SWF_PATCH_LABEL, { maxBytes } = {}) {
  const m = String(body || '').match(carriedBlockRe(label, ''));
  return m ? inflateCarried(m[1], maxBytes) : null;
}
/**
 * BRO-10428. The hand-back that reaches the cap: instead of one more carry, a bounce note of the out-of-time class
 * (no 14-day wait of its own; codexBounceCapped holds the card) that hands the card to the Claude lane with Codex's
 * change still attached. The heading never says "out of time": handback-carry-evidence.js counts those as lost work.
 */
const HANDED_OVER_HEADING = '## Codex runner: handed over to the Claude lane';
function handOverBody({ patch, summary, why }) {
  const block = encodeCarriedPatch(patch);
  return [
    BOUNCED_MARKER,
    HANDED_OVER_HEADING,
    bounceClassLine(OUT_OF_TIME_CLASS),
    '',
    `${why} Codex has now handed this card back ${HANDBACK_CAP} times or more without finishing it, so it stays with the Claude lane until a person comments or a CODEX-OK line sends it back. Nothing was landed.`,
    '',
    block ? 'Codex\'s change is attached below as an unreviewed draft. `node scripts/codex/carried-patch.js <card> --out <file>` writes it out for `git apply --3way`; read it, finish it, and review it like your own work.'
      : 'There is no change to pick up, so start from the card.',
    '',
    summary || '',
    ...(block || []),
  ].join('\n');
}
/**
 * True while the card's newest note is a Codex bounce that keeps it from Codex (the hand-over, or an ordinary REJECT):
 * nobody is working it and only the Claude lane may take it, so that lane need not wait out the idle time.
 */
function handOverIsNewest(comments, nowMs = Date.now()) {
  const list = (Array.isArray(comments) ? comments : []).filter((c) => c && Number.isFinite(Date.parse(c.createdAt)));
  const newest = list.reduce((m, c) => (!m || Date.parse(c.createdAt) > Date.parse(m.createdAt) ? c : m), null);
  return !!newest && isCodexBounce(newest.body) && codexBouncedRecently(list, nowMs);
}
/** Whether a carry written now would be the hand-back that reaches the cap. `comments` is the card's history. */
function carryReachesCap({ body, comments, nowMs }) {
  return codexBounceCapped([...(Array.isArray(comments) ? comments : []), { createdAt: new Date(nowMs).toISOString(), body }], nowMs);
}
/** The note for a SHIP-WITH-FIXES round that did not fit: a carry, or the hand-over once the cap is reached (BRO-10428). */
function swfHandBackBody({ attempt, patch, summary, comments = [], nowMs = Date.now() }) {
  const body = swfCarryBody({ attempt, patch, summary });
  if (!carryReachesCap({ body, comments, nowMs })) return body;
  return handOverBody({ patch, summary, why: 'The independent check found the approach right but asked for fixes, and this run had no time left for them.' });
}
function swfCarryBody({ attempt, patch, summary, unjudgedBefore = null, unjudgedRuns = 1, notCompared = null }) {
  const block = encodeCarriedPatch(patch);
  const carried = !!block;
  // BRO-8497: an out-of-time hand-back carries the same way, but nobody has judged the change yet.
  // BRO-10360: the same carry when the land checks failed but fresh main gave nothing to compare them with.
  const next = carried ? 'The next Codex run re-applies the change below and finishes it first (it skips the Codex pass and goes straight to the land checks and the review).' : 'The change was too large to carry, so the next Codex run redoes it.';
  const head = notCompared
    ? [NOT_COMPARED_CARRY_HEADING, '',
      `The land checks failed, but the comparison run on fresh main gave no usable result, so nothing shows whether the change causes the failures. The change was not judged and nothing was landed. ${next}`]
    : unjudgedBefore
    ? ['## Codex runner: out of time, unjudged change carried to the next run', '',
      `The run reached its hard stop before ${unjudgedBefore} could run, so the change was not judged and nothing was landed. ${carried ? 'The next Codex run re-applies the change below and finishes it first (it skips the Codex pass and goes straight to the land checks and the review).' : 'The change was too large to carry, so the next Codex run redoes it.'}`]
    : ['## Codex runner: SHIP-WITH-FIXES, fix round carried to the next run', '',
      `The independent check found the approach right but asked for fixes, and this run had no time left for the fix round. ${carried ? 'The next Codex run re-applies the change below and runs that fix round first.' : 'The change was too large to carry, so the next Codex run redoes it with these findings.'} Nothing was landed.`];
  return [
    SWF_CARRY_MARKER,
    ...head,
    '',
    ...(unjudgedBefore || notCompared ? [`kind: unjudged ${Number(unjudgedRuns) || 1}`, ''] : []),
    `attempt: ${Number(attempt) || 1}`,
    '',
    summary || '',
    ...(carried ? block : []),
  ].join('\n');
}
/**
 * The Todo hand-back comment when the hard stop leaves no room for the checks or the review
 * (BRO-8497). With a committed change it is a carry note the next claim applies first; with none,
 * or after UNJUDGED_CARRY_MAX carries in a row, it is the plain note.
 *
 * BRO-9921: the plain note is a Codex bounce of the out-of-time class. It used to carry no marker,
 * so nothing counted it: BRO-9571 went carry, carry, plain for 17 runs in four days and BRO-9228 for
 * 7, each cycle ending "free for any worker, Codex included". As an out-of-time bounce one note still
 * starts no 14-day wait (codexBouncedRecently skips the class, BRO-8857), but it counts toward
 * BOUNCE_CAP like the REJECT that ran out of time: the second one (two full carry cycles, or any
 * earlier Codex bounce plus one) keeps the card with the Claude lane until a person comments or a
 * CODEX-OK line follows it. Both lanes share the cap; a CODEX-OK older than the newest bounce does
 * not lift it. `comments` is the card's history, so the note says truthfully which of the two it is.
 * BRO-10428: carries count toward HANDBACK_CAP (codexBounceCapped), and the carry that would reach it is
 * written as the hand-over (handOverBody) instead, with the change still attached.
 */
const NOT_COMPARED_CARRY_HEADING = '## Codex runner: land checks not compared, unjudged change carried to the next run';
const NOT_COMPARED_HEADING = '### Land checks (not compared with fresh main)'; // BRO-10360: one run's record, never part of Codex's report
const UNJUDGED_CARRY_MAX = 2; // a card that times out this many times in a row is redone, not resumed again
function outOfTimeBody({ attempt, patch, outOfTime, hardStopMinutes, report = '', priorUnjudged = 0, comments = [], nowMs = Date.now(), notCompared = null }) {
  // BRO-10360: notCompared (the fenced not-judged text) is the other way a change goes unjudged: the
  // land checks failed and fresh main gave nothing to compare them with. Same carry, same limit, and
  // the plain note is filed under the same class (no 14-day wait, counts toward BOUNCE_CAP); only
  // the words differ, and the note names no check (it has no codex-land-failures line).
  const seen = notCompared ? `\n\n${NOT_COMPARED_HEADING}\n${notCompared}` : '';
  if (patch) {
    const summary = `### Codex report\n${report}${seen}`;
    const body = swfCarryBody({ attempt, patch, summary, unjudgedBefore: outOfTime, unjudgedRuns: priorUnjudged + 1, notCompared });
    // The hand-over comes first: the third time-out in a row is also past UNJUDGED_CARRY_MAX, and the plain note would drop the change.
    if (!notCompared && carryReachesCap({ body, comments, nowMs })) return handOverBody({ patch, summary, why: `The run reached its ${hardStopMinutes}-min hard stop before ${outOfTime} could run, so Codex's change was not judged.` });
    if (priorUnjudged < UNJUDGED_CARRY_MAX) return body;
  }
  const note = (next) => (notCompared
    ? `${BOUNCED_MARKER}\n## Codex runner: land checks could not be compared with fresh main\n${bounceClassLine(OUT_OF_TIME_CLASS)}\n\nThe land checks failed, but the comparison run on fresh main gave no usable result, so nothing shows whether the change causes the failures. Codex's change was not judged and nothing was landed${priorUnjudged ? ` (the card's ${priorUnjudged + 1} runs in a row without a verdict)` : ''}. ${patch && priorUnjudged >= UNJUDGED_CARRY_MAX ? `The change was carried ${UNJUDGED_CARRY_MAX} times and is not carried again, so whoever takes the card redoes it. ` : ''}${next}${seen}`
    : `${BOUNCED_MARKER}\n## Codex runner: out of time before ${outOfTime}\n${bounceClassLine(OUT_OF_TIME_CLASS)}\n\nThe run reached its ${hardStopMinutes}-min hard stop before ${outOfTime} could run, so Codex's change was not judged and nothing was landed. ${next}`);
  const free = 'The card is free for any worker, Codex included.';
  const capped = codexBounceCapped([...(Array.isArray(comments) ? comments : []), { createdAt: new Date(nowMs).toISOString(), body: note(free) }], nowMs);
  return note(capped
    ? `Codex has now handed this card back ${BOUNCE_CAP} times or more without finishing it (running out of time and carried changes count), so it stays with the Claude lane until a person comments or a CODEX-OK line sends it back.`
    : free);
}
/**
 * The carry to resume: the newest comment is a carry note under 3 days old.
 * -> { attempt, patch|null, findings } | null. findings is the reviewer's text in full: the card
 * body clips each comment, so the resumed round is handed it directly.
 */
function parseSwfCarry(comments, nowMs) {
  const list = (Array.isArray(comments) ? comments : (comments && comments.nodes) || [])
    .filter((c) => c && Number.isFinite(Date.parse(c.createdAt)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const c = list[0];
  if (!c || !String(c.body || '').startsWith(SWF_CARRY_MARKER) || nowMs - Date.parse(c.createdAt) > SWF_CARRY_MAX_MS) return null;
  const body = String(c.body);
  const attempt = Number((body.match(/^attempt: (\d+)$/m) || [])[1]) || 1;
  const head = body.split(/^attempt: \d+$/m)[0];
  const km = head.match(/^kind: unjudged(?: (\d+))?$/m);
  const unjudged = !!km;
  const unjudgedRuns = km ? Number(km[1]) || 1 : 0;
  const patch = decodeCarriedPatch(body);
  const after = body.split(/^attempt: \d+$/m)[1] || '';
  // BRO-10360: a not-compared carry records what that run's land checks showed. It is no finding and no
  // part of Codex's report: a resumed run that handed it on would have the reviewer read stale failures.
  const said = after.split(`\n${SWF_PATCH_LABEL}`)[0];
  // Only a not-compared carry has the record, and the runner appends it last: any other carry, and a report that quotes the heading, keep their text.
  const cut = head.split('\n').includes(NOT_COMPARED_CARRY_HEADING) ? said.lastIndexOf(`\n${NOT_COMPARED_HEADING}\n`) : -1;
  const findings = (cut >= 0 ? said.slice(0, cut) : said).trim();
  return { attempt, patch, findings, unjudged, unjudgedRuns };
}

/**
 * Codex's change on a worktree branch as a patch git apply takes back: the raw diff against the
 * card's base, never trimmed (a patch without its final newline is "corrupt", and a binary hunk
 * then applies only in part). '' when git fails.
 */
function carryPatch(cwd, base, { plain = false } = {}) {
  // plain (BRO-9942's held change): every file under its own unquoted `diff --git a/P b/P` header, a rename
  // as a delete plus an add, so a reader can match the headers against the paths git itself reports.
  const args = plain ? ['-c', 'core.quotePath=false', 'diff', '--binary', '--no-renames', `${base}...HEAD`] : ['diff', '--binary', `${base}...HEAD`];
  const r = require('child_process').spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : '';
}

/**
 * Whether one more Codex exec fits before `deadlineMs`: a 15-min exec plus the review must fit
 * the round's deadline, and the exec, land checks and review must fit before the hard stop's
 * wrap-up time (daily-runner.js; BRO-5287 sizes, BRO-5384 per-round deadline).
 */
const FIX_EXEC_MIN_MS = 15 * 60_000;
// BRO-10428, measured Dec 2026. The Claude check takes about a minute (longest of 41: 132 s; 0.6 to 2.1 min on Dec 31), so 30
// min threw away 45 finished, green changes in a week that had 10 to 29 min left. One land-check round holds
// the container's single slot 39 to 46 min; the old 15-min guess let slots start or wait for rounds they
// could not finish. The clamp covers a queued round. Rounds that hold longer log a warning: re-measure then.
const REVIEW_RESERVE_MS = 10 * 60_000;
const LAND_CHECKS_MS = 42 * 60_000;
const LAND_CHECKS_MAX_MS = 60 * 60_000;
/** The next round's estimate from the last round that ran (wait for the slot included). */
const landEstimateMs = (tookMs) => Math.min(LAND_CHECKS_MAX_MS, Math.max(LAND_CHECKS_MS, tookMs));
/**
 * The Claude check's timeout: 30 min, or what is left before the hard stop's wrap-up. `cut` says the clock, not a
 * stuck reviewer, set it: a check killed by a cut timeout leaves the change unjudged (a carry), it does not stop the run.
 */
const REVIEW_TIMEOUT_MS = 30 * 60_000;
function reviewTimeout({ nowMs, hardEndMs, wrapUpMs }) {
  const left = hardEndMs - wrapUpMs - nowMs;
  return left < REVIEW_TIMEOUT_MS ? { ms: Math.max(2 * 60_000, left), cut: true } : { ms: REVIEW_TIMEOUT_MS, cut: false };
}
/**
 * Whether a launch's worst first pass fits its hard stop: every slot starts one card and the last one waits for
 * all the others' land checks. tests/unit/codex-runner-time-budget.test.mjs holds both lanes' real flags to it.
 */
function launchFits({ slots, hardStopMinutes, wrapUpMs = 8 * 60_000 }) {
  return CARD_VERIFY_MS + FIX_EXEC_MIN_MS + slots * LAND_CHECKS_MS + REVIEW_RESERVE_MS + wrapUpMs <= hardStopMinutes * 60_000;
}
function fixRoundFits({ deadlineMs, nowMs, hardEndMs, wrapUpMs, landChecksMs = LAND_CHECKS_MS }) {
  return deadlineMs - nowMs >= FIX_EXEC_MIN_MS + REVIEW_RESERVE_MS
    && hardEndMs - wrapUpMs - nowMs >= FIX_EXEC_MIN_MS + landChecksMs + REVIEW_RESERVE_MS;
}
/**
 * Whether the site build (src/ diffs, BRO-7636) and the review after it still fit before the hard
 * stop's wrap-up. BRO-9921: the gate used to add the land checks as well, although they had just
 * finished on the line above it. With measured land checks of 25-30 min it asked for 75-80 free
 * minutes, which a resumed carry on the 112-min lane never has once its own land checks are done:
 * 13 of the 26 "out of time before the site build" hand-backs of Dec 11-25 2026 fit this gate.
 */
function siteBuildFits({ nowMs, hardEndMs, wrapUpMs, siteBuildMs }) {
  return hardEndMs - wrapUpMs - nowMs >= siteBuildMs + REVIEW_RESERVE_MS;
}
/**
 * The site-build judgement. A red build on the branch is compared with fresh main: only a failure main
 * does not have is Codex's. `fits()` (siteBuildFits) is asked before EACH build: the comparison build is a
 * second 20 minutes, and a gate that reserved one build let two slow ones run into the hard stop's
 * wrap-up (BRO-9921 review). -> { failure } (null when it builds or main fails too, with baseFailure),
 * or { outOfTime: 'before the build' | 'before the comparison build on fresh main' } with nothing more run.
 */
function judgeSiteBuild({ fits, buildBranch, buildBase }) {
  if (!fits()) return { outOfTime: 'before the build' };
  const failure = buildBranch();
  if (!failure) return { failure: null };
  if (!fits()) return { outOfTime: 'before the comparison build on fresh main' };
  const baseFailure = buildBase();
  return baseFailure ? { failure: null, baseFailure } : { failure };
}
/**
 * Codex exec time that still leaves the land checks and the review before `untilMs` (the hard
 * stop's wrap-up), in [FIX_EXEC_MIN_MS, capMs]. 17 of 18 out-of-time cards on 2026-10-17/18 ran
 * out right before the review: a fix exec sized to the card budget alone ate that time (BRO-5384).
 * `landChecksMs` is the last measured land-check run, mutex wait included (3 slots share it).
 */
/**
 * Whether a resumed card skips its first Codex exec (BRO-8838). An out-of-time hand-back only
 * happens after a Codex exec that exited 0 and was committed (every outOfTime site in daily-runner.js
 * follows one; a failed exec aborts and carries nothing), so a re-applied unjudged change is a
 * finished pass that only needs the land checks and the review. Re-running Codex on it (up to 45
 * min) is what ran BRO-8830 out of time three runs in a row. A SHIP-WITH-FIXES carry still runs its
 * fix round; a change that did not re-apply is redone.
 */
function resumeSkipsExec({ carry, committed }) {
  return !!(carry && carry.unjudged && carry.patch && committed);
}
function execBudgetMs({ untilMs, nowMs, capMs, landChecksMs = LAND_CHECKS_MS }) {
  return Math.min(capMs, Math.max(FIX_EXEC_MIN_MS, untilMs - nowMs - landChecksMs - REVIEW_RESERVE_MS));
}
/** Time a card needs before the wrap-up so its review fits: verify (its 10-min timeout), a minimum exec, the land checks, the review. */
const CARD_VERIFY_MS = 10 * 60_000;
function cardStartMs(landChecksMs = LAND_CHECKS_MS, { laterCard = false, discountMs = LATER_CARD_DISCOUNT_MS } = {}) {
  const full = CARD_VERIFY_MS + FIX_EXEC_MIN_MS + landChecksMs + REVIEW_RESERVE_MS;
  if (!laterCard || !(discountMs > 0)) return full;
  // Never below the unmeasured minimum (verify, minimum exec, default land checks, review): under
  // it the review cannot fit and the card is handed back unjudged (BRO-5384).
  const floor = CARD_VERIFY_MS + FIX_EXEC_MIN_MS + LAND_CHECKS_MS + REVIEW_RESERVE_MS;
  return Math.max(floor, full - discountMs);
}
// The measured land checks (mutex wait included, then clamped to 30 min) put the full gate at 85 min,
// so a cloud slot that finished one card never had room for a second although 11 of 45 cards in
// 2 days took under 40 min (BRO-6304). After a first card the gate drops by this much, floored above.
const LATER_CARD_DISCOUNT_MS = Number(process.env.CODEX_LATER_CARD_DISCOUNT_MS ?? 20 * 60_000);

/**
 * When the next fix round must finish (BRO-5384). A REJECT's round keeps to the card budget;
 * the first SHIP-WITH-FIXES round may use the rest of the run: --card-max-minutes 60 never left
 * a 15-min exec plus the review after a first attempt, so no card ever got a fix round.
 */
/**
 * argv for slot k of a --slots launch (BRO-5384): the launcher's flags minus its own and the
 * per-launch budgets, plus the slot's share of them and the shared run dir and start time.
 */
function slotArgs(argv, { slot, runDir, runStartedMs, limit, checkBudgetUsd, pickList }) {
  const own = new Set(['--slots', '--slot', '--run-dir', '--run-started', '--limit', '--check-budget-usd', '--pick-list']);
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (own.has(argv[i])) { if (argv[i + 1] !== undefined && !String(argv[i + 1]).startsWith('--')) i++; continue; }
    out.push(argv[i]);
  }
  // No run dir (a launch that fell back to one slot): a lone runner, with a lone runner's limits.
  return [...out, '--slot', String(slot), ...(runDir ? ['--run-dir', String(runDir)] : []), '--run-started', String(runStartedMs),
    '--limit', String(limit), '--check-budget-usd', String(checkBudgetUsd), ...(pickList ? ['--pick-list', String(pickList)] : [])];
}

/**
 * The run dir the slots of one --slots launch share (BRO-5384). '' (a lone runner): every
 * operation is a no-op that lets the runner go on.
 *  - stopped(): why another slot stopped the launch (its STOP file), or null
 *  - stopAll(why): stop every slot (a Codex exec failure means the login or quota is gone for
 *    all of them; a Done refusal means the gate disagrees with the check)
 *  - takeCard(id): true for exactly one slot (exclusive create), so no card is claimed twice
 *  - withMutex(name, fn, onWait): fn under a file mutex. Land checks run one slot at a time:
 *    three node unit batches at once on a 4-core container time tests out, and a branch-side
 *    timeout that passes on the base reads as a new failure. A dead holder frees it.
 */
function launchRunDir(runDir, slot = 0, { pollMs = 15_000 } = {}) {
  const fs = require('fs');
  const path = require('path');
  if (!runDir) return { stopped: () => null, stopAll: () => {}, takeCard: () => true, withMutex: (name, fn) => fn() };
  const at = (f) => path.join(runDir, f);
  return {
    stopped() { try { return fs.readFileSync(at('STOP'), 'utf8').trim() || 'another slot stopped'; } catch { return null; } },
    stopAll(why) { try { fs.writeFileSync(at('STOP'), `slot ${slot}: ${why}`, { flag: 'wx' }); } catch { /* already stopped */ } },
    takeCard(id) { try { fs.closeSync(fs.openSync(at(`taken-${id}`), 'wx')); return true; } catch { return false; } },
    withMutex(name, fn, onWait = () => {}) { return withFileMutex(at(`${name}.lock`), fn, { onWait, pollMs }); },
  };
}

/**
 * fn under an exclusive pid-file mutex at `lockPath`. A dead holder (gone pid, or an empty file a
 * minute old) frees it; onWait() runs between polls.
 */
function withFileMutex(lockPath, fn, { onWait = () => {}, pollMs = 15_000 } = {}) {
  const { tryAcquireFileLock } = require('./file-lock');
  // A dead holder's file is claimed in place under file-lock's steal gate; the
  // old rmSync-then-wx let two waiters that both saw it dead both win (BRO-7171).
  const holderAlive = (contents, { mtimeMs }) => {
    const pid = Number(contents);
    // An empty file is a holder still writing its pid, unless it is a minute old (it died between the two).
    if (!(pid > 0)) return Date.now() - mtimeMs < 60_000;
    try { process.kill(pid, 0); return true; } catch (e) { return !(e && e.code === 'ESRCH'); }
  };
  let release;
  for (;;) {
    release = tryAcquireFileLock(lockPath, { body: () => String(process.pid), holderAlive });
    if (release) break;
    onWait();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pollMs);
  }
  try { return fn(); } finally { release(); }
}
// One land-check run at a time per container, across Codex launches and land-local-check.js
// (BRO-5730): two gauntlets at once on a 4-core container time tests out on both.
const CONTAINER_LAND_MUTEX = require('path').join(require('os').tmpdir(), 'bsc-land-checks.lock');

/**
 * Which model runs the Claude check (BRO-5384: Opus at ~$0.49 a review on every diff). Sonnet for
 * a small change outside the risky areas, Opus for the rest; same prompt, same SHIP rules.
 * files: [{ path, changed }] from `git diff --numstat`; classify: infra-review-scope.js
 * classifyChange (its critical tier is never small). -> { model, why }
 */
const CHECK_SMALL_LINES = 80;
const CHECK_SMALL_FILES = 3;
const CHECK_RISKY_RE = /^(?:src\/lib\/(?:scoring|engine|data-core)|src\/app\/api\/|scripts\/lib\/(?:rebuild-helpers|score-extractors|review-normalization|review-guards|published-star-capture|content-verifier)|scripts\/llm-scoring\/|scripts\/rebuild-all-reviews|data\/|\.github\/|supabase\/|\.claude\/|scripts\/codex\/|scripts\/(?:lib\/)?(?:cloud-worker-pick|codex-runner|land-|linear-(?:session|brain|client)))/;
// The last group: the worker machinery itself (this runner, its picker, landing, the board), which
// infra-review-scope.js does not rate critical.
function checkModel({ files = [], classify = () => ({ inScope: false }) } = {}) {
  const changed = files.reduce((n, f) => n + (Number(f.changed) || 0), 0);
  const risky = files.filter((f) => CHECK_RISKY_RE.test(f.path)).map((f) => f.path);
  if (!files.length) return { model: 'opus', why: 'no diff' };
  // A rename prints "a => b" or "dir/{a => b}": the real paths are not checkable, so Opus.
  if (files.some((f) => /=>|[{}]/.test(f.path))) return { model: 'opus', why: 'a rename' };
  if (risky.length) return { model: 'opus', why: `risky path ${risky[0]}` };
  const infra = classify(files.map((f) => f.path));
  // Critical shared infrastructure (dispatch, gates, locks; CLAUDE.md 18) is never small. Plain
  // scripts/lib modules are 'shared' tier there, which alone would leave Sonnet nothing.
  if (infra && infra.tier === 'critical') return { model: 'opus', why: 'critical shared infrastructure' };
  if (files.length > CHECK_SMALL_FILES || changed > CHECK_SMALL_LINES) return { model: 'opus', why: `${files.length} file(s), ${changed} line(s)` };
  return { model: 'sonnet', why: `small: ${files.length} file(s), ${changed} line(s)` };
}

/**
 * The skip the trust ladder adds over the pre-ladder baseline right now (BRO-6303), or null: the
 * runner re-asks it before claiming, so a relock after the pick, or an --ids card, is held to the
 * ladder too. Skips the baseline already makes are the picker's business, not this check's.
 */
function ladderSkip(card, { ladder = codexLadderAccess(), ...opts } = {}) {
  const now = codexCardFit({ ...card, ...opts, ladder });
  if (!now.skip) return null;
  const base = codexCardFit({ ...card, ...opts, ladder, minScore: TL.BASELINE_MIN_SCORE, dataRouteLocked: false, reviewTextsLocked: false });
  return base.skip ? null : now.skip;
}

/**
 * Codex first (BRO-5384, owner 2026-10-15: Codex carries the load, Claude is the fallback): while a
 * Codex runner is live, the Claude worker leaves a card to Codex when Codex would take it: fit
 * (codexCardFit), not bounced by Codex, not Urgent and not START-NOW (those go to whoever is free).
 */
function leaveToCodex(issue, { nowMs, verify = '', startNow = false, ladder = codexLadderAccess() } = {}) {
  if (!issue || Number(issue.priority) === 1 || startNow) return false;
  // iPhone-app cards: Codex skips them (ios-app-repo), so leaving one to Codex strands it (BRO-8796).
  if (require('./cloud-worker-pick.js').IOS_APP_CARD_RE.test(String(issue.title || ''))) return false;
  const comments = (issue.comments && issue.comments.nodes) || [];
  if (codexBouncedRecently(comments, nowMs)) return false;
  // Every Codex lane can apply a data-fix plan now (GHA has actions: write; the cloud lane runs with
  // CODEX_CAN_DISPATCH=1, BRO-6260), so data-route cards are left to Codex like any other fit card (BRO-6194 kept them).
  // A locked cloud data route still leaves route cards here: the GHA lane, outside the ladder, takes them
  // within hours (codex-runner.yml fires several times a day), so dataRouteLocked: false.
  return !codexCardFit({ title: issue.title, description: issue.description, verify, comments, nowMs, canDispatch: true, ladder, dataRouteLocked: false }).skip;
}

/**
 * Cards landed per lane from `git log --format=${LANDED_LOG_FORMAT}` lines: distinct BRO ids in
 * commit subjects by "Codex runner" vs by Claude (every Claude session, not just the board's
 * Claude lane; bots and the owner's hand commits are left out). Mac sessions commit under the
 * owner's name, so an owner commit with a Co-Authored-By trailer at noreply@anthropic.com also
 * counts as Claude (BRO-5767: +83 cards over a week). A Codex cloud PR landing (subject names
 * "Codex PR #N", no BRO id) counts once as PR #N in the Codex lane (BRO-5646). -> { codex, claude }
 */
const OWNER_GIT_AUTHOR = 'Tom Pryor';
// Fields: author, co-authors (one line, comma-joined), subject last so a tab in it stays whole.
const LANDED_LOG_FORMAT = '%an%x09%(trailers:key=Co-Authored-By,valueonly,separator=%x2C)%x09%s';
function landedPerLane(logText) {
  const ids = { codex: new Set(), claude: new Set() };
  for (const line of String(logText || '').split('\n')) {
    const [author, coAuthors = '', ...rest] = line.split('\t');
    const subject = rest.join('\t');
    const byClaude = author === 'Claude' || (author === OWNER_GIT_AUTHOR && /<noreply@anthropic\.com>/i.test(coAuthors));
    const lane = author === 'Codex runner' ? 'codex' : byClaude ? 'claude' : null;
    if (!lane) continue;
    const found = subject.match(/\bBRO-\d+\b/g) || (lane === 'codex' && subject.match(/\bCodex PR #\d+\b/g)) || [];
    for (const id of found) ids[lane].add(id);
  }
  return { codex: ids.codex.size, claude: ids.claude.size };
}

// Codex cloud PRs (BRO-5646). Codex cloud's "Create PR" pushes a codex/<task-slug> branch.
// Claude sessions also push codex/bro-N and codex/BRO-N-fix batch branches (unreviewed Codex
// attempts) and the card runner names its local branch codex/bro-N, so those never count.
const CODEX_PR_AUTHORS = ['thomaspryor'];
/**
 * Is this pull request (REST shape) a Codex cloud PR the lander should land?
 * -> { ok: true } or { ok: false, why }
 */
function codexCloudPr(pr, repoFullName) {
  if (!pr || typeof pr !== 'object') return { ok: false, why: 'no pull request' };
  const head = String((pr.head && pr.head.ref) || '');
  if (!/^codex\//i.test(head)) return { ok: false, why: `head ${head} is not a codex/ branch` };
  if (/^codex\/bro-\d+(-fix)?$/i.test(head)) return { ok: false, why: `head ${head} is a card-runner or batch branch, not Codex cloud` };
  if (!pr.head.repo || pr.head.repo.full_name !== repoFullName) return { ok: false, why: 'head is on a fork' };
  if (!pr.base || pr.base.ref !== 'main') return { ok: false, why: `base is ${pr.base && pr.base.ref}, not main` };
  const user = pr.user || {};
  const login = String(user.login || '');
  // The owner's account (Codex cloud opens PRs as the connected GitHub user), or the Codex app's bot.
  const bot = user.type === 'Bot' && /codex|chatgpt|openai/i.test(login);
  if (!CODEX_PR_AUTHORS.includes(login) && !bot) return { ok: false, unknownAuthor: true, why: `author ${login} is not the owner or the Codex app` };
  if (pr.state && pr.state !== 'open') return { ok: false, why: `pull request is ${pr.state}` };
  return { ok: true };
}

const PR_LANDER_MARKER = '<!-- codex-pr-lander -->';
const PR_LANDER_ERROR_TEXT = 'The automatic check hit an error of its own';
// The first comment a run posts, edited into the verdict when the run ends (one comment per head).
const PR_LANDER_STARTED_TEXT = 'Claude is checking this now';
// A --no-land run's pass: not a verdict either, so a real run still lands it.
const PR_LANDER_NOT_LANDED_TEXT = 'this run was set not to land anything';
const PR_LANDER_HEADS = {
  started: ({ minutes }) => `${PR_LANDER_STARTED_TEXT}. ${minutes ? `It usually takes about ${minutes} minutes` : 'It usually takes 30 to 60 minutes'} to a result, and the result will replace this message.`,
  landed: ({ mainSha, site = true }) => {
    const commit = mainSha ? ` (commit ${String(mainSha).slice(0, 7)})` : '';
    return site
      ? `Landed: this change is on main${commit} and goes live on broadwayscorecard.com with the next deploy, usually within 30 minutes. Nothing else is needed.`
      : `Landed: this change is on main${commit}. It does not change the website, so it is in effect now. Nothing else is needed.`;
  },
  rejected: () => 'Not live: the independent Claude check found problems with this change (details below). Ask Codex to fix them in the same task and press "Update PR"; the check runs again on its own.',
  conflict: () => 'Not live: this change clashes with newer work already on main. Ask Codex to update the task from the latest main and press "Update PR"; the check runs again on its own.',
  blocked: () => 'Not live: this change touches something the automatic lane never lands on its own (details below), so it stays open, unlanded.',
  refused: () => 'Not live: it passed the Claude check, but the final landing checks refused it (details below). Ask Codex to fix what they name and press "Update PR"; the check runs again on its own.',
  error: () => `Not live: ${PR_LANDER_ERROR_TEXT}, so this change was not judged (details below). Pressing "Update PR" with a change, or closing and reopening this pull request, tries again.`,
  notLanded: () => `Not live: it passed the Claude check, but ${PR_LANDER_NOT_LANDED_TEXT} (a test run), so it stays open. Closing and reopening this pull request checks and lands it for real.`,
  superseded: () => 'Not judged: a newer push replaced this version while it waited. The newer version gets its own comment.',
  unknownAuthor: () => 'Not checked: this looks like a Codex pull request, but it was opened by an account the automatic lane does not know (details below), so it was left alone.',
};
/**
 * The plain-English PR comment for one lander outcome (a PR_LANDER_HEADS key). details: the
 * reviewer's or gate's text, folded under the plain lines. minutes: started only; site: landed only.
 */
function prLanderComment({ outcome, sha, mainSha, minutes, site, remaining = [], details = '' }) {
  const short = String(sha || '').slice(0, 7);
  const head = (PR_LANDER_HEADS[outcome] || (() => `Outcome: ${outcome}`))({ mainSha, minutes, site });
  const left = remaining.length ? `\n\nThe check also listed things this change does not do yet:\n${remaining.map((x) => `- ${x}`).join('\n')}` : '';
  const fenced = String(details).replace(/```/g, "'''").slice(-6000);
  const more = details ? `\n\n<details><summary>Details</summary>\n\n\`\`\`\n${fenced}\n\`\`\`\n</details>` : '';
  return `${PR_LANDER_MARKER}\n**Codex lander${short ? ` (${short})` : ''}:** ${head}${left}${more}`;
}

/** Has head `short` had a verdict? A started, errored-out or --no-land comment is not one, so a re-run judges. */
function prLanderJudged(bodies, short) {
  return String(bodies || '').split(PR_LANDER_MARKER).some((b) => b.startsWith(`\n**Codex lander (${short})`)
    && ![PR_LANDER_ERROR_TEXT, PR_LANDER_STARTED_TEXT, PR_LANDER_NOT_LANDED_TEXT].some((t) => b.includes(t)));
}

/**
 * Typical minutes from a lander run's start to its result: the median of recent successful runs
 * that judged something (5+ minutes; skips and quick exits are shorter), rounded up to 5. Null
 * with fewer than 3 such runs. runs: GitHub workflow_runs entries.
 */
function typicalLanderMinutes(runs) {
  const mins = (Array.isArray(runs) ? runs : [])
    .filter((x) => x && x.status === 'completed' && x.conclusion === 'success')
    .map((x) => (Date.parse(x.updated_at) - Date.parse(x.run_started_at)) / 60000)
    .filter((m) => Number.isFinite(m) && m >= 5)
    .slice(0, 20)
    .sort((a, b) => a - b);
  if (mins.length < 3) return null;
  const mid = mins.length % 2 ? mins[(mins.length - 1) / 2] : (mins[mins.length / 2 - 1] + mins[mins.length / 2]) / 2;
  return Math.ceil(mid / 5) * 5;
}

/** The PR title with one "<prefix>: " in front (never twice). */
function prLanderTitle(title, prefix) {
  const t = String(title || '');
  return t.startsWith(`${prefix}: `) ? t : `${prefix}: ${t}`;
}

// The owner's one email per finished PR: the subject alone answers "is it live?" on a phone.
const PR_LANDER_EMAIL_WHY = {
  rejected: 'the Claude check found problems',
  conflict: 'it clashes with newer work on main',
  blocked: 'it touches something never landed automatically',
  refused: 'the final landing checks refused it',
  error: 'the checker hit an error of its own',
};
/**
 * Subject and plain lines for the end-of-run owner email, or null for an outcome that sends none
 * (started, superseded, notLanded, unknownAuthor). title: the PR title as Codex wrote it; minutes:
 * from the PR's creation to now; why: a shorter reason than the outcome's default (e.g. tests failed).
 */
function prLanderEmail({ outcome, title, minutes, site = true, why, prUrl }) {
  const t = String(title || 'Codex change').replace(/^Landed: /, '').replace(/\s+/g, ' ').trim();
  const name = t.length > 70 ? `${t.slice(0, 67)}...` : t;
  const took = Number.isFinite(minutes) && minutes >= 0 ? `${Math.max(1, Math.round(minutes))} min` : '';
  if (outcome === 'landed') {
    return {
      subject: `✅ Live: ${name}${took ? ` (${took})` : ''}`,
      lines: [
        site ? 'This change passed the Claude check and is on main. It shows on broadwayscorecard.com with the next deploy, usually within 30 minutes.'
          : 'This change passed the Claude check and is on main. It does not change the website, so it is in effect now.',
        'Nothing else is needed.',
        prUrl ? `Pull request: ${prUrl}` : '',
      ].filter(Boolean),
    };
  }
  if (!PR_LANDER_EMAIL_WHY[outcome]) return null;
  const reason = why || PR_LANDER_EMAIL_WHY[outcome];
  return {
    subject: `❌ Not live: ${name} (${reason})`,
    lines: [
      `This change was not put on the site: ${reason}.`,
      outcome === 'error' || outcome === 'blocked' ? 'The pull request comment has the details.'
        : 'The pull request comment says what to fix. Ask Codex to fix it in the same task and press "Update PR"; it is checked again on its own.',
      prUrl ? `Pull request: ${prUrl}` : '',
    ].filter(Boolean),
  };
}

/** Does any changed path fall under the deploy gate's site paths (should-deploy-gate SITE_PATHS)? */
function touchesSite(files, sitePaths) {
  return (files || []).some((f) => (sitePaths || []).some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p)));
}

/**
 * The deadline of a fix round: the card budget, or the rest of the run for the first SHIP-WITH-FIXES round
 * (BRO-5384) and for a REJECT round (BRO-6260: a REJECT gets one fix round, MAX_ATTEMPTS = 2, and capping it at the
 * 60-min card budget banned 58% of bounced cards for 14 days on their first try, before that round ever ran).
 * rejectRunEnd false (CODEX_REJECT_RUN_END=0) restores the card budget for REJECT.
 */
function fixRoundDeadline({ verdict, swfRoundUsed, cardDeadlineMs, runEndMs, rejectRunEnd = true }) {
  if (verdict === 'SHIP-WITH-FIXES' && !swfRoundUsed) return runEndMs;
  if (verdict === 'REJECT' && rejectRunEnd) return runEndMs;
  return Math.min(cardDeadlineMs, runEndMs);
}

/**
 * Minutes a landing may be waited for: wait-for-land's usual 90, cut so the run still has
 * wrapUpMs before its hard stop (BRO-5287: the routine kills the runner at 120 min). < 1 = do not wait.
 */
function landWaitMinutes({ hardEndMs, wrapUpMs, nowMs }) {
  return Math.min(90, Math.floor((hardEndMs - wrapUpMs - nowMs) / 60_000));
}


/**
 * A runner that exits without a summary says why (BRO-6139 stage 2): one comment on the runner
 * card, read by scripts/lib/codex-lane-health.js. cls is a fixed word so readers never parse prose:
 *   login         the stored Codex login did not restore (a person must log in again)
 *   login-refresh deliberate: the login may refresh during the run, so this lane stands aside
 *   lock-held     another run holds this slot's lock (holderStartedMs: when that run started)
 *   sandbox|tools|picker|crash|lane  the lane cannot work until fixed
 */
const STAND_DOWN_CLASSES = ['login', 'login-refresh', 'lock-held', 'sandbox', 'tools', 'picker', 'crash', 'lane'];
function standDownNote({ lane = 'cloud', slot = 0, cls, why, holderStartedMs = NaN, loginExpiresMs = NaN }) {
  const c = STAND_DOWN_CLASSES.includes(cls) ? cls : 'crash';
  const stamps = [
    Number.isFinite(holderStartedMs) ? `Lock holder started: ${new Date(holderStartedMs).toISOString()}` : '',
    // login-refresh: the expiry this stand-down saw, so a later saved refresh does not make it look stuck.
    Number.isFinite(loginExpiresMs) ? `Login expires: ${new Date(loginExpiresMs).toISOString()}` : '',
  ].filter(Boolean);
  return `## Codex runner did not start (slot ${Number(slot) || 0}) (lane ${lane}) (reason ${c})\n\n${String(why || '').slice(0, 1500)}${stamps.length ? `\n\n${stamps.join('\n')}` : ''}`;
}
/** -> { lane, slot, cls, why, holderStartedMs, loginExpiresMs } or null. A pre-BRO-6139 note (no markers) reads as cloud, class login. */
function parseStandDownNote(body) {
  const b = String(body || '');
  if (!b.startsWith('## Codex runner did not start')) return null;
  const head = b.split('\n')[0];
  const lane = (head.match(/\(lane (cloud|gha)\)/) || [])[1] || 'cloud';
  const slot = Number((head.match(/\(slot (\d+)\)/) || [])[1] || 0);
  const cls = (head.match(/\(reason ([a-z-]+)\)/) || [])[1] || (/login/i.test(b) ? 'login' : 'crash');
  const why = b.split('\n').slice(1).filter((l) => !/^(Lock holder started|Login expires): /.test(l)).join('\n').trim();
  const stamp = (k) => Date.parse((b.match(new RegExp(`^${k}: (\\S+)$`, 'm')) || [])[1] || '');
  return { lane, slot, cls, why, holderStartedMs: stamp('Lock holder started'), loginExpiresMs: stamp('Login expires') };
}

/** The lock commit body's "Started:" time, NaN when unreadable. */
function lockStartedMs(body) {
  return Date.parse((String(body || '').match(/^Started: (\S+)\s*$/m) || [])[1] || '');
}

// BRO-6236: pinned Codex model and the high vs xhigh effort A/B. All default-off: with none of
// CODEX_MODEL / CODEX_REASONING_EFFORT / CODEX_EFFORT / CODEX_EFFORT_AB / CODEX_EFFORT_BY_SLOT set,
// codexSettings returns today's exec settings (CLI default model, high).
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_DEFAULT_EFFORT = 'high';
/** "a, b" -> ['a', 'b'] (a model preference list, strongest first). */
function parseModelCandidates(raw) {
  return String(raw || '').split(',').map((x) => x.trim()).filter((x) => /^[A-Za-z0-9._:-]+$/.test(x));
}
/** Stable 0..n-1 bucket for a card id, so a card lands in the same A/B arm on every attempt. */
function abBucket(cardId, n) {
  let h = 0;
  for (const ch of String(cardId || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return n > 0 ? h % n : 0;
}
/** The label for an unpinned model (no CODEX_MODEL): whatever the installed Codex CLI defaults to. */
const CODEX_CLI_DEFAULT_MODEL = 'cli-default';
/** "0=xhigh, 1=high" -> { 0: 'xhigh', 1: 'high' }. Bad slots or unknown efforts are dropped. */
function parseEffortBySlot(raw) {
  const out = {};
  for (const part of String(raw || '').split(',')) {
    const m = part.trim().match(/^(\d+)\s*=\s*([a-z]+)$/);
    if (m && CODEX_EFFORTS.includes(m[2])) out[Number(m[1])] = m[2];
  }
  return out;
}
/**
 * Exec settings for one card -> { models, effort, arm }. models is the preference list ([] = the
 * CLI default, today's behaviour). effort, first match wins:
 *   1. CODEX_EFFORT_BY_SLOT ("0=xhigh,1=high") for a listed slot. Slots start staggered and take
 *      cards in list order, so slot arms mix effort with slot order; prefer CODEX_EFFORT_AB.
 *   2. CODEX_EFFORT_AB ("high,xhigh"): the arm is chosen by card id, so both arms draw from the
 *      same cards and the same firings.
 *   3. CODEX_REASONING_EFFORT, else CODEX_EFFORT (one effort for every card).
 *   4. high. An unknown effort name falls back to the next rule.
 * arm is the effort when it came from an A/B rule (1 or 2), else null.
 */
function codexSettings(env, cardId, slot = null) {
  const e = env || {};
  const valid = (x) => CODEX_EFFORTS.includes(x);
  const bySlot = parseEffortBySlot(e.CODEX_EFFORT_BY_SLOT);
  const ab = String(e.CODEX_EFFORT_AB || '').split(',').map((x) => x.trim()).filter(valid);
  const single = [e.CODEX_REASONING_EFFORT, e.CODEX_EFFORT].map((x) => String(x || '').trim()).find(valid);
  let effort = single || CODEX_DEFAULT_EFFORT;
  let arm = null;
  if (slot !== null && Number.isInteger(Number(slot)) && bySlot[Number(slot)]) { effort = bySlot[Number(slot)]; arm = effort; }
  else if (ab.length > 1) { effort = ab[abBucket(cardId, ab.length)]; arm = effort; }
  return { models: parseModelCandidates(e.CODEX_MODEL), effort, arm };
}
/**
 * True when Codex's own ERROR lines (the last 40 lines, like codexExitTransient) say the model name is
 * not available to this login. Tool output inside a long exec ("unknown model" in code Codex read)
 * must not move the runner down the model list.
 */
function isUnknownModelError(out) {
  const re = /(?:model\b(?![_\w])[^\n]{0,80}(?:not found|does not exist|not supported|unsupported|not available|isn't available)|(?:unknown|unsupported|invalid) model\b(?![_\w])|not have access to (?:the )?model)/i;
  return String(out || '').split('\n').slice(-40).some((l) => /^\s*(?:ERROR|error):/.test(l) && re.test(l));
}
/** The summary line that records which model and effort each card ran at (the A/B report reads it). */
function codexSettingsLine(used) {
  const byEffort = {};
  for (const [id, u] of Object.entries(used.cards || {})) (byEffort[u.effort] = byEffort[u.effort] || []).push(id);
  const parts = Object.keys(byEffort).sort().map((e) => `${e}: ${byEffort[e].join(' ')}`);
  return `- Codex settings: model ${used.model || CODEX_CLI_DEFAULT_MODEL}; effort ${parts.join('; ') || 'none run'}`;
}
/** -> { model, byEffort: { effort: [ids] } } from a run summary, or null when it has no settings line. */
function parseCodexSettingsLine(body) {
  const m = String(body || '').match(/^- Codex settings: model (.+?); effort (.*)$/m);
  if (!m) return null;
  const byEffort = {};
  if (m[2].trim() !== 'none run') for (const part of m[2].split(';')) {
    const [e, ids] = part.split(':');
    if (e && ids) byEffort[e.trim()] = ids.trim().split(/\s+/).filter(Boolean);
  }
  return { model: m[1].trim(), byEffort };
}

const AB_OUTCOMES = [
  ['landed', 'Landed and Done'],
  ['partial', 'Landed part, back to Todo with what is left'],
  ['alreadyFixed', 'Already fixed, closed'],
  ['rejected', 'Did not pass the Claude check, back to Todo'],
  ['error', 'Runner error mid-card \\(back to Todo\\)'],
];
/**
 * BRO-6236: per-effort outcome table from run-summary bodies. Only summaries with a "Codex settings"
 * line count (older ones carry no effort). Minutes are the run's, shared out by card count.
 * -> { effort: { cards, landed, partial, alreadyFixed, rejected, error, other, mins } }
 */
function abReport(bodies, { sinceMs = 0, createdAtMs = [], lane = null } = {}) {
  const out = {};
  const seen = new Set(); // a carried card is listed in more than one summary: count it once
  bodies.forEach((body, i) => {
    if (sinceMs && !(createdAtMs[i] >= sinceMs)) return;
    const settings = parseCodexSettingsLine(body);
    const head = parseSummaryHeading(body);
    if (!settings || !head) return;
    if (lane && (head.lane || laneOfSummary(body, createdAtMs[i] || 0)) !== lane) return;
    const total = Object.values(settings.byEffort).reduce((n, ids) => n + ids.length, 0) || 1;
    const listOf = (label) => {
      const v = (String(body).match(new RegExp(`^- ${label}: (.*)$`, 'm')) || [])[1] || 'none';
      return v.trim() === 'none' ? [] : v.split(',').map((x) => x.trim()).filter(Boolean);
    };
    for (const [effort, allIds] of Object.entries(settings.byEffort)) {
      const ids = allIds.filter((id) => !seen.has(id));
      ids.forEach((id) => seen.add(id));
      if (!ids.length) continue;
      const row = out[effort] = out[effort] || { cards: 0, landed: 0, partial: 0, alreadyFixed: 0, rejected: 0, error: 0, other: 0, mins: 0 };
      row.cards += ids.length;
      row.mins += head.mins * ids.length / total;
      let counted = 0;
      for (const [key, label] of AB_OUTCOMES) {
        const n = listOf(label).filter((id) => ids.includes(id)).length;
        row[key] += n; counted += n;
      }
      row.other += ids.length - counted;
    }
  });
  return out;
}


/**
 * BRO-5384 acceptance: cards per firing and landed share from runner summaries. Each slot posts
 * its summary when it finishes (minutes or ~110 min into the firing), so time gaps do not group a
 * firing; every launch posts exactly one summary from its lane's first slot (0 cloud, 3 gha, or 0
 * for a gha launch that fell back), or one with no slot suffix (a pre-BRO-6139 lone runner), and
 * those count the firings. -> { firings, worked, landed, perFiring, landedShare }
 */
function firingThroughput(comments) {
  const firstSlots = new Set(Object.values(LANES).map((l) => l.base));
  let firings = 0; let worked = 0; let landed = 0;
  for (const c of Array.isArray(comments) ? comments : []) {
    const h = c && parseSummaryHeading(c.body);
    if (!h) continue;
    if (h.slot === null || firstSlots.has(h.slot)) firings += 1;
    worked += h.worked;
    landed += runnerSummaryFacts(c.body).landed;
  }
  return { firings, worked, landed, perFiring: firings ? worked / firings : 0, landedShare: worked ? landed / worked : 0 };
}

/**
 * The daily health row for the Codex runner (BRO-5287: it broke for 19 hours on 2026-10-13
 * and nothing noticed until a session went looking). Reads the runner's own "## Codex runner"
 * summaries ({ createdAt, body }) from the last 24 h:
 *  - no summary at all          -> error (the runner is not running; it fires every 2 h)
 *  - a run stopped on the lock  -> error
 *  - nothing landed             -> error (the original "lands nothing" failure)
 *  - 2+ cards crashed mid-card, at least as many as landed (disk-stopped runs excluded: lane alarm) -> warn
 * -> { status: 'pass'|'warn'|'error', message }
 */
function runnerHealth(comments, nowMs, { windowMs = 24 * 3600_000, shared = false } = {}) {
  const recent = (Array.isArray(comments) ? comments : [])
    .filter((c) => c && /^## Codex runner \d{4}-\d{2}-\d{2}:/.test(String(c.body || ''))
      && Number.isFinite(Date.parse(c.createdAt)) && Date.parse(c.createdAt) <= nowMs && nowMs - Date.parse(c.createdAt) <= windowMs);
  if (!recent.length) {
    // Only a login stand-down means the login (BRO-6139 notes also say "lock-held", "sandbox", ...).
    const noLogin = (Array.isArray(comments) ? comments : []).some((c) => c && (parseStandDownNote(c.body) || {}).cls === 'login'
      && Date.parse(c.createdAt) <= nowMs && nowMs - Date.parse(c.createdAt) <= windowMs);
    return { status: 'error', message: noLogin
      ? 'Codex runner could not start in the last 24h: its Codex login is not usable (see "## Codex runner did not start" on the newest "Codex runner log" card).'
      : 'No Codex runner summary in the last 24h: the runner is not running (it should post one every 2 hours).' };
  }
  let landed = 0; let crashed = 0; let diskCrashed = 0; let checkUsd = 0; const lockStops = [];
  for (const c of recent) {
    const f = runnerSummaryFacts(c.body);
    landed += f.landed;
    // BRO-7356: a run that stopped for lack of disk is the machine's fault and the lane alarm's
    // (codex-lane-health 'disk-low'); its runner errors are not Codex crashing on cards.
    // Scope = exactly what the lane alarm's 'disk-low' covers (cloud lane), and only the stop line's
    // own disk wording: a crash-streak stop quotes the crash text, which can be a dropped fetch (reviewers 2026-11-11).
    const ms = Date.parse(c.createdAt);
    if (runStoppedForDisk(f.stop) && laneOfSummary(c.body, ms) === 'cloud' && nowMs - ms <= DISK_ALARM_WINDOW_MS) diskCrashed += f.crashed; else crashed += f.crashed;
    checkUsd += f.checkUsd;
    if (/lock/i.test(f.stop)) lockStops.push(shared ? new Date(ms).toISOString().slice(0, 16) : String(c.createdAt).slice(0, 16));
  }
  // The Claude spend the Codex lane costs (its check), per card it landed (BRO-5384 savings line).
  const spend = shared ? '' : `, Claude check $${checkUsd.toFixed(2)}${landed ? ` ($${(checkUsd / landed).toFixed(2)} per landed card)` : ''}`;
  const facts = `${recent.length} run(s), ${landed} card(s) landed, ${crashed} crashed mid-card${diskCrashed ? ` (${diskCrashed} more on runs that stopped for disk: the lane alarm's disk-low)` : ''}${spend} in the last 24h`;
  if (lockStops.length) return { status: 'error', message: `Codex runner stopped on its run lock (${lockStops.join(', ')}): ${facts}.` };
  if (!landed) return { status: 'error', message: `Codex runner landed nothing: ${facts}.` };
  // BRO-7356: crashes that the day's landings outnumber are noise (3 crashed beside 7 landed re-filed the card daily);
  // a day where crashes reach half the landings is the machine broken, which still warns.
  if (crashed >= 2 && crashed * 2 >= landed) return { status: 'warn', message: `Codex runner crashed on ${crashed} cards: ${facts}.` };
  return { status: 'pass', message: `${facts}.` };
}

/**
 * What to do with a card a dead run's stale lock names. Only a card still In Progress from
 * a start no later than that lock stamp is the dead run's (Linear clears startedAt when a
 * card goes back to Todo, so a later re-claim by anyone moves startedAt past the stamp).
 * A land ref counts as that run's landing only if it was committed after that start;
 * an older one is a refused ref from an earlier attempt.
 * -> 'skip' | 'done' (fix on main) | 'park' (landing pending) | 'todo' (hand back)
 */
// Linear's clock vs the container's (lock commit time, whole seconds): a claim stamped
// right after the claim can read a few seconds "earlier" than startedAt.
const ORPHAN_CLOCK_SKEW_MS = 120_000;

function orphanAction({ stateName, startedAtMs, lockMs, onMain, landRefMs }) {
  if (stateName !== 'In Progress') return 'skip';
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(lockMs) || startedAtMs > lockMs + ORPHAN_CLOCK_SKEW_MS) return 'skip';
  if (onMain) return 'done';
  if (Number.isFinite(landRefMs) && landRefMs >= startedAtMs) return 'park';
  return 'todo';
}

/** Stop the run early (like close-stuck-verified-cards' closeRunStopReason). */
// A card's worktrees, data copies, unit batches and Codex session logs; below this a card can
// fail half-way with "No space left on device".
const MIN_FREE_DISK_BYTES = 3e9;
/**
 * BRO-10360. The comparison run on fresh main is what tells a new failure from an old one. When it
 * gave nothing usable for this many cards of one run, it is main or the machine, not the cards: the
 * launch stops instead of carrying the queue. Counted per run with no reset, so the reason is plainly
 * true (a green or held card says nothing about fresh main). -> the stop reason, or null.
 */
const NOT_COMPARED_STOP = 2;
const notComparedStop = (count) => (Number(count) >= NOT_COMPARED_STOP
  ? `the land checks could not be compared with fresh main on ${Number(count)} cards in this run (the base run gave no usable result)`
  : null);
function stopReason({ startedMs, nowMs, maxMinutes, weeklyPct, maxWeeklyPct, rejectStreak, doneRefusals, checkSpentUsd = 0, checkBudgetUsd = null, crashStreak = 0, lastCrash = '', freeDiskBytes = null, notCompared = 0 }) {
  if (checkBudgetUsd != null && checkSpentUsd >= checkBudgetUsd) return `Claude check spend $${checkSpentUsd.toFixed(2)} reached the run cap of $${checkBudgetUsd}`;
  if (maxMinutes && nowMs - startedMs > maxMinutes * 60_000) return `time budget of ${maxMinutes} min used`;
  if (weeklyPct != null && maxWeeklyPct != null && weeklyPct >= maxWeeklyPct) return `Codex weekly allowance at ${weeklyPct}% (cap ${maxWeeklyPct}%)`;
  if (rejectStreak >= 3) return '3 Claude REJECTs in a row';
  if (doneRefusals >= 1) return 'the Done gate refused a card the Claude check passed';
  // Runner errors in a row mean the machine is broken (disk full, lost lock), not the cards:
  // stop instead of crashing through the queue (17 cards in 2 min on 2026-10-15, BRO-5287).
  if (crashStreak >= 2) return `${crashStreak} runner errors in a row (the last: ${String(lastCrash || '').slice(0, 160)})`;
  if (notComparedStop(notCompared)) return notComparedStop(notCompared);
  if (freeDiskBytes != null && freeDiskBytes < MIN_FREE_DISK_BYTES) return `only ${(freeDiskBytes / 1e9).toFixed(1)} GB of disk left (needs ${MIN_FREE_DISK_BYTES / 1e9} GB to start a card)`;
  return null;
}

// Temp dirs a firing leaves behind when a test or a data copy is killed mid-way (BRO-5422/5443:
// leaked /tmp/bro-5217-* clones filled the disk). Prefix -> age after which it is surely dead.
const STALE_TMP_RULES = [
  [/^bro-5217-/, 15 * 60_000],
  // A land-check pass reuses its gauntlet copy for up to ~2.5 h (3 branch batches, then the base).
  [/^codex-lw-/, 4 * 3600_000],
  [/^codex-land-gauntlet-/, 4 * 3600_000],
  // mktemp's default name, also used by the Claude lane's scripts: only what is surely dead.
  [/^tmp\./, 12 * 3600_000],
];
/** Names in a temp dir that are safe to delete: entries [{ name, mtimeMs }] -> [name]. */
function staleTmpEntries(entries, nowMs) {
  return (entries || []).filter(({ name, mtimeMs }) => {
    const rule = STALE_TMP_RULES.find(([re]) => re.test(String(name)));
    return rule && Number.isFinite(mtimeMs) && nowMs - mtimeMs > rule[1];
  }).map((e) => e.name);
}

// BRO-6304: .claude/worktrees/<name> that a Claude worker lane left behind (a skipped cleanup step or a
// dead session, ~1.3 GB each). The runner's own slot worktrees are kept on purpose.
const CODEX_SLOT_WORKTREE = /^codex-runner(-base)?(-\d+)?$/;
const CLAUDE_WORKTREE_IDLE_MS = 3 * 3600_000;
/**
 * Names safe to remove. entries: [{ name, newestMs, liveCwd, dirty, unpushed, locked }] where
 * newestMs is the newest mtime of the tree's files AND its git metadata (HEAD, index, logs/HEAD),
 * liveCwd a process has its cwd inside, dirty uncommitted or untracked files, unpushed commits
 * beyond origin/main, locked git's own lock. An unknown field (null/undefined) keeps the tree.
 */
function staleClaudeWorktrees(entries, nowMs, idleMs = CLAUDE_WORKTREE_IDLE_MS) {
  return (entries || []).filter((e) => e && !CODEX_SLOT_WORKTREE.test(String(e.name))
    && e.liveCwd === false && e.dirty === false && e.unpushed === false && e.locked === false
    && Number.isFinite(e.newestMs) && nowMs - e.newestMs > idleMs).map((e) => e.name);
}

/** Paths of `locked` worktrees in `git worktree list --porcelain` text. */
function lockedWorktreePaths(porcelain) {
  return new Set(String(porcelain || '').split('\n\n').filter((b) => /^locked/m.test(b))
    .map((b) => (b.match(/^worktree (.*)$/m) || [])[1]).filter(Boolean));
}
/** True when any process cwd is `dir` or inside it. */
function cwdInside(cwds, dir) { return (cwds || []).some((c) => c === dir || String(c).startsWith(`${dir}/`)); }
/**
 * Newest mtime of files under `dir`, skipping .git, node_modules, .next, data and public (copies and
 * images that are 100k+ files and say nothing about a worker's activity). Stops once one is newer
 * than `cutoffMs`. An unfinished walk (budget spent) returns `nowMs`, which keeps the tree.
 */
function newestMtimeMs(dir, cutoffMs, { maxFiles = 250_000, nowMs = Date.now() } = {}) {
  const fs = require('fs'), path = require('path');
  const skip = new Set(['.git', 'node_modules', '.next', 'data', 'public']);
  let left = maxFiles, newest = 0;
  const stack = [dir];
  while (stack.length && left > 0) {
    const d = stack.pop();
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of names) {
      if (skip.has(e.name)) continue;
      left--;
      const full = path.join(d, e.name);
      try {
        const st = fs.lstatSync(full);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
        if (newest > cutoffMs) return newest;
        if (e.isDirectory()) stack.push(full);
      } catch { /* vanished */ }
    }
  }
  return left > 0 ? newest : nowMs;
}
/** Gitignored work that `git status` and `git worktree remove` do not protect: a .env*, or a real (not linked) data/review-texts clone. */
function holdsIgnoredWork(wt) {
  const fs = require('fs'), path = require('path');
  try { if (fs.readdirSync(wt).some((n) => /^\.env(\..+)?$/.test(n) && !/\.(example|sample|template)$/.test(n))) return true; } catch { return true; }
  try {
    const st = fs.lstatSync(path.join(wt, 'data/review-texts'));
    if (st.isDirectory() && fs.existsSync(path.join(wt, 'data/review-texts/.git'))) return true;
  } catch { /* absent */ }
  return false;
}

// A full worktree (tracked files + data copies, du measured 2026-11-07: 1,773 MB).
// du -sm printed MiB; 1,773 MiB = 1.859e9 bytes (BRO-7097: the old 1.77e9 read MiB as MB, so the summary overstated slim as 51%).
const FULL_WORKTREE_BYTES = 1773 * 1048576;
// BRO-7097: a slim worktree skips these image trees (show images 808 MB, video-review images 128 MB, transcripts 116 MB, deleted-images archive 19 MB of a 1,773 MB tree, measured 2026-11-07).
// Re-measured 2026-11-20: 722 MB of 1,773 MB (40.7%), just over the card's 40% bar, so the unreferenced 2026-04-29 audit snapshots and the 2015 census join the list (about 20 MB, nothing in tests/ scripts/ src/ reads them).
// BRO-8113: re-measured 2026-12-09 at 810 MiB (the audit ledgers grew), over the card's 700 MB bar. These CI-only ledgers (37 + 33 + 24 MB, appended by
// workflows, never by a job), the 24 MB gap audit, a 13 MB stray reviews.json backup nothing reads, and the downloadable brand-kit zip (9.6 MB, linked from src/app/brand, never read; the logos beside it stay because social-autopost renders them; the social, references and badge folders are download-only output) leave a tree
// of about 664 MiB (679,000 kB by du -sk, under 700 MB read either way). Every test that reads one skips when it is absent, as bro3887-cache-fix-acceptance already did for the spend ledger.
const SLIM_EXCLUDED_DIRS = ['public/images/shows', 'public/images/video-reviews', 'data/video-reviews-transcripts', 'data/audit/deleted-images', 'data/audit/outlet-census-2015', 'data/audit/gap-recovery-attempts-archive', 'public/brand-kit/social', 'public/brand-kit/references', 'public/brand-kit/grade-badges', 'public/brand-kit/score-badges'];
const SLIM_EXCLUDED_FILES = ['data/audit/shows-pre-backfill-2026-04-29.json', 'data/audit/shows-pre-ob-backfill-v2-2026-04-29.json'];
// Files that CI scripts and workflows name (so the BRO-7097 "nothing reads it" guard cannot cover them) but no job writes or needs; their tests skip when absent.
const SLIM_EXCLUDED_CI_FILES = ['public/brand-kit/broadway-scorecard-brand-kit.zip', 'data/audit/gap-recovery-attempts.jsonl', 'data/audit/scraper-spend-ledger.jsonl', 'data/audit/stage-latency.jsonl', 'data/audit/show-review-gap.json', 'data/reviews.json.pre-symlink-backup'];
// Non-cone sparse-checkout patterns: everything, minus the excluded directories and files.
const SLIM_SPARSE_PATTERNS = ['/*', ...SLIM_EXCLUDED_DIRS.map((d) => `!/${d}/`), ...SLIM_EXCLUDED_FILES.map((f) => `!/${f}`), ...SLIM_EXCLUDED_CI_FILES.map((f) => `!/${f}`)];
// What the slim estimate is when nothing was measured: the full size less the excluded images.
const SLIM_WORKTREE_BYTES = 664 * 1048576; // du of a real slim tree with the BRO-8113 exclusions, 2026-12-09 (701 MiB on 2026-11-20 before the ledgers grew)
// Card text that means the card reads or edits show images, or runs a script that does: it gets a full tree.
const IMAGE_CARD_RE = /public\/images|\bimages?\b|\bhero\b|\bposter\b|\bthumbnail|\bvideo[- ]?reviews?\b|\btranscripts?\b|deleted-images|rename[- ]show|show[- ]id|retitle|validate-data|image-pointer|image-null|\bphotos?\b/i;
/** Does this card need the image trees? text = title + description + verify command. A conservative match: a false yes only costs disk. */
function cardNeedsImages(text) {
  return IMAGE_CARD_RE.test(String(text || ''));
}
/** git args that put a worktree into 'slim' or 'full' mode (run in the worktree; idempotent, safe on an existing tree). */
function treeModeArgs(mode) {
  return mode === 'full' ? ['sparse-checkout', 'disable'] : ['sparse-checkout', 'set', '--no-cone', ...SLIM_SPARSE_PATTERNS];
}
/**
 * The bytes one worktree takes, from a measurement (bytes of an existing tree in the mode
 * asked for) when there is one, else the estimate for that mode. A measurement is floored at
 * the slim estimate: a tree measured mid-checkout must not make three slots look free.
 */
function worktreeBytesFor({ mode = 'slim', measuredBytes = null } = {}) {
  const fallback = mode === 'full' ? FULL_WORKTREE_BYTES : SLIM_WORKTREE_BYTES;
  return Number.isFinite(measuredBytes) && measuredBytes > 0 ? Math.max(measuredBytes, SLIM_WORKTREE_BYTES) : fallback;
}
/** The run summary's worktree line (BRO-7097): measured bytes of this slot's tree against the full-tree size. */
function worktreeSummaryLine({ mode, bytes, fullBytes = null }) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const pct = Number.isFinite(fullBytes) && fullBytes > 0 ? `, ${Math.round((bytes / fullBytes) * 100)}% of a full tree (${(fullBytes / 1e9).toFixed(2)} GB)` : '';
  return `${mode} checkout, ${(bytes / 1e9).toFixed(2)} GB measured on disk${pct}`;
}
// BRO-7356: the land checks' node unit batch (~2,500 files) ran at node --test's default concurrency
// (one process per CPU) inside the shared cloud container, beside the other slots' Codex sessions.
// 36 of the 43 "Recovered stopped session" lines on BRO-4745 (2026-10-06..12-02) were the whole
// session killed with no signal in the land-checks phase, each counting every slot's card as
// "crashed mid-card". Size the batch to the container's memory instead of its CPU count.
const LAND_TEST_FILE_BYTES = 1e9; // headroom per test process (a test that loads shows.json/reviews.json)
const LAND_TEST_RESERVE_BYTES = 6e9; // the other slots' Codex sessions, the runner, the cloud session itself
const LAND_TEST_MAX_CONCURRENCY = 8;
/** A cgroup memory limit file's text -> bytes, or null for "max" / unreadable / the v1 "unlimited" sentinel. */
function parseCgroupMemoryLimit(text) {
  const t = String(text == null ? '' : text).trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n > 0 && n < 2 ** 60 ? n : null;
}
/**
 * How many test files the land batch runs at once: what the memory left after the reserve holds at
 * LAND_TEST_FILE_BYTES each, never more than cpus-1 or LAND_TEST_MAX_CONCURRENCY. Floor 2 when there are
 * 3+ CPUs: one at a time would push the batch (~14 min at 3 on a GHA runner) past unitBatch's 40-min timeout.
 * memBytes is the smaller of the cgroup limit and the host's total (containerResources reads both).
 */
function landTestConcurrency({ cpus, memBytes }) {
  const byCpu = Math.max(1, (Number.isFinite(cpus) ? Math.floor(cpus) : 2) - 1);
  const byMem = Number.isFinite(memBytes) && memBytes > 0 ? Math.floor((memBytes - LAND_TEST_RESERVE_BYTES) / LAND_TEST_FILE_BYTES) : 2;
  return Math.max(Math.min(2, byCpu), Math.min(byCpu, byMem, LAND_TEST_MAX_CONCURRENCY));
}
/**
 * The cgroup memory-limit files that bound this process: its own cgroup (from /proc/self/cgroup) and
 * every ancestor, v2 (memory.max) and v1 (memory.limit_in_bytes). A nested cgroup's limit is not in
 * the root file, so reading only /sys/fs/cgroup/memory.max can miss the real cap (ship-check, BRO-7356).
 */
function cgroupMemoryLimitFiles(procSelfCgroup) {
  const out = ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes'];
  const up = (rel) => { const parts = String(rel || '/').split('/').filter(Boolean); const dirs = []; for (let i = parts.length; i > 0; i--) dirs.push(parts.slice(0, i).join('/')); return dirs; };
  for (const line of String(procSelfCgroup || '').split('\n')) {
    const m = line.match(/^\d+:([^:]*):(\/.*)$/);
    if (!m || m[2].includes('..')) continue;
    if (m[1] === '') for (const d of up(m[2])) out.push(`/sys/fs/cgroup/${d}/memory.max`);
    else if (m[1].split(',').includes('memory')) for (const d of up(m[2])) out.push(`/sys/fs/cgroup/memory/${d}/memory.limit_in_bytes`);
  }
  return [...new Set(out)];
}
/** The container's CPUs and memory limit (the tightest cgroup limit found, else the host's total). -> { cpus, memBytes } */
function containerResources({ readFile = (f) => require('fs').readFileSync(f, 'utf8'), os = require('os') } = {}) {
  let self = '';
  try { self = readFile('/proc/self/cgroup'); } catch { /* not Linux */ }
  const tryRead = (f) => { try { return parseCgroupMemoryLimit(readFile(f)); } catch { return null; } };
  const limits = [...cgroupMemoryLimitFiles(self).map(tryRead), os.totalmem()].filter((n) => Number.isFinite(n) && n > 0);
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return { cpus, memBytes: limits.length ? Math.min(...limits) : null };
}
/** argv for the land batch's `node --test` run: bounded concurrency, the same reporter and file timeout as land-gauntlet.sh. */
function unitBatchArgv(files, concurrency) {
  return ['--test', `--test-concurrency=${Math.max(1, Math.floor(Number(concurrency) || 1))}`, '--test-reporter=tap', '--test-timeout', '300000', ...files];
}
/** The run summary's container note: what the land batch was sized against. */
// BRO-7356: the cloud routine starts the runner from its Bash tool in the background, so the runner and
// every slot were children of that tool shell. The tool kills its background task at its limit (30 min
// by default, 120 max) and when the turn ends: 41 'unreported session termination' stops on the runner
// log cards (2026-10-23..12-07) had last lock stamps clustered at ~30 and ~120 min after launch, each
// counting every slot's card 'crashed mid-card' and re-filing 'Codex runner: landing cards'. A card run
// in a cloud session now re-launches itself in its own session (setsid), so no tool limit reaches it;
// its hard stop, and DETACHED_DEADLINE_GRACE_MS past it a self-SIGTERM, end it.
const RUNNER_DETACHED_ENV = 'CODEX_RUNNER_DETACHED';
// How long past --hard-stop-minutes a detached launch may still run before it stops itself (the tool's kill used to do this).
const DETACHED_DEADLINE_GRACE_MS = 15 * 60_000;
/**
 * Whether this daily-runner.js invocation should re-launch itself detached. Only a card run (not
 * --pr, --lock-status, --dry-run, --help, nor a --slot child, which its detached launcher started),
 * on the cloud lane, inside a Claude cloud session (CLAUDE_CODE_REMOTE=true: a Mac or GitHub run
 * keeps its shell, Ctrl-C and job exit status), not already detached; CODEX_RUNNER_NO_DETACH=1 turns it off.
 * -> boolean
 */
function cloudDetachPlan({ argv = [], env = {} } = {}) {
  const a = Array.isArray(argv) ? argv.map(String) : [];
  if (env.CLAUDE_CODE_REMOTE !== 'true' || env.GITHUB_ACTIONS === 'true') return false;
  if (env[RUNNER_DETACHED_ENV] === '1' || env.CODEX_RUNNER_NO_DETACH === '1') return false;
  if (a.some((x) => ['--pr', '--lock-status', '--dry-run', '--slot', '--help', '-h'].includes(x) || /^--(?:pr|slot)=/.test(x))) return false;
  const i = a.indexOf('--lane');
  const lane = i >= 0 && a[i + 1] && !a[i + 1].startsWith('--') ? a[i + 1] : 'cloud';
  return lane === 'cloud';
}
/** The run summary's note on how the run was launched (BRO-7356): the evidence a future stop needs. */
function launchSummaryNote(env = {}) {
  if (env[RUNNER_DETACHED_ENV] === '1') return 'detached from the launching shell';
  return env.CLAUDE_CODE_REMOTE === 'true' && env.GITHUB_ACTIONS !== 'true' ? 'attached to the launching shell (a tool limit can kill it)' : '';
}
function containerSummaryNote({ cpus, memBytes }, concurrency) {
  return `container ${cpus} CPU(s), ${Number.isFinite(memBytes) ? `${(memBytes / 1e9).toFixed(1)} GB` : 'unknown'} memory; land tests ${concurrency} at a time`;
}
/** Is this worktree in slim (sparse-checkout) mode right now? */
function isSlimTree(dir) {
  const r = require('child_process').spawnSync('git', ['-C', dir, 'config', '--get', 'core.sparseCheckout'], { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0 && r.stdout.trim() === 'true';
}
/** Real disk use of a directory in bytes (du, skipping a node_modules link), or null. */
// BSD du (macOS) has no --exclude; its -I takes the same name mask (BRO-7133: null on the Mac, test red there).
const duArgs = (dir, platform = process.platform) => (platform === 'darwin' ? ['-sk', '-I', 'node_modules', dir] : ['-sk', '--exclude=node_modules', dir]);
function measureTreeBytes(dir) {
  const r = require('child_process').spawnSync('du', duArgs(dir), { encoding: 'utf8', timeout: 120_000 });
  const kb = r.status === 0 ? Number(String(r.stdout).split(/\s/)[0]) : NaN;
  return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
}
/**
 * How many slots the free disk carries: slot k needs its worktree and base worktree created
 * (missingBySlot[k] of the two do not exist yet) and still MIN_FREE_DISK_BYTES to run a card.
 * reserveBytes (BRO-7088) is held back for work on the same volume that is not a Codex slot (the
 * cloud routine's own Claude cards). It only trims slots 2+: one slot always runs, and a
 * disk that fills later is stopReason's per-card check, not this one.
 * -> { slots, why }
 */
function slotsForDisk({ slots, freeBytes, missingBySlot = [], reserveBytes = 0, worktreeBytes = SLIM_WORKTREE_BYTES }) {
  if (!(slots > 1) || !Number.isFinite(freeBytes)) return { slots: Math.max(1, slots || 1), why: null };
  const reserve = Number.isFinite(reserveBytes) && reserveBytes > 0 ? reserveBytes : 0;
  const need = (n) => MIN_FREE_DISK_BYTES * n
    + (Number(worktreeBytes) > 0 ? Number(worktreeBytes) : SLIM_WORKTREE_BYTES) * missingBySlot.slice(0, n).reduce((a, m) => a + (Number(m) || 0), 0);
  let n = slots;
  while (n > 1 && freeBytes - reserve < need(n)) n--;
  if (n === slots) return { slots, why: null };
  return { slots: n, why: `only ${(freeBytes / 1e9).toFixed(1)} GB of disk free (${(worktreeBytes / 1e9).toFixed(2)} GB per worktree)${reserve ? `, ${(reserve / 1e9).toFixed(1)} GB of it kept for the session's own work` : ''}` };
}

/**
 * A check or Codex failure caused by a full disk, not by the card. The system's own message
 * ("No space left on device") is enough: a batch that filled the disk has usually freed it by
 * the time it is judged. A bare ENOSPC (a test about ENOSPC handling) counts only while the
 * disk is low right now.
 */
// BRO-7133: git and npm word a full disk their own way ("Out of diskspace", "error: failed to write
// object", "unpack-objects failed"); missing those counted a disk crash as the card's bounce (14-day ban).
// The last two also follow a dropped fetch or a permissions error, so they stop a run (isDiskFailure) only
// while the disk is low, like a bare ENOSPC; a crash note naming any of them never counts against the card.
const DISK_FULL_RE = /No space left on device|Out of disk ?space|failed to write object|unpack-objects failed/i;
// BRO-7356: a run's "Stopped early:" line that names the disk. ONE definition for the lane alarm
// (codex-lane-health.js, which owns disk stops) and the daily health row (runnerHealth, which must not
// count those runs' runner errors as "cards crashed": 3 'landing cards' cards in 30 days, each re-filed
// by the same full-disk day on the cloud lane).
const DISK_STOP_RE = new RegExp(`GB of disk left|\\bout of disk\\b|\\bENOSPC\\b|${DISK_FULL_RE.source}`, 'i');
// The lane alarm's disk-low fires on the FIRST cloud disk stop (12h look-back), so every disk stop in the row's 24h window
// was already reported when it happened; the row must not re-file it a second time as 'crashed'.
const DISK_ALARM_WINDOW_MS = 24 * 3600_000;
/** A summary's 'Stopped early' line that is the runner's own disk stop (not a crash-streak line quoting a crash). */
function runStoppedForDisk(stop) {
  return DISK_STOP_RE.test(String(stop || '')) && !/runner errors in a row/i.test(String(stop || ''));
}
const DISK_SURE_RE = /No space left on device|Out of disk ?space/i;
// BRO-7467: git checkout/worktree add on a full disk says "unable to write file X / fatal: cannot create
// directory", with no "No space left" text. Like a bare ENOSPC these also follow a permissions error, so they
// count as disk only while the disk is low right now.
const DISK_WRITE_RE = /\bENOSPC\b|failed to write object|unpack-objects failed|(?:error|fatal): (?:unable to write file|cannot create directory|unable to create (?:temporary )?file|unable to create directory)/i;
function isDiskFailure(text, freeDiskBytes) {
  const t = String(text || '');
  return DISK_SURE_RE.test(t)
    || (DISK_WRITE_RE.test(t) && Number.isFinite(freeDiskBytes) && freeDiskBytes < MIN_FREE_DISK_BYTES);
}

/**
 * `claude -p --output-format json` -> { text, costUsd }. The JSON carries the review text in
 * `result` and the API cost in `total_cost_usd`; anything else (a crash banner) is kept as text.
 */
function parseCheckOutput(stdout) {
  const s = String(stdout || '').trim();
  try {
    const j = JSON.parse(s.slice(s.indexOf('{')));
    if (j && typeof j === 'object') {
      return { text: typeof j.result === 'string' ? j.result : '', costUsd: Number(j.total_cost_usd) || 0, error: j.is_error ? String(j.subtype || 'error') : null };
    }
  } catch { /* not JSON */ }
  return { text: s, costUsd: 0, error: null };
}

/**
 * BRO-2483: what a land batch with NO files means. The node unit batch can
 * never legitimately be empty (an empty collection means the collector or the
 * tree is broken), so it fails closed; the other file batches (scripts/lib)
 * read as clean, as before. null = the batch has files (or none are listed
 * because the gate is not file-based): run it.
 */
function emptyBatchVerdict(gate, files) {
  if (!Array.isArray(files) || files.length > 0) return null;
  if (gate === 'unit-tests-node') {
    return { exit: 1, text: '::error::the node unit batch is empty: scripts/lib/unit-test-collection.js (or, in a pre-BRO-2483 tree, tests/unit-test-manifest.txt) returned no files\n' };
  }
  return { exit: 0, text: '' };
}


/**
 * BRO-7636: Claude sessions cannot push a UI change without /visual-qa and the owner's "yes"
 * (pre-push-visual-gate.sh), but the runner skips that hook and pushes land/ refs itself. So the
 * runner holds any UI diff instead of landing it. The path test is autonomous-checks.js isUiDiff
 * (the same one the autonomous loop uses); there is no second regex here.
 * -> null, or { files, note } where note is the plain text for the card / PR comment.
 */
function uiApprovalBlock(files, { pr = false, holdRef = null } = {}) {
  const A = require('./autonomous-checks.js');
  const ui = (files || []).filter((f) => A.isUiDiff([f]));
  if (!ui.length) return null;
  const list = ui.slice(0, 8).join(', ') + (ui.length > 8 ? `, and ${ui.length - 8} more` : '');
  const how = pr
    ? 'A Claude worker must check this pull request\'s branch out (gh pr checkout <this PR>), run /visual-qa, and ask the owner with `node scripts/visual-approval.js request --issue=<a card for this PR> --what="<plain words>"` before it lands.'
    : `A Claude worker must check the change out${holdRef ? ` from the ref ${holdRef}` : ''}, run /visual-qa, and ask the owner with \`node scripts/visual-approval.js request --issue=<this card> --what="<plain words>"\`.`;
  return { files: ui, note: `This change touches UI files (${list}). Screenshots and the owner's approval are required before UI changes land, and the Codex runner has no way to get them, so it did not land this. ${how}` };
}
/** Whether the site build must run for these changed files (src/ changed; land.yml does not build). */
function siteBuildNeeded(files) { return require('./autonomous-checks.js').hasSrcChange(files); }
/** The note a build failure hands back to Codex (and the reviewer when it fails twice). */
function buildFailureNote(tailText) {
  return `The site build (npm run build, the same flags as the ship-check build) fails on this branch. land.yml does not build, so only this step catches it. Fix the failure (or, if it also fails on origin/main, show the evidence in your report):\n${tailText}`;
}

module.exports = {
  handBackFindings,
  landFailureLine,
  landGateReport,
  landReport,
  landNotJudged,
  landMixedNote,
  notComparedStop,
  NOT_COMPARED_HEADING,
  LAND_NOT_JUDGED_LINE,
  LAND_NOT_COMPARED_MARK,
  landFailureNamesIn,
  landFailuresMark,
  LAND_CHECKS_HEADING,
  landFailureNames,
  OUT_OF_TIME_CLASS,
  outOfTimeBounceClass,
  LAND_BLOCKED_WHY,
  AUTOMATED_RETRY_NOTE_MARKERS,
  uiApprovalBlock,
  siteBuildNeeded,
  buildFailureNote,
  runnerTimeLimits,
  runnerLockBody,
  orphanStopDetails,
  weeklyPctFromSessions,
  WEEKLY_CAP_PCT,
  emptyBatchVerdict,
  parseCheckOutput,
  lockMessage,
  LOCK_TREE_PATHS,
  lockTreeInput,
  withFileMutex,
  CONTAINER_LAND_MUTEX,
  lockCards,
  runnerId,
  lockRun,
  lockTipVerdict,
  lockStampTooOld,
  landWaitMinutes,
  firingThroughput,
  summaryHeading, parseSummaryHeading, laneOfSummary,
  parseModelCandidates, parseEffortBySlot, CODEX_CLI_DEFAULT_MODEL, codexSettings, isUnknownModelError, codexSettingsLine, parseCodexSettingsLine, abReport, CODEX_EFFORTS, workedOverClaims, WORKED_OVER_CLAIMS,
  authAccessExpires, parseAuthMeta,
  STAND_DOWN_CLASSES, standDownNote, parseStandDownNote, lockStartedMs,
  runnerSummaryFacts, runnerSummaryText, codexLadderAccess, reviewTextsPlan, ladderSkip,
  runnerHealth,
  landTestConcurrency,
  parseCgroupMemoryLimit,
  containerResources,
  cgroupMemoryLimitFiles,
  unitBatchArgv,
  containerSummaryNote,
  RUNNER_DETACHED_ENV,
  DETACHED_DEADLINE_GRACE_MS,
  cloudDetachPlan,
  launchSummaryNote,
  codexExitTransient,
  stripHookNoise,
  recoverCloseLines,
  stripRecovered,
  codexCardFit,
  slotNames,
  jwtExpMs,
  slotsForLogin,
  loginExpiryWhy,
  LANES,
  MAX_SLOTS,
  laneSlotList,
  laneForLogin,
  cardsInLocks,
  SWF_CARRY_MARKER,
  SWF_PATCH_MAX_CHARS,
  encodeCarriedPatch,
  decodeCarriedPatch,
  decodeCarriedPatches,
  swfCarryBody,
  outOfTimeBody,
  UNJUDGED_CARRY_MAX,
  parseSwfCarry,
  parseCodexRetry,
  codexOkIsNewest,
  retryBody,
  RETRY_MARKER,
  UNCLAIMED_RETRY_MS,
  fixRoundDeadline,
  checkModel,
  landedPerLane, LANDED_LOG_FORMAT,
  codexCloudPr,
  prLanderComment,
  PR_LANDER_MARKER,
  PR_LANDER_ERROR_TEXT,
  PR_LANDER_STARTED_TEXT,
  prLanderJudged,
  typicalLanderMinutes,
  prLanderTitle,
  prLanderEmail,
  touchesSite,
  leaveToCodex,
  slotArgs,
  carryPatch,
  FIX_EXEC_MIN_MS,
  REVIEW_RESERVE_MS,
  LAND_CHECKS_MS,
  LAND_CHECKS_MAX_MS,
  landEstimateMs,
  reviewTimeout,
  launchFits,
  handOverIsNewest,
  swfHandBackBody,
  handOverBody,
  isCountedCarry,
  HANDBACK_CAP,
  SWF_PATCH_LABEL,
  fixRoundFits,
  siteBuildFits,
  judgeSiteBuild,
  execBudgetMs,
  resumeSkipsExec,
  cardStartMs,
  launchRunDir,
  CODEX_MIN_SCORE,
  orphanAction,
  keepEnvVar,
  scrubEnv,
  reviewerSandboxAuth,
  REVIEWER_READ_DENY,
  redactSecrets,
  cardBody,
  AUTH_MARKER,
  BOUNCED_MARKER,
  classifyBounce,
  neverLandBlock, NEVER_LAND_PREFIX, NAME_LIST_FLAGS, parseNameList,
  bounceClassFor,
  bounceClassLine,
  isCrashNote,
  bounceTodoNote,
  waitOnlyRemaining,
  trimRemaining,
  waitParkBody,
  bounceClassOf,
  structuralBounceHolds,
  isPersonComment,
  STRUCTURAL_BOUNCE_CLASSES,
  STRUCTURAL_MEMORY_MS,
  PARTIAL_MARKER,
  PARTIAL_HEADING,
  landingIsPartial,
  parseEnvBlocked,
  parseRemaining,
  DATA_FILES,
  DATA_DIRS,
  lintWorkflowsGateEnv,
  dropDataDir,
  hasCredentialRemote,
  MAX_ATTEMPTS_SHIP_WITH_FIXES,
  codexBouncedRecently, codexBounceCapped, BOUNCE_CAP,
  isCodexBounce,
  MIN_FREE_DISK_BYTES,
  staleTmpEntries,
  staleClaudeWorktrees,
  CLAUDE_WORKTREE_IDLE_MS,
  lockedWorktreePaths,
  cwdInside,
  newestMtimeMs,
  holdsIgnoredWork,
  CODEX_SLOT_WORKTREE,
  LATER_CARD_DISCOUNT_MS,
  slotsForDisk,
  SLIM_SPARSE_PATTERNS, SLIM_EXCLUDED_DIRS, SLIM_EXCLUDED_FILES, SLIM_EXCLUDED_CI_FILES, SLIM_WORKTREE_BYTES, FULL_WORKTREE_BYTES,
  cardNeedsImages, treeModeArgs, isSlimTree, worktreeSummaryLine, worktreeBytesFor, measureTreeBytes,
  isDiskFailure,
  DISK_FULL_RE, DISK_STOP_RE, runStoppedForDisk,
  futureDeferral,
  codexFoundBlocked,
  blockedParkNote,
  blockedParkBody,
  splitOwnerSteps,
  ownerStepCardArgs,
  ownerStepCardPlans,
  isPlainMacStep,
  filedCardId,
  parkOnNoChange,
  encryptAuth,
  decryptAuth,
  authLastRefresh,
  authCommentBody,
  parseAuthComment,
  syncDirection,
  parseVerdict,
  latestWeeklyPercent,
  nextStep,
  looksLikeSecretLeak,
  fillPrompt,
  stopReason,
};
