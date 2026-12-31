'use strict';
/**
 * BRO-9002: the prove-now gate. A Linear write that parks proof for later (a RECHECK-AFTER stamp dated after today)
 * must show this session tried to prove it now, or name the real block that stops it:
 *
 *   PROVE-NOW: `<command this session ran>` — <what it showed>
 *   PROVE-NOW-BLOCKED: <reason naming money/spend, a real email or send to people, the owner's device or login,
 *                       a classifier refusal, a missing key or access, or a third party>
 *   (NO-EXECUTE: <what> — <reason> counts the same as PROVE-NOW-BLOCKED)
 *   FIRST-REAL: YYYY-MM-DD   the first day the fix meets real use; the RECHECK date may be at most a day after it
 *
 * Owner rule (2026-12-08): "do as much as they can to get something fixed now rather than punting checks and tests
 * until later". Real cases: BRO-8902 parked a freeze proof to 2027-01-08 with press nights on 12-08..12-10; BRO-8909
 * parked lane evidence to 12-18 with lane nights on 12-09..12-11.
 *
 * Read at the two chokepoints every deferral passes: linear-session.js report (exit 10) and linear-brain.js update
 * (exit 10). Advisory by default (CLAUDE.md 19): warns and tags the comment with ADVISORY_MARKER. Block mode refuses
 * only kinds the session can fix in the same turn, and only inside a real session whose transcript it can read.
 *   PROVE_NOW_GATE_DISABLED=1      off
 *   PROVE_NOW_GATE_MODE=block|advisory   overrides PROVE_NOW_DEFAULT_MODE
 *   node scripts/lib/prove-now-gate.js --measure [--days=60]   replays Linear comments with a RECHECK stamp
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { RECHECK_AFTER_RE } = require('./recheck-stamp');

// Armed 2026-12-08 (BRO-9003) after --measure was hand-sampled four times and the false-positive classes were fixed.
const PROVE_NOW_DEFAULT_MODE = 'block';
const ADVISORY_MARKER = 'PROVE-NOW-GATE: advisory would-refuse';
const BLOCKABLE = new Set(['no-proof', 'unverified-proof', 'weak-block', 'late-recheck', 'quiet-wait']);
const quiet = require('./quiet-wait');
const DAY = 24 * 3600 * 1000;
const { splitUnquoted } = require('./shell-split-unquoted');

const STAMP_G = new RegExp(RECHECK_AFTER_RE.source, 'gi');
const PROVE_RE = /^[ \t*_-]*PROVE-NOW:[ \t]*(\S.*)$/gim;
const BLOCK_LINE_RE = /^[ \t*_-]*(?:PROVE-NOW-BLOCKED|NO-EXECUTE):[ \t]*(\S.*)$/gim;
const FIRST_REAL_LINE_RE = /^[ \t*_-]*FIRST-REAL:[ \t]*(\d{4}-\d{2}-\d{2})/im;
const FIRST_REAL_PROSE_RE = /\bfirst\s+(?:real|live|unattended)\b[^\n.]{0,80}?(\d{4}-\d{2}-\d{2})/gi;
const PRESS_NIGHT_RE = /\b(?:press|opening)[- ]nights?\b/i;
// A block reason must name one of these; "will do later" or "next session" names nothing.
const BLOCK_CATEGORY_RE = new RegExp([
  String.raw`\b(?:spend|spending|money|billing|paid\s+(?:api|calls?|vendor|plan|service)|credits?|budget|\$\d)`,
  String.raw`\b(?:real|live)\s+(?:e-?mails?|sends?|subscribers?|users?|people|readers?|customers?|posts?)\b`,
  String.raw`\b(?:broadcast|subscribers?|newsletter)\b`,
  String.raw`\be-?mails?\s+(?:to|real)\b`,
  String.raw`\bowner'?s?\s+(?:own\s+)?(?:device|mac|phone|iphone|hands|log[- ]?in|account|approval|decision)\b`,
  String.raw`\b(?:mac[- ]only|only on the mac|iphone|keychain|cookie)\b`,
  String.raw`\bclassifier\b|\bauto[- ]mode\b`,
  String.raw`\b(?:missing|no|without)\s+(?:the\s+|an?\s+)?(?:[\w-]+\s+)?(?:api\s+)?(?:keys?|tokens?|secrets?|access|credentials?)\b`,
  String.raw`\b(?:401|402|403|paywall)\b`,
  String.raw`\bthird[- ]party\b|\bapple\s+(?:review|approval)\b|\bapp store\b|\bcritics?\s+(?:publish|post|file|review)|\bembargo\b|\breviews?\s+(?:are\s+)?not\s+(?:yet\s+)?(?:published|out)\b`,
].join('|'), 'i');
// BRO-10359: a quiet-period wait of more than 3 days is refused below ('quiet-wait'); these phrases still excuse a shorter one.
// BRO-9003: a deferral that waits on a clock cannot be proven today: a quiet-period count ("needs 21 quiet days",
// "passes once 21 days pass"), a soak window ("168h with no new fire"), N days after landing, or the system's own next
// scheduled run. The phrase must name the clock; "later" or "next session" does not.
// A report that hands the check to a later session or worker is a punt, whatever clock it also names.
const HANDOFF_PUNT_RE = /\b(?:next|later|another|future)\s+(?:session|worker|agent|firing)\b|\bsomeone\s+(?:else\s+)?(?:will|should)\b/i;
const TIME_GATE_RE = new RegExp([
  String.raw`\bneeds?\s+\d+\s*(?:quiet\s+)?(?:days?|d)\b(?!\s+of\s+work)`,
  String.raw`\b(?:passes|clears|resolves)\s+(?:only\s+)?(?:once|after|when)\s+\d+\s*(?:quiet\s+)?(?:days?|hours?|h)\b`,
  String.raw`\b\d+\s*(?:days?|hours?|h)\s+(?:after|since)\s+(?:the\s+)?(?:land(?:ing|ed)?|fix|deploy|merge|opening)\b`,
  String.raw`\b\d+\s*(?:days?|hours?|h)\s+(?:with|of)\s+no\s+(?:new\s+)?(?:fire|case|miss|alert|recurrence)`,
  String.raw`\blast\s+case\s+\d+\s*d(?:ays?)?\s+ago,?\s+needs?\s+\d+\b`,
  String.raw`\bfails?\s+only\s+on\s+time\b`,
  String.raw`\b(?:next|following)\s+(?:(?!session|worker|firing|agent|time)[\w-]+\s+){0,3}?(?:runs?|cron|rebuild|snapshot|digest|refresh|sweep|polls?|poller|probe|pass|openings?|press\s+nights?)\b`,
  String.raw`\b(?:daily|nightly|weekly|hourly)\s+(?:[\w-]+\s+){0,2}?(?:runs?|cron|audit|snapshot|digest|poll(?:er)?|sweep)\b`,
  String.raw`\b(?:quiet|soak)\s+(?:window|period)\b|\bstays?\s+quiet\b|\bquiet\s+\d+\s*h\b|\bages?\s+out\b|\b\d+-day\s+window\b`,
  String.raw`\bclears?\s+only\s+(?:after|as|when|once)\b|\bonly\s+proves\s+itself\b`,
  String.raw`\bwaiting\s+on\s+the\s+(?:weekly|daily|nightly|next)\b|\b(?:\d{4}-)?\d{2}-\d{2}\s+(?:run|probe|cron)\b`,
  String.raw`\bpaused\s+on\s+(?:spend|money|budget)\b|\bowner-approved\s+spend\b`,
  String.raw`\bwaiting\s+on\s+the\s+(?:next\s+)?scheduled\b|\bonly\s+observable\s+on\s+the\s+next\b|\buntil\s+the\s+next\s+(?:opening|press\s+night|run)\b`,
  String.raw`\blater\s+(?:scheduled\s+)?runs?\b|\bscheduled\s+(?:scoring\s+)?cron\b`,
].join('|'), 'i');
// Exempt blocks pause-report-guard already recognises (one answer to "is this a real block"); 'wait' is the
// deferral itself, so it never exempts.
const EXEMPT_PAUSE_BLOCKS = new Set(['owner', 'access', 'mac', 'spend']);
// Commands that can never prove a fix: a Linear write (the report itself), a self-vouching line, static checks.
const LINEAR_WRITE_RE = /\blinear-(?:session|brain)\.js\b|\blinear-comment\b/;
const STATIC_SEG_RE = /^(?:node\s+(?:-e|--eval|-p|--print|--check|-c)\b|(?:npx\s+)?(?:tsc|eslint|prettier)\b|npm\s+run\s+(?:lint|typecheck)\b|echo\b|printf\b|true\b|:\s*$)/;

function dayStr(ms) { return new Date(ms).toISOString().slice(0, 10); }
function dayMs(str) { const t = Date.parse(`${str}T00:00:00Z`); return Number.isFinite(t) ? t : null; }
const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** Text without fenced code blocks: a quoted example of the syntax is not a record. */
function withoutFences(text) {
  return String(text || '').replace(/```[\s\S]*?(?:```|$)/g, '').replace(/~~~[\s\S]*?(?:~~~|$)/g, '');
}

