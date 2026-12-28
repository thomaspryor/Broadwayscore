/**
 * claude-cli — the ONE shared "spawn a headless Claude session" primitive.
 *
 * Extracted 2026-07-26 (Autopilot v5 R1, task #459) so the repo stops growing
 * spawn implementations: autonomous-run.js has runImplementer(), notion-action-
 * poll.js has runClaude(), and every new dispatcher was about to add a third.
 * New callers (bsc-runner.js) use this from day one; migrating the two existing
 * battle-tested callers is a later, parity-gated change — do NOT rewire them
 * casually (plan-review design finding P0-1).
 *
 * Design constraints carried over from the precedents:
 * - Prompt via stdin, spawn targets `claude` directly (never a shell pipe):
 *   a piped grandchild survives the shell's timeout kill with repo write
 *   access (notion-action-poll.js:508 comment).
 * - `--output-format json` always: the envelope is the only reliable source
 *   of session_id + result text (all precedents).
 * - Wall-clock timeout enforced HERE with SIGKILL, never trusted to Claude.
 * - Stripped env by default: headless implementers are untrusted and never
 *   see Notion/Resend/Vercel secrets (autonomous-run.js implementerEnv(),
 *   ship-check P0 2026-07-13).
 * - Expensive interactive tiers can never leak into unattended runs
 *   (FORBIDDEN_MODEL_RE, autonomous-budget.js).
 * - ASYNC spawn (not execFileSync): the caller must be able to record the
 *   PID and write state while the child runs — synchronous spawn is what
 *   made heartbeat-style liveness impossible (plan-review consensus P0).
 * - "Exit 0 + parseable JSON" is NOT success: an auth-expired CLI returns a
 *   thin valid envelope. Success additionally requires non-empty result text
 *   (pre-mortem secondary scenario).
 */

'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { readEnvKeys, readEnvFile } = require('./load-env.js');
const { MAIN_REPO_ROOT } = require('./repo-root.js');
const { DISPATCH_OPUS } = require('./models.js');
const memCap = require('./job-memory-cap.js'); // BRO-8167

// Same guard as autonomous-budget.js: checked on the OUTPUT of model choice so
// no config edit can route an unattended run onto the interactive default tier.
const FORBIDDEN_MODEL_RE = /fable|mythos/i;

// Failure-stage vocabulary is shared with scripts/lib/autonomous-run-core.js
// (CONTENT_STAGES/INFRA_STAGES/classifyFailure) — do not invent new spellings.
const STAGES = Object.freeze({
  TIMEOUT: 'timeout',
  ERROR: 'implementer-error',
  PARSE: 'parse-error',
  EMPTY: 'empty-result',
  FORBIDDEN_MODEL: 'forbidden-model',
});

