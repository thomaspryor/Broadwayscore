'use strict';
// BRO-9566: read-only live look-ups for the Codex card runner.
//
// Codex runs with every key scrubbed from its shell (codex-runner.js scrubEnv), so a card whose
// last step is "check the live system" (a PostHog count, a Linear comment, a Sentry event's
// release, a failed CI run) came back BLOCKED. The runner now starts scripts/codex/lookup-server.js
// next to each `codex exec`, with the read keys in its env; Codex runs the keyless client
// (scripts/codex/lookup.js) and they talk through a request/response file queue in a per-exec
// temp dir outside the worktree (codex gets it via --add-dir).
//
// This module holds the pure parts: the verb table, argument validation, the HogQL guard,
// redaction, size caps and the transcript the Claude check reads. Fetching lives in the server.
//
// Threat model, stated plainly: this is a sanctioned, logged and privacy-filtered read path,
// not a wall. In the cloud lane Codex runs with danger-full-access as the runner's own uid, where
// the runner's env (which holds the keys) was already readable before this helper existed.
// Under workspace-write (GitHub lane, Mac) the server's keys stay outside the sandbox.

const MAX_OUTPUT_BYTES = 24 * 1024;       // what one call returns to Codex
const MAX_TRANSCRIPT_ENTRY = 3000;        // what one call keeps in the reviewer's evidence
const MAX_TRANSCRIPT_TOTAL = 15000;       // whole evidence block in the check prompt
const MAX_REQUEST_BYTES = 16 * 1024;
const CALL_CAPS = { total: 40, posthog: 15 };

const BRO = /^BRO-\d{1,6}$/;
const DIGITS = /^\d{1,20}$/;
const SMALL_INT = (max) => (v) => /^\d{1,4}$/.test(v) && Number(v) >= 1 && Number(v) <= max;
const SAFE_TEXT = (max) => (v) => typeof v === 'string' && v.length >= 1 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
const NAME = (max) => (v) => typeof v === 'string' && v.length >= 1 && v.length <= max && /^[\w .:/()+-]+$/.test(v);
const DATE = (v) => /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?Z)?$/.test(v) && !Number.isNaN(Date.parse(v));
const SQL_TEXT = (max) => (v) => typeof v === 'string' && v.length >= 1 && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v); // tabs and newlines allowed
const re = (r) => (v) => typeof v === 'string' && r.test(v);

// One table drives validation, the client's help text and the prompt section, so they cannot drift.
const VERBS = {
  'linear issue': { service: 'linear', positional: [re(BRO)], usage: 'linear issue BRO-123', about: 'title, state, labels, dates and description' },
  'linear comments': { service: 'linear', positional: [re(BRO)], flags: { limit: SMALL_INT(50) }, usage: 'linear comments BRO-123 [--limit 30]', about: 'newest comments, oldest first' },
  'linear search': { service: 'linear', positional: [], flags: { text: SAFE_TEXT(100), state: NAME(40), label: NAME(60), 'created-after': DATE, limit: SMALL_INT(50) }, usage: 'linear search [--text "owner ask"] [--state Todo] [--label codex] [--created-after 2026-12-07] [--limit 50]', about: 'matching cards (says when more exist, so a page is never read as a full count)' },
  'posthog sql': { service: 'posthog', positional: [SQL_TEXT(4000)], usage: 'posthog sql "SELECT count() FROM events WHERE event = \'biz_page_view\' AND timestamp > \'2026-12-11 21:27:00\'"', about: 'read-only HogQL; no person, email, IP or distinct_id fields; LIMIT 200 added when missing' },
  'sentry issue': { service: 'sentry', positional: [re(DIGITS)], usage: 'sentry issue 7799170551', about: 'status, counts, first/last seen, latest event release, top frames, tags' },
  'sentry events': { service: 'sentry', positional: [re(DIGITS)], flags: { limit: SMALL_INT(20) }, usage: 'sentry events 7799170551 [--limit 10]', about: 'recent events: time, release, message' },
  'sentry search': { service: 'sentry', positional: [SAFE_TEXT(200)], flags: { limit: SMALL_INT(25) }, usage: 'sentry search "is:unresolved UgcError" [--limit 10]', about: 'issues matching a Sentry search' },
  'gh runs': { service: 'github', positional: [], flags: { workflow: re(/^[\w.-]{1,80}\.ya?ml$/), status: re(/^(completed|success|failure|cancelled|in_progress|queued|skipped|timed_out)$/), branch: NAME(100), limit: SMALL_INT(30) }, usage: 'gh runs [--workflow land.yml] [--status failure] [--branch main] [--limit 20]', about: 'recent GitHub Actions runs in thomaspryor/Broadwayscore' },
  'gh run': { service: 'github', positional: [re(DIGITS)], usage: 'gh run 49346010323', about: 'one run: jobs, conclusions, failed steps' },
  'gh log': { service: 'github', positional: [re(DIGITS)], flags: { tail: SMALL_INT(400) }, usage: 'gh log <job_id> [--tail 200]', about: 'last lines of one job\'s log' },
};