/** Latest RECHECK-AFTER date in `text` that is after today (UTC), as YYYY-MM-DD, or null. */
function deferredUntil(text, nowMs) {
  const today = dayMs(dayStr(nowMs));
  let best = null;
  for (const m of String(text || '').matchAll(STAMP_G)) {
    const t = dayMs(m[1]);
    if (t != null && t > today && (best == null || t > best)) best = t;
  }
  return best == null ? null : dayStr(best);
}

/** The command a PROVE-NOW line names: its first backtick span, else the text before a dash/arrow separator. */
function citedCommand(body) {
  const b = String(body || '');
  const tick = /`([^`]+)`/.exec(b);
  if (tick) return norm(tick[1]);
  return norm(b.split(/\s+(?:—|–|--|->|=>)\s+/)[0]);
}

function firstRealDate(text) {
  const line = FIRST_REAL_LINE_RE.exec(text);
  if (line) return { date: line[1], source: 'line' };
  let best = null;
  for (const m of text.matchAll(FIRST_REAL_PROSE_RE)) if (!best || m[1] < best) best = m[1];
  return best ? { date: best, source: 'prose' } : null;
}

/** PURE (BRO-10359). Does the report name a real event or outside party it waits on: a PROVE-NOW-BLOCKED line with a real
 * block, or a FIRST-REAL date? Then the "quiet days" in it are not the reason for the wait. */
function namesRealBlock(body) {
  return FIRST_REAL_LINE_RE.test(body) || declaresBlock(body);
}
const declaresBlock = (body) => [...String(body).matchAll(BLOCK_LINE_RE)].some((m) => m[1].length >= 20 && BLOCK_CATEGORY_RE.test(m[1]));

/** PURE (BRO-8774). For a report whose own check is the quiet-day counter (quiet-wait.js isClockCheck) only a block it
 * declares counts: a wait on the owner or a PROVE-NOW-BLOCKED line. A passing "Mac logs", or a FIRST-REAL date that is just
 * the end of the count, is not one. */
const OWNER_YES_RE = /\bpaused\s+for\s+the\s+owner\b|\bowner['’]s\s+(?:visual\s+)?(?:yes|ok|approval|decision|go[- ]?ahead|sign[- ]?off|call|answer)\b/i;
function clockCheckBlocked(body) {
  return /\bDECISION NEEDED:/.test(body) || OWNER_YES_RE.test(body) || require('./cloud-worker-pick.js').namesOwnerHold(body) || declaresBlock(body);
}

/** True when `cmd` runs something that could prove a fix (not a look, a static check, an echo or a Linear write). */
function isProofCommand(cmd, runsSomething) {
  const c = String(cmd || '');
  if (!c.trim() || /PROVE-NOW(?:-BLOCKED)?:/.test(c) || LINEAR_WRITE_RE.test(c)) return false;
  if (!runsSomething(c)) return false;
  const segs = splitUnquoted(c.replace(/\n/g, ';')).map((s) => s.trim().replace(/^[({]\s*/, '').replace(/^(?:[A-Za-z_]\w*=\S*\s+)+/, '')).filter(Boolean);
  return segs.some((s) => runsSomething(s) && !STATIC_SEG_RE.test(s));
}

/** Does `cited` match a proof command this session really ran (non-error result)? The cited text must appear in
 * the real command (12+ chars), so a citation cannot add arguments that never ran. */
function matchSessionCommand(cited, sessionCommands, runsSomething) {
  const c = norm(cited);
  if (c.length < 12) return null;
  for (const s of sessionCommands || []) {
    if (!s || s.ok === false) continue;
    const n = norm(s.command);
    if (n.length < 12 || !isProofCommand(s.command, runsSomething)) continue;
    if (n.includes(c)) return s.command;
  }
  return null;
}

/**
 * Pure classifier.
 * @param {object} p
 * @param {string} p.text            what is being posted (comment body)
 * @param {string} [p.description]   the card description (kept for callers; exemptions read only the posted text)
 * @param {number} p.nowMs
 * @param {object[]|null} [p.shows]  data/shows.json entries, for the press-night calendar hint (null: skipped)
 * @param {{command:string, ok:boolean}[]|null} [p.sessionCommands]  this session's Bash commands; null = no transcript
 * @param {Function} p.runsSomething review-coverage.mjs runsSomething (injected: that module is ESM)
 * @returns {{deferral:string|null, flags:{kind:string, detail:string}[], wouldRefuse:boolean, blockable:boolean,
 *            proof:string|null, notes:string[]}}
 */
function classifyDeferral({ text, description = '', nowMs, shows = null, sessionCommands = null, runsSomething, env = process.env }) {
  const out = { deferral: null, flags: [], wouldRefuse: false, blockable: false, proof: null, notes: [] };
  const body = withoutFences(String(text || ''));
  out.deferral = deferredUntil(body, nowMs);
  if (!out.deferral) return out;

  // A. Proof attempt, or a named block.
  const proves = [...body.matchAll(PROVE_RE)].map((m) => m[1]);
  const blockLines = [...body.matchAll(BLOCK_LINE_RE)].map((m) => m[1]);
  const { namedPauseBlocks } = require('./pause-report-guard');
  // Posted text only, fences stripped: a quoted example, or a card description's old DECISION NEEDED, exempts nothing.
  const pauseBlocks = namedPauseBlocks(body, '').filter((b) => EXEMPT_PAUSE_BLOCKS.has(b));
  const strongBlock = blockLines.some((r) => r.length >= 20 && (BLOCK_CATEGORY_RE.test(r) || TIME_GATE_RE.test(r)));
  if (proves.length) {
    if (sessionCommands == null) {
      out.proof = citedCommand(proves[0]);
      out.notes.push('no session transcript here: PROVE-NOW accepted as written');
    } else {
      for (const p of proves) {
        const hit = matchSessionCommand(citedCommand(p), sessionCommands, runsSomething);
        if (hit) { out.proof = hit; break; }
      }
    }
  }
  const firstRealGiven = firstRealDate(body);
  // The deferral itself must be inside the clock: FIRST-REAL (line or prose) with the RECHECK at most a day after it
  // is the documented third way out (checked for lateness in B below); a named clock/schedule phrase is the fourth.
  const firstRealOk = !!firstRealGiven && dayMs(out.deferral) <= dayMs(firstRealGiven.date) + DAY;
  const timeGated = TIME_GATE_RE.test(body) && !HANDOFF_PUNT_RE.test(body);
  // Proof and block are judged independently: a failed drill plus a real named block still passes.
  if (out.proof) {
    // proven
  } else if (strongBlock) {
    out.notes.push('exempt: names a real block');
  } else if (firstRealOk) {
    out.notes.push(`exempt: FIRST-REAL ${firstRealGiven.date}`);
  } else if (timeGated && !blockLines.length) {
    out.notes.push('exempt: the check waits on a named clock or scheduled run');
  } else if (proves.length) {
    out.flags.push({ kind: 'unverified-proof', detail: `PROVE-NOW names "${citedCommand(proves[0]).slice(0, 80)}", which is not a command this session ran successfully (looks, static checks, echo and Linear writes do not count; the cited text must appear in the real command)` });
  } else if (blockLines.length) {
    out.flags.push({ kind: 'weak-block', detail: `the block line ("${blockLines[0].slice(0, 80)}") names no real block: spend, a real send to people, the owner's device or login, a classifier refusal, missing access, or a third party` });
  } else if (!pauseBlocks.length) {
    out.flags.push({ kind: 'no-proof', detail: `proof is parked until ${out.deferral} with no PROVE-NOW line and no named block` });
  } else {
    out.notes.push(`exempt: names a ${pauseBlocks.join('/')} block`);
  }

  // BRO-10359: waiting for days to pass proves nothing a replay cannot prove today, whatever else the report shows.
  const clock = quiet.isClockCheck(body);
  const realBlock = clock ? clockCheckBlocked(body) : pauseBlocks.length > 0 || namesRealBlock(body);
  if (!quiet.allowed(env) && !realBlock && quiet.isLongWait(dayMs(out.deferral), nowMs) && (clock || quiet.isQuietWaitText(body))) {
    out.flags.push({ kind: 'quiet-wait', detail: `parked until ${out.deferral} only to see that the problem stays away. ${quiet.CLOSE_TODAY}` });
  }

  // B. The recheck date may be at most a day after the first real use.
  const deferMs = dayMs(out.deferral);
  const first = firstRealDate(body);
  if (first && deferMs > dayMs(first.date) + DAY) {
    out.flags.push({ kind: 'late-recheck', detail: `RECHECK-AFTER ${out.deferral} is later than the first real use ${first.date} + 1 day` });
  }
  if (!first && shows && PRESS_NIGHT_RE.test(body)) {
    try {
      // Loaded by path, on purpose: press-night-clock reaches the scraper graph (cheerio, playwright, axios), and
      // linear-session.js is in the morning digest's require graph, which runs without npm ci
      // (tests/unit/morning-digest-action.test.mjs). Without those packages the require throws and the catch skips the hint.
      // build-deps: scripts/lib/press-night-clock.js
      const next = require(path.join(__dirname, 'press-night-clock.js')).nextPressNight(shows, nowMs, { scope: 'protect' });
      if (next && deferMs > dayMs(next.night) + DAY) {
        out.flags.push({ kind: 'late-recheck-calendar', detail: `the next protected press night is ${next.night} (${next.showId}), before RECHECK-AFTER ${out.deferral}; prove it then, or say why that night is not a real use with FIRST-REAL: YYYY-MM-DD` });
      }
    } catch (err) {
      out.notes.push(`press-night calendar skipped: ${String(err && err.message).slice(0, 80)}`);
    }
  }

  out.wouldRefuse = out.flags.length > 0;
  out.blockable = out.flags.some((f) => BLOCKABLE.has(f.kind)) && sessionCommands != null;
  return out;
}

