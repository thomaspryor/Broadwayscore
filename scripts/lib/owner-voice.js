'use strict';
/**
 * BRO-9032: capture what the owner types to Claude, label it, keep verbatim text PRIVATE.
 * PURE helpers (no network). Callers: scripts/owner-voice-capture.js (UserPromptSubmit hook), owner-voice-sink.js,
 * owner-voice-themes.js. Verbatim text lives only in the private repo thomaspryor/broadway-scorecard-data
 * (owner-voice/YYYY-MM.jsonl) and in a container-local spool; the public repo gets labels + counts, never text.
 */
const OC = require('./owner-corrections.js');

const LABELS = ['correction', 'repeat-ask', 'frustration', 'redirect', 'approval', 'status-question', 'other'];

// A prompt that starts like this is a dispatch/brief written by a session or a harness, not the owner.
const WORKER_BRIEF = /^\s*(Card: BRO-\d+|BUDGET:|REPORT-BACK|You are a worker|CLOUD-WORKER)/i;
// A brief also announces itself anywhere in the text, or is simply far longer than anything typed by hand.
const BRIEF_MARKERS = /\bREPORT-BACK\b|\bBUDGET: \d+h\b|claim it first: `node scripts\/linear-session/i;
const BRIEF_MAX_LEN = 2500;

/** True when a first prompt is a dispatch brief or harness notice (so the session has no human). PURE. */
function looksLikeBrief(prompt) {
  const raw = String(prompt || '').trim();
  if (!raw) return false;
  if (/^\[SYSTEM NOTIFICATION|^<task-notification|^<system-reminder>/i.test(raw) && !OC.ownerText(raw)) return true;
  const t = OC.ownerText(raw) || raw;
  // An envelope says nothing about whether the session has a human: the owner may write in the next one.
  if (/^<(wake|agent-message|cross-session-message|teammate-message|relay)\b/i.test(t)) return false;
  return WORKER_BRIEF.test(t) || BRIEF_MARKERS.test(t) || t.length > BRIEF_MAX_LEN;
}

// Text a harness, another agent or the session itself wrote (BRO-9032 first review: half the captured rows were this).
const MACHINE_START = /^\s*(<(agent-message|cross-session-message|teammate-message|relay)\b|New board-workers firing|Permission granted for this exact command only|\[Latest talk,|Continue (BRO-\d+( [\w ]{1,30})?:|board-workers (BRO|section)|(?!the\b)[\w-]+ handover ?[:(])|Check BRO-\d+ (headless job|land\d* \()|Hourly BRO-\d+ watch \()/i;
// Self-written wake-ups and handovers point at agent scratch files; nobody types these by hand.
const MACHINE_PATHS = /\/private\/tmp\/claude-|\/tmp\/claude-\d|~\/\.broadwayscore-state\//;
const MACHINE_ANYWHERE = /\(bg task \w+|\bheadless job verdict\b|\bYou OWN end-to-end delivery\b|^Check\b.{0,80}\brun \d{9,}\b|^Check whether commit [0-9a-f]{7,40} landed on origin/i;

/**
 * Owner's own words inside a prompt, or '' when a machine wrote it. A project-chat <wake> envelope is unwrapped to the
 * verified owner's (from="human" trust="principal") triggering message. PURE.
 */
function humanWords(text) {
  let t = String(text || '').trim();
  if (/^<wake\b/i.test(t)) {
    t = [...t.slice(-20000).matchAll(/<message\b((?:[^>"]|"[^"]*")*)>([\s\S]*?)<\/message>/gi)]
      .filter(([, a]) => /\btrigger="true"/.test(a) && /\bfrom="human"/.test(a) && /\btrust="principal"/.test(a))
      .map((m) => m[2].trim()).join('\n')
      .replace(/&#39;/g, "'").replace(/&#34;|&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
  }
  return !t || MACHINE_START.test(t) || MACHINE_ANYWHERE.test(t) || (t.length < 600 && MACHINE_PATHS.test(t)) ? '' : t;
}

/**
 * Saved rows -> only the owner's rows, for rows captured before the filter above existed. The first row of a
 * scheduled (remote_trigger) session is the routine's own prompt; later ones may be the owner replying. v2 rows were
 * captured after the hook began skipping that prompt, so their first row counts. PURE.
 */
function ownerRows(rows) {
  const first = new Map();
  for (const r of rows) if (r.surface === 'remote_trigger' && !(r.v >= 2) && !(first.get(r.sessionId) <= r.at)) first.set(r.sessionId, r.at);
  return rows.filter((r) => !(r.surface === 'remote_trigger' && !(r.v >= 2) && first.get(r.sessionId) === r.at))
    .map((r) => ({ ...r, text: humanWords(r.text) })).filter((r) => r.text);
}

/**
 * UserPromptSubmit payload -> private capture row, or null when this is not a real owner message.
 * env.CLAUDE_CODE_ENTRYPOINT/BSC_WORKER mark non-human sessions when the launcher sets them.
 */
function captureTurn(payload, { env = process.env, now = new Date() } = {}) {
  if (!payload || typeof payload !== 'object') return null;
  if (env.BSC_WORKER === '1' || env.OWNER_VOICE_DISABLED === '1') return null;
  const text = humanWords(OC.ownerText(typeof payload.prompt === 'string' ? payload.prompt : ''));
  if (!text) return null;
  if (WORKER_BRIEF.test(text) || BRIEF_MARKERS.test(text) || text.length > BRIEF_MAX_LEN) return null;
  if (!payload.session_id) return null;
  return {
    v: 2,
    sessionId: String(payload.session_id),
    at: now.toISOString(),
    surface: env.CLAUDE_CODE_ENTRYPOINT || 'unknown',
    text: text.slice(0, 4000),
  };
}

/** Keyword pre-label (cheap fallback when no LLM label is available). PURE. */
function keywordLabel(text) {
  const th = OC.classify(text);
  if (th) return 'correction';
  const t = String(text || '').trim();
  if (/^(yes|yep|ok(ay)?|approved?|ship it|go ahead|do it|sounds good|looks good|lgtm)\b/i.test(t)) return 'approval';
  if (/\b(where (is|are)|what'?s the status|is (it|this) (done|live|deployed)|did (it|that) (land|deploy|finish))\b/i.test(t)) return 'status-question';
  if (/\b(again|still|why (do|did|is|are) (you|we|it)|i (already|keep)|how many times)\b/i.test(t)) return 'repeat-ask';
  return 'other';
}

// The ONLY keys a public ledger row may carry. Anything else (text, quote, excerpt, prompt, message) fails the guard.
const PUBLIC_KEYS = ['v', 'sessionId', 'at', 'label', 'theme', 'surface', 'len'];
const FORBIDDEN_PUBLIC = /^(text|quote|quotes|excerpt|prompt|message|body|content|examples?|verbatim)$/i;

/** Labeled private row -> row safe for the public repo (no text). PURE. */
function toPublicRow(row) {
  const out = {};
  for (const k of PUBLIC_KEYS) if (k in row) out[k] = row[k];
  out.len = typeof row.text === 'string' ? row.text.length : (row.len || 0);
  // Free-form (model-written) themes can echo private words; the public row only carries a theme from the closed list.
  if (out.theme != null && !publicThemes().has(out.theme)) out.theme = 'other-theme';
  if (out.label != null && !LABELS.includes(out.label)) out.label = 'other';
  return out;
}

const EXTRA_PUBLIC_THEMES = ['other-theme', 'claimed-done-untested', 'wrong-device-assumption', 'too-much-jargon', 'repeat-ask', 'status-question', 'scope-drift', 'approval'];
function publicThemes() { return new Set([...OC.THEMES.map((t) => t[0]), ...EXTRA_PUBLIC_THEMES]); }

/** Throws when a public ledger row carries any verbatim-text field or a key outside the allowlist. PURE. */
function assertPublicRow(row) {
  for (const k of Object.keys(row)) {
    if (FORBIDDEN_PUBLIC.test(k)) throw new Error(`public owner-voice row carries forbidden field "${k}"`);
    if (!PUBLIC_KEYS.includes(k)) throw new Error(`public owner-voice row carries unknown field "${k}"`);
  }
  if (row.theme != null && !publicThemes().has(row.theme)) throw new Error('public owner-voice row carries a theme outside the closed list');
  if (row.label != null && !LABELS.includes(row.label)) throw new Error('public owner-voice row carries a label outside the closed list');
  return true;
}

/** Weekly theme counts: rows [{at,label,theme}] -> {label:{n}, themes:{theme:n}} for [fromMs,toMs). PURE. */
function weekCounts(rows, fromMs, toMs) {
  const out = { total: 0, labels: {}, themes: {} };
  for (const r of rows) {
    const t = Date.parse(r.at);
    if (!(t >= fromMs && t < toMs)) continue;
    out.total++;
    out.labels[r.label] = (out.labels[r.label] || 0) + 1;
    if (r.theme) out.themes[r.theme] = (out.themes[r.theme] || 0) + 1;
  }
  return out;
}

/** Rank themes this week vs the mean of the prior 4 weeks. PURE. -> [{theme, week, prior4Avg, delta}] */
function rankThemes(rows, nowMs) {
  const W = 7 * 864e5;
  const cur = weekCounts(rows, nowMs - W, nowMs).themes;
  const prior = [1, 2, 3, 4].map((i) => weekCounts(rows, nowMs - (i + 1) * W, nowMs - i * W).themes);
  const names = new Set([...Object.keys(cur), ...prior.flatMap((p) => Object.keys(p))]);
  return [...names].map((theme) => {
    const prior4Avg = prior.reduce((s, p) => s + (p[theme] || 0), 0) / 4;
    const week = cur[theme] || 0;
    return { theme, week, prior4Avg: +prior4Avg.toFixed(2), delta: +(week - prior4Avg).toFixed(2) };
  }).sort((a, b) => b.week - a.week || b.prior4Avg - a.prior4Avg);
}

/** True when a theme "dropped": this week's count is below the prior-4-week average by `minDrop` fraction. PURE. */
function themeDropped(rank, minDrop = 0.25) {
  if (!rank || rank.prior4Avg <= 0) return false;
  return rank.week <= rank.prior4Avg * (1 - minDrop);
}

module.exports = { looksLikeBrief, humanWords, ownerRows, LABELS, captureTurn, keywordLabel, toPublicRow, assertPublicRow, weekCounts, rankThemes, themeDropped, PUBLIC_KEYS };