/**
 * argv (the client's words after `lookup.js`) -> { ok, verb, positional, flags } | { ok:false, error }.
 * Never echoes argument values back: a bad request is named by position only.
 */
function parseRequest(argv) {
  if (!Array.isArray(argv) || argv.length < 2 || argv.length > 16 || !argv.every((a) => typeof a === 'string')) {
    return { ok: false, error: 'usage: lookup.js <service> <verb> [args] (run with no arguments for the list)' };
  }
  const verb = `${argv[0]} ${argv[1]}`;
  const spec = VERBS[verb];
  if (!spec) return { ok: false, error: `unknown look-up "${verb.slice(0, 40)}"; run lookup.js with no arguments for the list` };
  const positional = [];
  const flags = {};
  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const check = spec.flags && spec.flags[name];
      if (!check) return { ok: false, error: `${verb}: unknown flag --${name.slice(0, 30)}` };
      const v = rest[i + 1];
      if (v === undefined || !check(v)) return { ok: false, error: `${verb}: bad value for --${name}` };
      flags[name] = v;
      i += 1;
    } else {
      positional.push(a);
    }
  }
  if (positional.length !== spec.positional.length) return { ok: false, error: `${verb}: expected ${spec.positional.length} argument(s); usage: ${spec.usage}` };
  for (let i = 0; i < positional.length; i++) if (!spec.positional[i](positional[i])) return { ok: false, error: `${verb}: argument ${i + 1} is not valid; usage: ${spec.usage}` };
  return { ok: true, verb, service: spec.service, positional, flags };
}