/** This session's Bash commands from its transcript, or null when there is no readable session transcript. */
async function loadSessionCommands(env = process.env, home = os.homedir()) {
  const id = env.CLAUDE_CODE_SESSION_ID;
  if (!id || env.GITHUB_ACTIONS === 'true' || !/^[\w-]+$/.test(id)) return null;
  const projects = path.join(home, '.claude', 'projects');
  let file = null;
  try {
    for (const d of fs.readdirSync(projects)) {
      const f = path.join(projects, d, `${id}.jsonl`);
      if (fs.existsSync(f)) { file = f; break; }
    }
  } catch { return null; }
  if (!file) return null;
  const { walkTranscript } = await import('./transcript-scan.mjs');
  const events = walkTranscript(file);
  const results = new Map();
  for (const e of events) if (e.kind === 'tool_result') results.set(e.tool_use_id, e);
  const cmds = [];
  for (const e of events) {
    if (e.kind !== 'assistant_tool_use' || e.name !== 'Bash' || !e.input || typeof e.input.command !== 'string') continue;
    const r = results.get(e.id);
    cmds.push({ command: e.input.command, ok: !!r && !r.isError });
  }
  return cmds;
}

function loadShows(cwd = process.cwd()) {
  // A worktree has no private data/; its main checkout does.
  const roots = [cwd, path.join(__dirname, '..', '..')].flatMap((r) => {
    const i = r.indexOf(`${path.sep}.claude${path.sep}worktrees${path.sep}`);
    return i > 0 ? [r, r.slice(0, i)] : [r];
  });
  for (const p of roots.map((r) => path.join(r, 'data', 'shows.json'))) {
    try {
      const s = JSON.parse(fs.readFileSync(p, 'utf8'));
      return Array.isArray(s) ? s : (s && s.shows) || null;
    } catch { /* next */ }
  }
  return null;
}