// The credential keys this primitive forwards to the child. Named constant so
// the .env top-up and the forward allow-list below can never drift apart —
// filling a key we don't forward, or forwarding one we never fill, both
// reproduce task #713 silently.
const AUTH_KEYS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * Resolve the auth credentials a spawned `claude` needs, WITHOUT mutating
 * process.env.
 *
 * Task #713: under launchd, process.env carries only the plist's
 * EnvironmentVariables block — no .env, no login shell. Both auth keys were
 * therefore undefined, nothing got forwarded, and `claude` ran logged out. The
 * child then exits 1 with a VALID envelope whose result text is
 * "Not logged in · Please run /login" (reproduced 2026-08-01 under the drain
 * plist's exact PATH), so every launchd-parented headless dispatch died in
 * ~40ms at zero cost. Measured 2026-07-31: the first-ever backlog-drain tick
 * dispatched card #5 and the job died exactly this way (5-ms98zoic, 48ms).
 *
 * readEnvKeys returns ONLY these two keys and never writes to process.env —
 * loadEnv() would publish all 75 .env keys globally and leak Resend/Notion/
 * scraper secrets into any later non-stripped spawn in the same process, which
 * is precisely the containment strippedEnv exists to provide (Codex P0).
 *
 * CLAUDE_CODE_OAUTH_TOKEN is the exception to "the environment wins" (BRO-9927):
 * the saved value in the main checkout's .env beats an inherited one. The key is
 * replaced in .env while long-lived dispatchers keep the old one in memory; on
 * 2026-12-25 a watchdog started 8 days earlier handed a revoked key to a job
 * spawned after the new one was saved. relaunch-claude-tab.sh also lets .env beat
 * an inherited key. The override reads only the main checkout's .env, so a stale
 * copy in a worktree can't beat a fresh inherited key. In GitHub Actions an
 * injected secret stays authoritative, and a caller's opts.env still wins.
 *
 * @param {string} [repoRoot] directory holding .env, for tests
 * @returns {Record<string,string>} the auth keys to layer above process.env —
 *   often empty (CI, no .env).
 */
function resolveAuthEnv(repoRoot) {
  const out = readEnvKeys(AUTH_KEYS, repoRoot);
  if (!process.env.GITHUB_ACTIONS) {
    const saved = readEnvFile(repoRoot || MAIN_REPO_ROOT).values.CLAUDE_CODE_OAUTH_TOKEN;
    if (saved) out.CLAUDE_CODE_OAUTH_TOKEN = saved;
  }
  return out;
}

// Absolute-path candidates for the `claude` binary, in preference order —
// mirrors BASH5_CANDIDATES/modernBash() in infra-gate-registration-check.js
// (same launchd-minimal-PATH class of bug, there for bash 5 vs macOS's
// PATH-resolved bash 3.2). Deliberately not resolved via PATH.
function claudeBinCandidates(env) {
  const home = env.HOME || os.homedir();
  return [
    path.join(home, '.local/bin/claude'),
    '/Applications/cmux.app/Contents/Resources/bin/claude',
    '/opt/homebrew/bin/claude',   // Apple Silicon Homebrew — absent from the
                                  // original list, so a brew-only machine fell
                                  // through to bare 'claude' and kept the ENOENT
                                  // exposure this resolver exists to close.
    '/usr/local/bin/claude',
  ];
}

function isExecutablePath(p) {
  try {
    // statSync BEFORE accessSync: a DIRECTORY passes X_OK whenever it has
    // search permission (verified 2026-08-18 — `fs.accessSync(dir, X_OK)`
    // returns cleanly, then spawning it fails EACCES). Without the isFile
    // guard a directory named `claude` at an earlier candidate path would
    // shadow the real binary later in the list, and the resulting EACCES
    // would point at the wrong cause — the exact silent-misresolution this
    // resolver exists to prevent (ship-check finding, gpt-5.4-mini).
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve an absolute path to the `claude` binary instead of relying on
 * spawning the bare name and letting Node resolve it through PATH.
 *
 * Task #1768: launchd-parented plists carry only the plist's
 * EnvironmentVariables PATH (no ~/.local/bin), so bare-name spawn died
 * `ENOENT` — 9 failures across 8 days, reproduced with a control test:
 * a bare-name spawn under a minimal PATH fails, the same call with the
 * absolute path succeeds. Same launchd-minimal-env class as AUTH_KEYS
 * above (#713), left unaddressed for PATH until now.
 *
 * env.CLAUDE_BIN wins if set and executable — a bad/stale value is ignored
 * (fail open), not thrown on. Otherwise probes the fixed candidate list.
 * Falls back to the bare 'claude' string, unchanged from today's behavior,
 * so an environment where PATH already resolves it is never regressed.
 *
 * @param {NodeJS.ProcessEnv} [env] injectable for tests; defaults to the
 *   real process env for actual spawns.
 * @param {string[]} [candidates] injectable for tests; defaults to
 *   claudeBinCandidates(env) for actual spawns.
 * @returns {string} an absolute path, or 'claude' if nothing resolved.
 */
function resolveClaudeBin(env = process.env, candidates = claudeBinCandidates(env)) {
  if (env.CLAUDE_BIN) {
    // CLAUDE_BIN is an OPERATOR PIN — the documented way to force a specific
    // build for a rollback. Silently discarding a bad pin and running some
    // other candidate is the worst outcome: the operator believes they rolled
    // back, the run says Done, and the wrong binary produced it. Both
    // ship-check reviewers (Codex + gpt-5.4-mini) flagged this independently.
    // Still fail OPEN so a typo can never take the whole dispatcher down —
    // but never fail SILENT.
    if (!path.isAbsolute(env.CLAUDE_BIN)) {
      console.error(`[claude-cli] IGNORING CLAUDE_BIN="${env.CLAUDE_BIN}": not an absolute path (it would resolve against the cwd, which differs per dispatch). Falling back to candidate probing.`);
    } else if (!isExecutablePath(env.CLAUDE_BIN)) {
      console.error(`[claude-cli] IGNORING CLAUDE_BIN="${env.CLAUDE_BIN}": not an executable file. Falling back to candidate probing — if you set this to pin a version for a rollback, that pin is NOT in effect.`);
    } else {
      return env.CLAUDE_BIN;
    }
  }
  for (const c of candidates) {
    if (isExecutablePath(c)) return c;
  }
  return 'claude';
}

/**
 * Prepend the resolved binary's directory to a PATH string, so a nested
 * `claude` the child itself invokes resolves under the same minimal-PATH
 * parent that made the outer spawn need an absolute path (task #1768).
 *
 * Shared so callers building their own env (notion-action-poll.js's runEnv)
 * get the identical treatment instead of re-deriving it — CLAUDE.md rule 15.
 *
 * @param {string} [pathValue] the PATH being forwarded to the child.
 * @returns {string} PATH with the resolved binary's dir first (deduped).
 */
function pathWithClaudeBinDir(pathValue = process.env.PATH) {
  const bin = resolveClaudeBin();
  if (!path.isAbsolute(bin)) return pathValue || '';
  const dir = path.dirname(bin);
  const parts = (pathValue || '').split(path.delimiter).filter(Boolean);
  if (parts.includes(dir)) return parts.join(path.delimiter);
  return [dir, ...parts].join(path.delimiter);
}

function strippedEnv(extra = {}) {
  // CLAUDE_BIN must survive the strip: task #1780 made the spawn call resolve
  // the binary against this merged env (not bare process.env), so dropping it
  // here would silently break the documented operator-pin mechanism for
  // anyone who sets CLAUDE_BIN as a real env var rather than passing it via
  // the `extra` (opts.env) override.
  const keep = ['PATH', 'HOME', 'TERM', 'LANG', 'LC_ALL', 'CLAUDE_BIN', ...AUTH_KEYS];
  const env = {};
  for (const k of keep) { if (process.env[k] !== undefined) env[k] = process.env[k]; }
  env.HOME = env.HOME || os.homedir();
  // Same #1768 fix as the spawn call sites: if resolution found an absolute
  // path, put its directory on the forwarded PATH too, so a nested `claude`
  // invocation the child itself makes (not just this module's own spawns)
  // also resolves under the same minimal-PATH parent.
  env.PATH = pathWithClaudeBinDir(env.PATH);
  // Precedence, weakest first: process.env < .env top-up < caller's `extra`.
  // The top-up sits ABOVE `env` on purpose: it holds keys the environment left
  // absent OR EMPTY (an inherited `FOO=` copied into `env` above would otherwise
  // shadow the real .env value, the silent-no-credential shape #713 is about),
  // plus the saved CLAUDE_CODE_OAUTH_TOKEN, which must beat a stale inherited one.
  // `extra` still wins outright: preflightAuth proves the oauth path by
  // spawning with ANTHROPIC_API_KEY:'' and the real spawn has to reproduce that
  // exact shape, so a .env key can never re-populate it.
  return { ...env, ...resolveAuthEnv(), ...extra };
}

// Auth preflight (task #713 — generalized from opening-night-monitor-launch.js's
// authPing/resolvePassAuth/preflightAuth, task #457). Root cause: a launchd- or
// cron-parented `claude` can't reach the macOS Keychain, so a pass that expects
// stored OAuth login dies "Not logged in" — but the CLI exits 0 with a VALID
// envelope (subtype:"success", result:"Not logged in · Please run /login"), so
// callers that only check exit code + JSON-parseability treat it as a real,
// successful run. Probe the actual auth shape BEFORE spawning the real session
// so a doomed pass never silently "succeeds" with a login prompt as its output.
// BRO-2971: authPing() used to funnel EVERY failure shape into the same
// generic {ok:false, detail} — a spawn that never even reached the auth
// handshake (OS/jetsam killed it, or the kernel starved it before it could
// run) read identically to a clean run that told us "Not logged in". The
// on-call alert built on top (claude-auth-health.js) then paged with an
// auth-revocation framing ("run `claude auth login`") for a problem that
// re-running `claude setup-token` cannot fix — the box needs memory freed or
// cmux sessions pruned (BRO-2789's OOM plateau / cmux's 33-runtime ceiling),
// not a re-login. `reason` below is what lets a caller route the two
// differently; SPAWN_STARVED never gets replaced with 'auth-rejected' just
// because the wording of a future error message changes, since it keys off
// the structural shape (r.error / signal / signal-derived exit code), not a
// string grep.
const SPAWN_STARVATION_ERROR_CODES = new Set(['ETIMEDOUT', 'ENOMEM', 'EAGAIN']);
// SIGTERM/SIGKILL are the two signals an OS/jetsam resource kill or a
// wall-clock timeout kill (this file's own runClaudeCli included) actually
// sends. Deliberately NOT "any signal": a crash (SIGSEGV/SIGABRT/SIGILL) is a
// real defect in the binary, not resource starvation, and misclassifying it
// as starvation would send on-call to free memory for a crash bug (ship-check
// / adversarial review finding, BRO-2971).
const SPAWN_STARVATION_SIGNALS = new Set(['SIGTERM', 'SIGKILL']);
// Shell exit-code convention for "killed by signal N" is 128+N — 137=SIGKILL,
// 143=SIGTERM. Checked alongside r.signal because a wrapper script that traps
// the signal and re-exits with this convention loses spawnSync's own `signal`
// field.
const SIGNAL_EXIT_CODES = new Set([137, 143]);
const AUTH_PING_REASONS = Object.freeze({
  OK: 'ok',
  SPAWN_STARVED: 'spawn-starved',
  SPAWN_ERROR: 'spawn-error',
  AUTH_REJECTED: 'auth-rejected',
  USAGE_CAP: 'usage-cap',
});

// 2026-10-21: the plan's monthly spend cap made every probe fail with a valid
// token and paged "log in again". The CLI reports the cap only as prose in the
// result envelope, so this one string match is unavoidable (structural fields
// are identical to a rejection); it is isolated here so a reword is a one-line fix.
function isUsageCapMessage(text) {
  return /hit your (monthly spend|usage|weekly|session|5-hour)?\s*limit|spend limit|usage limit reached/i.test(String(text || ''));
}

/**
 * Classify a failed authPing() spawnSync result: did the process never even
 * reach the auth handshake (spawn-level resource starvation, or some other
 * spawn error like a missing binary), or did it run cleanly and the CLI
 * itself said no (a real auth rejection)? Exported for tests (CLAUDE.md rule
 * 15) — never re-derive this classification elsewhere.
 * @param {{error?: Error, status?: number|null, signal?: string|null}} r
 * @returns {'spawn-starved'|'spawn-error'|'usage-cap'|'auth-rejected'}
 */
function classifyAuthPingFailure(r) {
  if (r.error) {
    const code = r.error.code || '';
    return SPAWN_STARVATION_ERROR_CODES.has(code) ? AUTH_PING_REASONS.SPAWN_STARVED : AUTH_PING_REASONS.SPAWN_ERROR;
  }
  if (r.signal) return SPAWN_STARVATION_SIGNALS.has(r.signal) ? AUTH_PING_REASONS.SPAWN_STARVED : AUTH_PING_REASONS.SPAWN_ERROR;
  if (SIGNAL_EXIT_CODES.has(r.status)) return AUTH_PING_REASONS.SPAWN_STARVED;
  // Spawn-level failures win above; only a process that ran to completion can have been capped.
  if (isUsageCapMessage(`${r.stdout || ''} ${r.stderr || ''}`)) return AUTH_PING_REASONS.USAGE_CAP;
  return AUTH_PING_REASONS.AUTH_REJECTED;
}

// Pure priority merge for preflightAuth's two authPing() reasons, extracted
// (CLAUDE.md rule 15) so the ordering is unit-testable without spawning a
// real `claude` process for both probes. 'auth-rejected' only wins when
// NEITHER probe result was a spawn-level failure — a caller alerting on this
// must not tell on-call to re-login when the actual lever is freeing memory /
// pruning cmux sessions (spawn-starved) or fixing a missing/misconfigured
// binary (spawn-error). Adversarial review (BRO-2971) caught an earlier
// version of this collapsing spawn-error into auth-rejected, which silently
// dropped the distinction the moment it crossed this boundary.
function worseAuthPingReason(a, b) {
  if (a === AUTH_PING_REASONS.SPAWN_STARVED || b === AUTH_PING_REASONS.SPAWN_STARVED) return AUTH_PING_REASONS.SPAWN_STARVED;
  if (a === AUTH_PING_REASONS.SPAWN_ERROR || b === AUTH_PING_REASONS.SPAWN_ERROR) return AUTH_PING_REASONS.SPAWN_ERROR;
  // a is the stored-login probe (the primary credential). A cap on it means that
  // login was accepted, so it outranks a rejection from the API-key probe (often
  // just 'no key'). A cap on the key alone must NOT mask a rejected stored login.
  if (a === AUTH_PING_REASONS.USAGE_CAP) return AUTH_PING_REASONS.USAGE_CAP;
  return AUTH_PING_REASONS.AUTH_REJECTED;
}

const AUTH_PING_SETTINGS = JSON.stringify({ disableAllHooks: true });

// Pure — exported so the test pins the hooks-off flag (BRO-4141).
function authPingArgs() {
  return ['-p', 'Reply with exactly: pong', '--model', 'sonnet', '--output-format', 'json', '--settings', AUTH_PING_SETTINGS];
}

// A non-zero exit with a JSON envelope on stdout used to be sliced from its
// leading usage fields, hiding the actual error text (2026-10-21: the alert
// showed only zeroed token counters). Prefer the envelope's `result`.
function pingFailureDetail(r) {
  if (r.stderr) return String(r.stderr).slice(0, 300);
  try {
    const body = JSON.parse(r.stdout);
    if (body && body.result) return `exit ${r.status}: ${String(body.result)}`.slice(0, 300);
    // Empty result (the 2026-10-21 zero-token envelope): name the structural fields.
    if (body && typeof body === 'object') {
      const fields = ['subtype', 'is_error', 'api_error_status', 'stop_reason']
        .filter(k => body[k] !== undefined && body[k] !== null).map(k => `${k}=${body[k]}`);
      if (fields.length) return `exit ${r.status}: empty result (${fields.join(', ')})`.slice(0, 300);
    }
  } catch { /* not JSON — fall through to raw stdout */ }
  return String(r.stdout || `exit ${r.status}${r.signal ? ` signal=${r.signal}` : ''}`).slice(0, 300);
}

function envelopeResult(stdout) {
  try { return String(JSON.parse(stdout).result || ''); } catch { return ''; }
}

function authPing(extraEnv) {
  // Same effective-env-before-resolve fix as runClaudeCli (task #1780): probe
  // the SAME binary the real spawn would use, including any CLAUDE_BIN pin
  // passed via extraEnv — resolving against bare process.env would silently
  // ping a different binary than the one the pass actually runs.
  const pingEnv = { ...process.env, ...resolveAuthEnv(), ...extraEnv };
  // disableAllHooks (BRO-4141): the ping tests credentials only. With hooks on,
  // the global Stop hook's `claude-sync push` (a ~200s hook test suite) ran
  // after the pong, so the process outlived the 120s timeout and the
  // opening-night monitor emailed "auth preflight failed" with working auth.
  const r = spawnSync(resolveClaudeBin(pingEnv), authPingArgs(),
    // resolveAuthEnv() sits above process.env for the same reason as in
    // strippedEnv: under launchd the keys are absent, and the probe has to
    // exercise the SAME credentials the real spawn will get or it proves
    // nothing. extraEnv still wins so probe 1 can force the no-API-key shape.
    { encoding: 'utf8', timeout: 120000, env: pingEnv });
  // A spawn error (e.g. ENOENT, ETIMEDOUT) sets r.error and leaves
  // status/stdout/stderr null — falling through to `exit ${r.status}` would
  // print the uninformative "exit null" for exactly the failure this module
  // exists to make legible (task #1768).
  if (r.error) {
    return { ok: false, reason: classifyAuthPingFailure(r), detail: String(r.error.message || r.error).slice(0, 300) };
  }
  if (r.status !== 0) {
    return {
      ok: false,
      reason: classifyAuthPingFailure(r),
      detail: pingFailureDetail(r),
      resultText: envelopeResult(r.stdout), // the CLI's own sentence, whatever stderr says (BRO-9199)
    };
  }
  // Positive validation, never a grep for the error string (it may get reworded):
  // require the envelope to actually contain the pong.
  try {
    const body = JSON.parse(r.stdout);
    if (body.is_error === false && /pong/i.test(String(body.result || ''))) return { ok: true, reason: AUTH_PING_REASONS.OK };
    return { ok: false, reason: isUsageCapMessage(body.result) ? AUTH_PING_REASONS.USAGE_CAP : AUTH_PING_REASONS.AUTH_REJECTED, detail: `ping returned no pong: ${String(body.result || r.stdout).slice(0, 200)}` };
  } catch {
    return { ok: false, reason: AUTH_PING_REASONS.AUTH_REJECTED, detail: `unparseable ping output: ${String(r.stdout || r.stderr).slice(0, 200)}` };
  }
}

// Pure decision, extracted for tests (CLAUDE.md rule 15): which auth mode
// should the pass use given the two probe outcomes and key availability?
function resolvePassAuth({ storedLoginOk, apiKeyPresent, apiKeyPingOk }) {
  if (storedLoginOk) return { mode: 'oauth' };
  if (apiKeyPresent && apiKeyPingOk) return { mode: 'api-key' };
  return { mode: 'fail' };
}

/**
 * Probe which auth mode a headless spawn can actually use, before spending a
 * real session attempt on a pass that's doomed to a silent "Not logged in".
 * @param {object} [opts]
 * @param {boolean} [opts.allowApiKeyFallback=true] set false to require OAuth only
 * @param {(msg:string)=>void} [opts.log] optional logger for the fallback notice
 * @returns {{ok:boolean, mode:'oauth'|'api-key'|'fail', detail?:string, reason?:string, storedReason?:string}}
 *   `reason` (only on ok:false) is 'spawn-starved'|'spawn-error'|'usage-cap'|'auth-rejected'
 *   (BRO-2971) — see classifyAuthPingFailure. `storedReason` (only on
 *   mode:'api-key') carries the stored-login probe's own reason through even
 *   on a successful fallback, so a caller can tell a real revoked stored
 *   login apart from a transient spawn-starved blip that happened to recover.
 */
function preflightAuth({ allowApiKeyFallback = true, log = () => {} } = {}) {
  // Probe 1: the real pass shape — API key cleared, stored login only.
  const stored = authPing({ ANTHROPIC_API_KEY: '' });
  // envForMode is the env override the caller MUST spread into the real spawn
  // so it reproduces the shape that was actually proven. Task #713 made this
  // load-bearing: before the fix a launchd pass had no API key at all, so
  // "oauth proven" and "oauth used" coincided by accident. Now that .env can
  // supply ANTHROPIC_API_KEY, strippedEnv() would restore it and a pass proven
  // on the subscription would silently bill pay-per-token instead (ship-check
  // finding, codex 2026-08-01). Empty string, not delete — that is the exact
  // shape authPing probed with.
  if (stored.ok) return { ok: true, mode: 'oauth', envForMode: { ANTHROPIC_API_KEY: '' } };
  // Must consult the SAME resolution the spawn uses, not process.env alone:
  // under launchd the key lives only in .env, and reading process.env here
  // reported "no ANTHROPIC_API_KEY in env" and failed the preflight closed
  // even once the spawn path could have used it (task #713).
  const apiKeyPresent = allowApiKeyFallback
    && Boolean(process.env.ANTHROPIC_API_KEY || resolveAuthEnv().ANTHROPIC_API_KEY);
  // Probe 2: only if a key exists — can the key path carry the pass?
  const keyed = apiKeyPresent
    ? authPing({})
    : { ok: false, reason: AUTH_PING_REASONS.AUTH_REJECTED, detail: allowApiKeyFallback ? 'no ANTHROPIC_API_KEY in env' : 'API fallback disabled' };
  const decision = resolvePassAuth({ storedLoginOk: false, apiKeyPresent, apiKeyPingOk: keyed.ok });
  if (decision.mode === 'api-key') {
    log(`preflight: stored login unreachable (${stored.detail.slice(0, 120)}) — falling back to ANTHROPIC_API_KEY (pay-per-token). Run \`claude setup-token\` + add CLAUDE_CODE_OAUTH_TOKEN to restore subscription billing.`);
    // storedReason (BRO-2971, adversarial-review finding): the stored-login
    // probe's classification survives even on a SUCCESSFUL fallback. Without
    // it, a transient spawn-starved blip on the stored-login probe (not an
    // actual revoked credential) still produced the billing-fallback alert's
    // "stored OAuth login failed" framing and its `claude auth logout/login`
    // repair hint — telling on-call to re-authenticate for a hiccup that
    // needed no action at all.
    return { ok: true, mode: 'api-key', envForMode: {}, storedDetail: stored.detail, storedReason: stored.reason };
  }
  const reason = worseAuthPingReason(stored.reason, keyed.reason);
  // storedReason (BRO-4141): the stored-login probe is the primary credential,
  // so a caller deciding "revoked vs machine busy" should key off it — the
  // merged `reason` prefers spawn-starved if EITHER probe timed out.
  return { ok: false, mode: 'fail', envForMode: {}, reason, storedReason: stored.reason, detail: `stored-login: ${stored.detail} | api-key: ${keyed.detail}` };
}

function parseEnvelope(raw) {
  try {
    const parsed = JSON.parse(raw);
    return {
      resultText: typeof parsed.result === 'string' ? parsed.result : '',
      sessionId: parsed.session_id || null,
      usage: parsed.usage || null,
      costUSD: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : null,
      parsed: true,
    };
  } catch {
    return { resultText: '', sessionId: null, usage: null, costUSD: null, parsed: false };
  }
}

// ── stream-json parsing (task #1184 S1) ─────────────────────────────────────
// `--output-format json` only prints its envelope on a CLEAN exit, so a
// timed-out session left an empty log, no session_id, and no cost — the
// 30 minutes of work was unresumable and invisible to the spend breaker
// (observed live: every digest-autofix timeout on 8/8-8/9). stream-json
// (requires --verbose with --print — CLI errors without it, verified against
// the real CLI 2026-08-10) emits JSONL events as the session runs: session_id
// arrives on the FIRST event (~350ms in), assistant events carry per-message
// usage, and the final `result` event matches the old envelope's fields.

// One parsed stream event, reduced to the fields this module consumes.
// Returns null for blank/corrupt lines (a SIGKILL can sever the last line
// mid-write — same skip-corrupt invariant as dispatch-ledger.readEntries).
function parseStreamLine(line) {
  const t = String(line || '').trim();
  if (!t) return null;
  let j;
  try { j = JSON.parse(t); } catch { return null; }
  const out = { type: j.type || null, sessionId: j.session_id || null, usage: null, result: null, taskStart: null, killedTaskId: null };
  // BRO-2741: background-task lifecycle rows. patch.status is NESTED:
  //   {"type":"system","subtype":"task_updated","task_id":"byh99e9v5","patch":{"status":"killed",...}}
  // Keyed on patch.status, never on the mere presence of a patch: the same
  // subtype carries ordinary transitions that must not be flagged.
  if (j.type === 'system' && j.subtype === 'task_started' && j.task_id) {
    out.taskStart = { id: j.task_id, description: typeof j.description === 'string' ? j.description : null, backgrounded: j.is_backgrounded === true };
  }
  if (j.type === 'system' && j.subtype === 'task_updated' && j.patch && j.patch.status === 'killed') {
    out.killedTaskId = j.task_id || j.uuid || 'unknown';
  }
  if (j.type === 'assistant' && j.message && j.message.usage) out.usage = j.message.usage;
  if (j.type === 'result') {
    out.result = {
      resultText: typeof j.result === 'string' ? j.result : '',
      sessionId: j.session_id || null,
      usage: j.usage || null,
      costUSD: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null,
    };
  } else if (j.type === undefined && typeof j.result === 'string' && j.session_id) {
    // Legacy `--output-format json` single-envelope shape: no `type` field,
    // the whole session in one JSON object. Still emitted by fake-claude test
    // binaries (and any CLI version speaking the old contract) — the
    // stream-json switch broke opening-night-monitor's runMonitorPass tests
    // with stage parse-error on main (P0, task #1231, 2026-08-10). Accept it
    // as a result event; empty resultText still routes to the EMPTY stage.
    out.result = {
      resultText: j.result,
      sessionId: j.session_id || null,
      usage: j.usage || null,
      costUSD: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : null,
    };
    out.sessionId = j.session_id || null;
  }
  return out;
}

// Running usage totals across assistant events — the only cost signal that
// survives a kill (the authoritative result-event totals never arrive).
// Preserves the nested cache_creation.{ephemeral_1h,ephemeral_5m}_input_tokens
// breakdown (BRO-3100) alongside the flat cache_creation_input_tokens sum, so
// estimateCostUSD can price the two cache-write durations separately.
function addUsage(total, usage) {
  // NOTE: cache_creation is deliberately NOT seeded here. estimateCostUSD
  // treats "usage.cache_creation is an object with a numeric ephemeral key"
  // as "the nested breakdown is present" — a pre-seeded all-zero object would
  // satisfy that check and silently zero out cache-write cost via 2*0+1.25*0
  // instead of falling back to the flat cache_creation_input_tokens*1.25 on
  // sessions whose events never carry the nested field (verified live: this
  // exact bug shipped in the first BRO-3100 commit and priced $500K flat
  // cache-creation tokens at $0.0015 instead of $9.38). Only add the key once
  // a real usage event supplies it, below.
  const t = total || { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  if (!usage) return t;
  for (const k of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
    if (typeof usage[k] === 'number') t[k] += usage[k];
  }
  if (usage.cache_creation && typeof usage.cache_creation === 'object') {
    if (!t.cache_creation) t.cache_creation = { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 };
    for (const k of ['ephemeral_1h_input_tokens', 'ephemeral_5m_input_tokens']) {
      if (typeof usage.cache_creation[k] === 'number') t.cache_creation[k] += usage.cache_creation[k];
    }
  }
  return t;
}

// Rough per-Mtok USD rates for killed-session cost ESTIMATES only — the
// result event's total_cost_usd is always preferred when the session ends
// cleanly. Deliberately coarse: the point is that the spend circuit breaker
// sees ~$2 instead of $0 for a killed session (Codex plan-review finding),
// not billing-grade accuracy. Unknown models estimate as sonnet.
const APPROX_MODEL_RATES_PER_MTOK = Object.freeze({
  // First match wins: generation rows sit above the historical family fallback.
  'opus-5-6': { in: 4, out: 20 },
  'opus-5-5': { in: 4, out: 20 },
  opus: { in: 15, out: 75 },
  sonnet: { in: 3, out: 15 },
  haiku: { in: 1, out: 5 },
});

// Cache-write multipliers by TTL: 1h writes bill at 2x base input, 5m writes
// at 1.25x. Real transcripts carry the split in usage.cache_creation and the
// 1h tokens dominate (measured 599:1 vs 5m in one transcript) — pricing them
// at the flat 1.25x understated cache-write cost ~38% (BRO-3100). Fall back
// to the flat cache_creation_input_tokens*1.25 when the nested breakdown is
// absent (older transcripts / envelopes that don't carry it).
function estimateCostUSD(usage, model) {
  if (!usage) return null;
  const modelId = model === 'opus' ? DISPATCH_OPUS : String(model || '');
  const key = Object.keys(APPROX_MODEL_RATES_PER_MTOK).find(k => modelId.includes(k)) || 'sonnet';
  const r = APPROX_MODEL_RATES_PER_MTOK[key];
  const cc = usage.cache_creation;
  const ephemeral1h = cc && typeof cc.ephemeral_1h_input_tokens === 'number' ? cc.ephemeral_1h_input_tokens : null;
  const ephemeral5m = cc && typeof cc.ephemeral_5m_input_tokens === 'number' ? cc.ephemeral_5m_input_tokens : null;
  const hasSplit = cc && typeof cc === 'object' && (ephemeral1h !== null || ephemeral5m !== null);
  const cacheWriteTok = hasSplit
    ? 2 * (ephemeral1h || 0) + 1.25 * (ephemeral5m || 0)
    : 1.25 * (usage.cache_creation_input_tokens || 0);
  const inTok = (usage.input_tokens || 0) + cacheWriteTok + 0.1 * (usage.cache_read_input_tokens || 0);
  const usd = (inTok * r.in + (usage.output_tokens || 0) * r.out) / 1e6;
  return Math.round(usd * 10000) / 10000;
}

/**
 * Run one headless Claude session.
 *
 * Task #1184 S1: runs `--output-format stream-json` (not `json`) so that
 * session_id, usage, and live progress survive a timeout kill. Three
 * consequences callers rely on:
 *  - `onSessionId` fires within ~1s of spawn — the caller can persist the
 *    session id BEFORE anything can kill the run, making resume possible.
 *  - Timeout is SIGTERM + `graceMs` grace, then SIGKILL. Either way the
 *    result carries sessionId + aggregated usage + an ESTIMATED costUSD
 *    (`costEstimated: true`) so killed sessions stop reading as $0.
 *  - `logFile` is appended INCREMENTALLY (one line per stream event), so a
 *    killed session's log shows what it was doing, not an empty file.
 *
 * @param {object} opts
 * @param {string} opts.prompt            prompt text (sent via stdin)
 * @param {string} opts.cwd               working directory (resume is cwd-scoped)
 * @param {string} [opts.model]           model slug; refused if it matches FORBIDDEN_MODEL_RE
 * @param {string} [opts.resumeSessionId] continue a prior session by id
 * @param {number} [opts.timeoutMs]       wall clock, default 30 min, SIGTERM+grace then SIGKILL
 * @param {number} [opts.graceMs]         SIGTERM→SIGKILL grace, default 60s
 * @param {number} [opts.maxBufferBytes]  retained stream tail cap, default 16 MB
 * @param {string} [opts.logFile]         stream events appended here live (created if absent)
 * @param {string} [opts.settingsPath]    optional --settings deny-list file
 * @param {object} [opts.env]             extra env merged over the stripped base
 * @param {(pid:number)=>void} [opts.onSpawn]      called with the child PID immediately
 * @param {(sessionId:string)=>void} [opts.onSessionId] called once, on the first event carrying one
 * @returns {Promise<{ok:boolean, stage:string|null, resultText:string, sessionId:string|null,
 *                    exitCode:number|null, exitSignal:string|null, pid:number|null, durationMs:number,
 *                    usage:object|null, costUSD:number|null, costEstimated:boolean,
 *                    errorDetail:string|null}>}
 * exitSignal (BRO-3053) is the POSIX signal name when the child was killed
 * ('SIGKILL' for an OS/jetsam kill), null otherwise. Node sets exactly one of
 * exitCode/exitSignal, so a signalled death always carries exitCode null.
 * Never rejects — failures come back as {ok:false, stage}.
 */
function runClaudeCli(opts) {
  const {
    prompt, cwd, model, resumeSessionId,
    timeoutMs = 30 * 60 * 1000,
    graceMs = 60 * 1000,
    maxBufferBytes = 16 * 1024 * 1024,
    logFile = null,
    settingsPath = null,
    env = {},
    onSpawn = null,
    onSessionId = null,
  } = opts;

  const started = Date.now();
  const done = (r) => ({
    ok: false, stage: null, resultText: '', sessionId: resumeSessionId || null,
    // exitSignal (BRO-3053) defaults alongside exitCode so every result has the
    // field present-and-null rather than sometimes-undefined — a consumer can
    // then test `r.exitSignal === 'SIGKILL'` without a truthiness dance.
    exitCode: null, exitSignal: null, memoryCap: null, pid: null, killedTasks: [], usage: null, costUSD: null, costEstimated: false, errorDetail: null,
    ...r, durationMs: Date.now() - started,
  });

  if (!prompt || !cwd) {
    return Promise.resolve(done({ stage: STAGES.ERROR, errorDetail: 'prompt and cwd are required' }));
  }
  if (model && FORBIDDEN_MODEL_RE.test(model)) {
    return Promise.resolve(done({ stage: STAGES.FORBIDDEN_MODEL, errorDetail: `refused model "${model}" for unattended run` }));
  }

  // stream-json REQUIRES --verbose under --print (CLI hard-errors without it).
  const args = ['--print', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'];
  if (model) args.push('--model', model);
  if (settingsPath) args.push('--settings', settingsPath);
  if (resumeSessionId) args.push('--resume', resumeSessionId);

  return new Promise((resolve) => {
    let child;
    // Resolve against the EFFECTIVE (post-merge) env, not bare process.env —
    // otherwise a caller's env.CLAUDE_BIN override (the documented operator
    // pin, and the test seam for substituting a fake binary) never takes
    // effect: resolveClaudeBin() would silently probe the real candidate
    // list instead (task #1780 — this exact gap invoking the real installed
    // `claude` under opening-night-monitor.test.mjs's fixtures).
    const spawnEnv = strippedEnv(env);
    try {
      child = spawn(resolveClaudeBin(spawnEnv), args, { cwd, env: spawnEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve(done({ stage: STAGES.ERROR, errorDetail: `spawn failed: ${e.message}` }));
    }

    const pid = child.pid || null;
    if (onSpawn && pid) { try { onSpawn(pid); } catch { /* caller's problem, not the job's */ } }

    // Incremental log: open once, append per event. A 2h session's stream can
    // run tens of MB — appending live (instead of buffering the whole stream
    // for one final write) is also what keeps memory bounded below.
    let logFd = null;
    if (logFile) {
      try {
        fs.mkdirSync(path.dirname(logFile), { recursive: true });
        logFd = fs.openSync(logFile, 'a');
        fs.writeSync(logFd, `\n===== ${new Date().toISOString()} spawn pid=${pid}${resumeSessionId ? ` resume=${resumeSessionId}` : ''} =====\n`);
      } catch { logFd = null; /* logging must never fail the job */ }
    }
    const logLine = (s) => { if (logFd !== null) { try { fs.writeSync(logFd, s + '\n'); } catch { /* ignore */ } } };

    child.stdout.setEncoding('utf8'); // multibyte chars must never split across chunks
    child.stderr.setEncoding('utf8');
    let lineBuf = '';
    let tail = '';           // last chunk of raw stream, for errorDetail only
    let stderr = '';
    let sessionId = resumeSessionId || null;
    let sessionNotified = false;
    let usageTotal = null;
    let resultEvent = null;
    // BRO-2741: background tasks the harness killed AFTER the result event
    // (teardown kills). Recorded only; ok/stage are never changed by this.
    const taskStarts = new Map();
    const killedTasks = new Map();
    let timedOut = false;
    let settled = false;
    let graceTimer = null;

    // BRO-8167: memory cap. Sample this child's process tree; 2 consecutive
    // over-cap samples => SIGTERM tree, SIGKILL survivors. Reported as
    // STAGES.ERROR plus a memoryCap field (never a new stage spelling, see
    // header) so retry/breaker classification is unchanged. Fails open when
    // ps is unavailable. Opt-in via opts.memoryCapGB.
    let memoryCapHit = null;
    let memStrikes = {};
    // Opt-in: only dispatched-job callers (bsc-runner.runJob) pass memoryCapGB;
    // monitors and dataset builders keep their old behaviour.
    const memCapGB = opts.memoryCapGB || null;
    const memSampler = (memCapGB && pid) ? setInterval(() => {
      if (settled || memoryCapHit) return;
      const rows = opts.sampleRows ? opts.sampleRows() : memCap.sampleJobRows([pid]); // BRO-8175: max(RSS, footprint)
      if (!rows) return;
      const r = memCap.evaluatePass({ jobs: [{ key: 'self', pid }], rows, prevStrikes: memStrikes, capGB: memCapGB });
      memStrikes = r.nextStrikes;
      if (r.kills.length) {
        memoryCapHit = { capGB: memCapGB, rssGB: Number(r.kills[0].memGB.toFixed(2)), reason: memCap.memoryCapReason(r.kills[0], memCapGB, (opts.describeTree || memCap.describeTree)(r.kills[0])) };
        logLine(`===== ${new Date().toISOString()} ${memoryCapHit.reason} — killing process tree =====`);
        memCap.killTree(r.kills[0].pids, { graceMs: Math.min(graceMs, memCap.KILL_GRACE_MS) }).catch(() => {});
      }
    }, opts.memorySampleMs || memCap.SAMPLE_INTERVAL_MS) : null;
    if (memSampler && memSampler.unref) memSampler.unref();

    const timer = setTimeout(() => {
      timedOut = true;
      // SIGTERM first: lets in-flight child processes (a git commit, a test
      // run) wind down. The session transcript is already on disk either way
      // — resume works after ANY kill — so the grace is short.
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      graceTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, graceMs);
    }, timeoutMs);

    const handleLine = (line) => {
      logLine(line);
      const ev = parseStreamLine(line);
      if (!ev) return;
      if (ev.sessionId) {
        // A resume gets a FRESH session id from the CLI — always track the
        // stream's own id, and notify exactly once, on the first event.
        sessionId = ev.sessionId;
        if (!sessionNotified && onSessionId) { try { onSessionId(sessionId); } catch { /* caller's problem */ } }
        sessionNotified = true;
      }
      if (ev.usage) usageTotal = addUsage(usageTotal, ev.usage);
      // One run can emit several result events (a background-task notification
      // starts a new turn). Only kills after the FINAL result are teardown
      // kills, so a new result discards any recorded before it.
      if (ev.result) { resultEvent = ev.result; killedTasks.clear(); }
      if (ev.taskStart) taskStarts.set(ev.taskStart.id, ev.taskStart);
      // A kill before any result is the worker's own cleanup, not abandonment.
      if (ev.killedTaskId && resultEvent && !killedTasks.has(ev.killedTaskId)) {
        const st = taskStarts.get(ev.killedTaskId);
        killedTasks.set(ev.killedTaskId, { id: ev.killedTaskId, description: st ? st.description : null, backgrounded: st ? st.backgrounded : false });
      }
    };

    child.stdout.on('data', (d) => {
      tail = (tail + d).slice(-8192);
      lineBuf += d;
      let idx;
      while ((idx = lineBuf.indexOf('\n')) !== -1) {
        handleLine(lineBuf.slice(0, idx));
        lineBuf = lineBuf.slice(idx + 1);
      }
      // A malformed stream with no newlines must not grow unboundedly.
      if (lineBuf.length > maxBufferBytes) lineBuf = lineBuf.slice(-1024);
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 64 * 1024) stderr += d;
    });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(graceTimer); if (memSampler) clearInterval(memSampler);
      if (logFd !== null) { try { fs.closeSync(logFd); } catch { /* ignore */ } }
      resolve(done({ stage: STAGES.ERROR, pid, errorDetail: `child error: ${e.message}` }));
    });
    // BRO-3053: `signal` was DROPPED here, and the log line below recorded only
    // exit=${code}. Node passes (code, signal) and sets exactly one of them —
    // a process killed by the OS yields code=null, signal='SIGKILL', which was
    // indistinguishable from any other non-zero exit once the argument was
    // discarded. Two headless jobs died ~90s after spawn on 2026-09-08 with
    // logs that simply stop mid-stream (no result event, no error), and the
    // pipeline could not say whether the kernel killed them, so a whole
    // root-cause theory got built on host memory gauges that turned out to
    // mean nothing (free pages sit near vm_page_free_target regardless of
    // available memory; swapusage `used` is a high-water mark macOS never
    // shrinks). Capturing the signal is what makes that question answerable at
    // all, which is why it ships before any admission control.
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearTimeout(graceTimer); if (memSampler) clearInterval(memSampler);
      if (lineBuf.trim()) handleLine(lineBuf); // last line may lack a newline
      if (logFd !== null) {
        try {
          fs.writeSync(logFd, `===== ${new Date().toISOString()} exit=${code}${signal ? ` signal=${signal}` : ''}${timedOut ? ' TIMEOUT' : ''} =====\n${stderr ? `--- stderr ---\n${stderr}\n` : ''}`);
          fs.closeSync(logFd);
        } catch { /* logging must never fail the job */ }
      }
      // Prefer the CLI's own total when a result event made it out before the
      // kill (a session can finish its turn and still get wall-clock-killed
      // during cleanup — observed live on the #810 fault-injection drill,
      // where the estimate path discarded a known-real total_cost_usd).
      const realCost = resultEvent && resultEvent.costUSD != null ? resultEvent.costUSD : null;
      const est = realCost != null ? null : estimateCostUSD(usageTotal, model);
      const cost = { costUSD: realCost != null ? realCost : est, costEstimated: realCost == null && est != null };
      if (memoryCapHit && !timedOut) {
        return resolve(done({
          stage: STAGES.ERROR, pid, exitCode: code, exitSignal: signal || null, sessionId,
          usage: usageTotal, ...cost, memoryCap: memoryCapHit,
          errorDetail: memoryCapHit.reason,
        }));
      }
      if (timedOut) {
        return resolve(done({
          stage: STAGES.TIMEOUT, pid, exitCode: code, exitSignal: signal || null, sessionId,
          usage: (resultEvent && resultEvent.usage) || usageTotal, ...cost,
          errorDetail: `killed at ${timeoutMs}ms (SIGTERM + ${graceMs}ms grace)${signal ? `, signal=${signal}` : ''}`,
        }));
      }
      if (code !== 0) {
        // BRO-3053: deliberately still STAGES.ERROR, not a new stage value.
        // classifyFailure and the CONTENT_STAGES/INFRA_STAGES sets switch on
        // these strings and this file's own header says not to invent
        // spellings, so a new one would silently fall out of both sets and
        // change retry/breaker behaviour. The signal rides as a FIELD instead,
        // and leads errorDetail so it is greppable in a log tail — an
        // OS-killed job otherwise reports the same empty `exit null` as any
        // other abrupt end.
        const killed = signal && !timedOut;
        return resolve(done({
          stage: STAGES.ERROR, pid, exitCode: code, exitSignal: signal || null, sessionId,
          usage: usageTotal, ...cost,
          // The CLI's own error sentence; errorDetail is a raw stream tail that can cut it off (BRO-9199).
          errorResultText: resultEvent ? resultEvent.resultText : null,
          errorDetail: killed
            ? `killed by ${signal} (exit ${code}) — ${(stderr || tail).slice(-400) || 'no stderr; stream ended mid-run'}`
            : ((stderr || tail).slice(-500) || `exit ${code}`),
        }));
      }
      // Every exit below carries `...cost` (code-review finding on the S1-S3
      // merge: PARSE and success omitted it — a PARSE exit hid its spend from
      // the breaker, and a result event lacking total_cost_usd shipped null
      // instead of the estimate).
      if (!resultEvent) {
        // Exit 0 with no result event: stream ended without the terminal
        // envelope — same trust-nothing stance as the old PARSE stage.
        return resolve(done({ stage: STAGES.PARSE, pid, exitCode: code, sessionId, usage: usageTotal, ...cost, errorDetail: tail.slice(-300) }));
      }
      if (!resultEvent.resultText.trim()) {
        // Auth-expiry / silent no-op class: valid envelope, nothing produced.
        return resolve(done({ stage: STAGES.EMPTY, pid, exitCode: code, sessionId: resultEvent.sessionId || sessionId, usage: resultEvent.usage || usageTotal, ...cost, errorDetail: 'result event parsed but result text is empty' }));
      }
      resolve(done({
        ok: true, stage: null, pid, exitCode: code,
        resultText: resultEvent.resultText, sessionId: resultEvent.sessionId || sessionId,
        usage: resultEvent.usage || usageTotal, ...cost,
        killedTasks: [...killedTasks.values()],
      }));
    });

    child.stdin.on('error', () => { /* EPIPE if child died instantly; close handler reports */ });
    child.stdin.end(prompt);
  });
}

module.exports = {
  runClaudeCli, parseEnvelope, strippedEnv, STAGES, FORBIDDEN_MODEL_RE,
  authPing, authPingArgs, AUTH_PING_SETTINGS, resolvePassAuth, preflightAuth, resolveAuthEnv, AUTH_KEYS,
  classifyAuthPingFailure, isUsageCapMessage, pingFailureDetail, AUTH_PING_REASONS, worseAuthPingReason,
  parseStreamLine, addUsage, estimateCostUSD, APPROX_MODEL_RATES_PER_MTOK,
  resolveClaudeBin, pathWithClaudeBinDir,
};