// Reader privacy: nothing that names or locates a person reaches Codex (and so OpenAI).
const HOGQL_DENY = [
  [/\bperson\w*/i, 'person data'],
  [/distinct_id/i, 'distinct_id'],
  [/\$ip\b|\bip_address\b/i, 'IP addresses'],
  [/email/i, 'email addresses'],
  [/\$set(_once)?\b/i, 'person properties'],
  [/\$geoip_(latitude|longitude|postal_code)\b/i, 'precise location'],
  [/\b(session_replay_events|session_recording\w*|raw_\w+|cohort_people|groups)\b/i, 'a restricted table'],
  [/\b(url|s3|s3Cluster|remote|remoteSecure|file|mysql|postgresql|cluster)\s*\(/i, 'an external table function'],
  // Whole property bags, star selects and dynamic property names would get round the name checks above.
  [/\bproperties\b(?!\s*\.\s*[$\w])/i, 'whole property bags (name the property, e.g. properties.$pathname)'],
  [/(?<!count\s*\(\s*)\*/i, 'every column (SELECT *); name the columns'],
  [/\b(JSONExtract\w*|JSON_VALUE|JSON_QUERY|concat|getField|tupleElement)\s*\(/i, 'dynamically built field names'],
];

/** HogQL text -> { ok, query } (with a LIMIT) | { ok:false, error }. */
function guardHogQL(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'posthog sql: the query must be text' };
  // Comments are refused, not stripped: stripping cannot tell a comment from the same text in a string.
  if (/--|\/\*/.test(raw)) return { ok: false, error: 'posthog sql: no SQL comments' };
  const q = raw.replace(/\s+/g, ' ').trim();
  if (!q) return { ok: false, error: 'posthog sql: empty query' };
  if (q.length > 4000) return { ok: false, error: 'posthog sql: query over 4000 characters' };
  if (!/^(select|with)\b/i.test(q)) return { ok: false, error: 'posthog sql: only SELECT (or WITH ... SELECT) queries are allowed' };
  if (q.includes(';')) return { ok: false, error: 'posthog sql: one statement only (no ";")' };
  // Field checks read the query with its string literals blanked, so event names such as
  // 'email_captured' pass; a property read by a quoted name still trips the properties rule.
  const bare = q.replace(/'(?:[^'\\]|\\.)*'/g, "''");
  for (const [r, what] of HOGQL_DENY) if (r.test(bare)) return { ok: false, error: `posthog sql: queries may not read ${what}; ask for counts or event-level fields instead` };
  const m = q.match(/\blimit\s+(\d+)\s*(offset\s+\d+\s*)?$/i);
  if (m && Number(m[1]) > 500) return { ok: false, error: 'posthog sql: LIMIT may be at most 500' };
  return { ok: true, query: m ? q : `${q} LIMIT 200` };
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
const IPV6_RE = /\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi;

/** Secrets (by value and by shape, via redactSecrets) plus emails and IPs. */
function redactOutput(text, env, redactSecrets) {
  const s = typeof redactSecrets === 'function' ? redactSecrets(String(text || ''), env || {}) : String(text || '');
  return s.replace(EMAIL_RE, '[email]').replace(IPV4_RE, '[ip]').replace(IPV6_RE, '[ip]');
}

/** Cap to `max` bytes (UTF-8) with a note saying how much was cut. */
function capText(text, max = MAX_OUTPUT_BYTES) {
  const s = String(text || '');
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= max) return { text: s, truncated: false };
  const cut = buf.subarray(0, max).toString('utf8').replace(/\uFFFD$/, '');
  return { text: `${cut}\n... (truncated: ${buf.length - max} more bytes; narrow the query)`, truncated: true };
}

/** Per-exec call budget. Returns an error string when the call must be refused, else null. */
function overCap(counts, service, caps = CALL_CAPS) {
  if ((counts.total || 0) >= caps.total) return `look-up limit reached (${caps.total} per Codex run)`;
  if (service === 'posthog' && (counts.posthog || 0) >= caps.posthog) return `PostHog look-up limit reached (${caps.posthog} per Codex run)`;
  return null;
}

/** Which env vars a service needs; a missing one makes its verbs answer "unavailable here". */
const SERVICE_KEYS = {
  linear: ['LINEAR_API_KEY'],
  posthog: ['POSTHOG_PERSONAL_API_KEY'],
  sentry: ['SENTRY_AUTH_TOKEN', 'SENTRY_ORG'],
  github: ['GH_TOKEN|GITHUB_TOKEN'],
};
const SERVER_ENV_KEEP = ['PATH', 'HOME', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy', 'TMPDIR', 'TZ',
  'LINEAR_API_KEY', 'POSTHOG_PERSONAL_API_KEY', 'POSTHOG_PROJECT_ID', 'SENTRY_AUTH_TOKEN', 'SENTRY_ORG', 'SENTRY_PROJECT', 'GH_TOKEN', 'GITHUB_TOKEN'];

/** The server's env: the read keys and the plumbing fetch needs, nothing else. */
function serverEnv(env) {
  const out = {};
  for (const k of SERVER_ENV_KEEP) if (env[k] !== undefined) out[k] = env[k];
  return out;
}

function missingKeys(service, env) {
  return (SERVICE_KEYS[service] || []).filter((k) => !k.split('|').some((alt) => env[alt]));
}

/** The help text the client prints and the prompt embeds. */
function verbList() {
  return Object.values(VERBS).map((v) => `  node scripts/codex/lookup.js ${v.usage}\n      ${v.about}`).join('\n');
}

/**
 * Transcript lines (JSONL text) -> the evidence block for the Claude check, fenced as data.
 * Built from the server's own log, never from the queue Codex can write to.
 */
function transcriptForCheck(jsonlText, { maxEntry = MAX_TRANSCRIPT_ENTRY, maxTotal = MAX_TRANSCRIPT_TOTAL } = {}) {
  const entries = String(jsonlText || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (!entries.length) return { count: 0, text: '' };
  const parts = [];
  let used = 0;
  for (const e of entries) {
    const head = `#${e.n} ${e.ts} \`${e.call}\` -> ${e.ok ? 'ok' : `error: ${e.error}`} (${e.ms} ms)`;
    const body = e.ok ? capText(e.output || '', maxEntry).text : '';
    const block = body ? `${head}\n${body}` : head;
    if (used + block.length > maxTotal) { parts.push(`... ${entries.length - parts.length} more look-up(s) not shown (evidence cap)`); break; }
    parts.push(block);
    used += block.length;
  }
  return { count: entries.length, text: parts.join('\n\n') };
}

/** One summary line for the runner's card comment. */
function transcriptSummaryLine(jsonlText) {
  const entries = String(jsonlText || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (!entries.length) return '';
  const fails = entries.filter((e) => !e.ok).length;
  const calls = entries.slice(0, 8).map((e) => `\`${String(e.call).slice(0, 90)}\``).join(', ');
  return `Live look-ups: ${entries.length}${fails ? ` (${fails} refused or failed)` : ''}: ${calls}${entries.length > 8 ? ', ...' : ''}`;
}

/** A request as it appears in logs: verb plus validated args (args already passed the verb's checks). */
function callLabel(req) {
  const flags = Object.entries(req.flags || {}).map(([k, v]) => `--${k} ${JSON.stringify(v)}`);
  return [req.verb, ...(req.positional || []).map((p) => JSON.stringify(p)), ...flags].join(' ');
}

module.exports = {
  VERBS,
  CALL_CAPS,
  MAX_OUTPUT_BYTES,
  MAX_REQUEST_BYTES,
  parseRequest,
  guardHogQL,
  redactOutput,
  capText,
  overCap,
  serverEnv,
  missingKeys,
  verbList,
  transcriptForCheck,
  transcriptSummaryLine,
  callLabel,
};