function gateMode(env = process.env) {
  if (env.PROVE_NOW_GATE_DISABLED === '1') return 'off';
  const m = env.PROVE_NOW_GATE_MODE;
  return m === 'block' || m === 'advisory' ? m : PROVE_NOW_DEFAULT_MODE;
}

const HOW_TO = [
  'Prove it now if you can: a dry run, a --now replay, a rehearsal run, a --send-to test address (never a real send or spend).',
  'Then add one of these lines to what you post:',
  '  PROVE-NOW: `<the command you ran this session>` — <what it showed>',
  '  PROVE-NOW-BLOCKED: <why it cannot be proven now: spend, a real send to people, the owner\'s device or login, a classifier refusal, missing access, a third party>',
  '  FIRST-REAL: YYYY-MM-DD   (the first real use; RECHECK-AFTER may be at most one day after it)',
  'A check that needs the next scheduled run also passes if the report names that run.',
  `A live fix is never parked to see whether the problem stays away (more than ${quiet.SHORT_WAIT_DAYS} days of "quiet days"). ${quiet.CLOSE_TODAY}`,
].join('\n');

/**
 * The CLI adapter both chokepoints call. Never throws: a gate failure degrades to a warning.
 * @returns {Promise<{refuse:boolean, marker:string|null, result:object|null}>}
 */
async function checkDeferral({ text, description = '', label = '', env = process.env, nowMs = Date.now(), deps = {} }) {
  const mode = gateMode(env);
  if (mode === 'off') return { refuse: false, marker: null, result: null };
  try {
    if (!deferredUntil(withoutFences(text), nowMs)) return { refuse: false, marker: null, result: null };
    const { runsSomething } = deps.runsSomething ? deps : await import('./review-coverage.mjs');
    const sessionCommands = deps.sessionCommands !== undefined ? deps.sessionCommands : await loadSessionCommands(env);
    const shows = deps.shows !== undefined ? deps.shows : loadShows();
    const result = classifyDeferral({ text, description, nowMs, shows, sessionCommands, runsSomething, env });
    if (!result.wouldRefuse) return { refuse: false, marker: null, result };
    const kinds = [...new Set(result.flags.map((f) => f.kind))];
    const lines = result.flags.map((f) => `  - ${f.kind}: ${f.detail}`).join('\n');
    if (mode === 'block' && result.blockable) {
      console.error(`\n❌ REFUSED (prove-now) ${label}: nothing was posted.\n${lines}\n\n${HOW_TO}\nOff switch (logged on the card by its absence): PROVE_NOW_GATE_DISABLED=1.\n`);
      return { refuse: true, marker: null, result };
    }
    console.error(`\n⚠️  prove-now (advisory) ${label}:\n${lines}\n\n${HOW_TO}\n`);
    return { refuse: false, marker: `${ADVISORY_MARKER} (${kinds.join(', ')})`, result };
  } catch (err) {
    console.error(`⚠️  prove-now gate skipped: ${String(err && err.message).slice(0, 160)}`);
    return { refuse: false, marker: null, result: null };
  }
}

async function measure(days) {
  const linear = require('./linear-client.js');
  const { runsSomething } = await import('./review-coverage.mjs');
  const shows = loadShows();
  const sinceIso = new Date(Date.now() - days * DAY).toISOString();
  const rows = await linear.listRecentCommentsContaining({ sinceIso, text: 'RECHECK-AFTER', max: 5000 });
  const seen = new Set();
  const counts = {};
  const flagged = [];
  let deferrals = 0;
  let exempt = 0;
  let marker = 0;
  for (const c of rows) {
    const key = `${c.issue && c.issue.identifier}|${c.createdAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if ((c.body || '').includes(ADVISORY_MARKER)) marker += 1;
    const r = classifyDeferral({ text: c.body, nowMs: Date.parse(c.createdAt), shows, sessionCommands: null, runsSomething });
    if (!r.deferral) continue;
    deferrals += 1;
    if (r.notes.some((n) => n.startsWith('exempt'))) exempt += 1;
    if (!r.wouldRefuse) continue;
    for (const f of r.flags) counts[f.kind] = (counts[f.kind] || 0) + 1;
    flagged.push({ issue: c.issue && c.issue.identifier, at: c.createdAt, kinds: r.flags.map((f) => f.kind).join(','), until: r.deferral });
  }
  console.log(`Comments with RECHECK-AFTER in the last ${days} days: ${seen.size} (fetched ${rows.length}, cap 5000)`);
  console.log(`Deferrals (stamp dated after the comment's day): ${deferrals}; exempt by a named block: ${exempt}; already tagged advisory: ${marker}`);
  console.log(`Would flag: ${flagged.length} (${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'})`);
  for (const f of flagged) console.log(`  ${f.issue} ${f.at.slice(0, 16)}Z until ${f.until}  ${f.kinds}`);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (!args.includes('--measure')) {
    console.error('Usage: node scripts/lib/prove-now-gate.js --measure [--days=60]');
    process.exit(2);
  }
  const daysArg = args.find((a) => a.startsWith('--days='));
  measure(daysArg ? Number(daysArg.slice(7)) || 60 : 60).catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = {
  namesRealBlock, clockCheckBlocked,
  classifyDeferral, checkDeferral, loadSessionCommands, deferredUntil, citedCommand, isProofCommand, gateMode,
  ADVISORY_MARKER, PROVE_NOW_DEFAULT_MODE, BLOCKABLE,
};
