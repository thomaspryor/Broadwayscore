#!/usr/bin/env node

/**
 * Task #1074. Structural scan for submitter PII (name/email) leaking into
 * JSON files committed to the PUBLIC thomaspryor/Broadwayscore repo.
 *
 * The rule "never store submitter name/email; cap free text" existed only as
 * a prose comment in scripts/lib/feedback-request-ledger.js:54-60 until a
 * session violated it in a fresh code path: notify-feedback-outcomes.js's
 * buildAlert() put submitter name + email + an uncapped message into a
 * routeAlert() description, and that description gets queued into
 * data/audit/alert-digest-queue.json — a file 12 workflows commit to this
 * repo. Caught by an adversarial reviewer pre-merge, not by any lint.
 *
 * Two independent checks, because the #1064 bug shape (an email address
 * baked into a free-text "description" field, not a field literally named
 * "email") would NOT be caught by a key-name check alone:
 *   1. EMAIL_RE — any string value anywhere in the tree that looks like an
 *      email address.
 *   2. PII key names — a key literally named like a submitter field
 *      (submitterEmail, requesterName, submitter_email, ...), or a bare
 *      name/email key nested one level under a submitter/requester/
 *      reporter/contributor object.
 * Deliberately does NOT flag bare "name"/"email"/"from" keys everywhere —
 * those are legitimate all over data/audit/*.json (critic names, outlet
 * names, slug-migration "from" fields in slug-misroute-audit.json) and
 * flagging every one would make this an unmaintainable-noise gate instead
 * of a real one.
 */

'use strict';

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

// A local part that SAYS it has been redacted is not a submitter's address.
// The case that forced this (BRO-2741 sweep, 2026-09-02): an audit row quoted
// a Linear issue whose body contained the credential-in-URL form
// `https://gho_REDACTED@github.com/owner/repo.git`. EMAIL_RE matches
// `gho_REDACTED@github.com`, so a card ABOUT not leaking a token was itself
// flagged as leaking an email, and it took the public repo's CI red.
//
// ANCHORED, and the anchoring is the whole safety argument. An unanchored
// /redacted/i substring test suppressed `notredacted@gmail.com`,
// `unredacted@gmail.com` and `REDACTED-jane.doe@nytimes.com` — all registerable
// real addresses — in exactly the free-text shape this lint was built for
// (#1064: an address baked into a `description` field). Caught in review; do
// not loosen this back to a substring test.
//
// The local part must BE "redacted" or end in "_redacted": gho_REDACTED,
// ghp_REDACTED, token_Redacted, redacted. Underscore only, deliberately —
// allowing `.` or `-` as the separator still suppressed
// `tom.pryor.redacted@gmail.com`, which is a perfectly registerable address.
// GitHub's token prefixes (gho_, ghp_, github_pat_) all use underscore, so
// nothing real is lost by refusing the other two separators.
//
// Masked forms like `****@example.com` deliberately have NO rule here: the
// local part of EMAIL_RE is [A-Za-z0-9._%+-]+, which excludes `*`, so those
// never matched and never needed excusing. A carve-out for them would have
// been dead code that read as protection.
const REDACTED_LOCAL_RE = /(?:^|_)redacted$/i;
const EMAIL_RE_G = new RegExp(EMAIL_RE.source, 'g');

// Scraping-vendor support addresses quoted verbatim in upstream error bodies
// ("...feel free to email us at info@scrapingdog.com", BRO-5691). The vendor's
// own mailbox, not a submitter. EXACT domain match only (after the '@'), so
// `jane@scrapingdog.com.evil.net` or `jane@mail.scrapingdog.com` still flag.
const VENDOR_DOMAINS = new Set(['scrapingdog.com']);

// Public organisation mailboxes quoted in our own alert/commit text (BRO-9663:
// the gap-recovery "archive blocked" alert named info@archive.org, and the
// fix's own commit subject repeated it into landed-change-proof.jsonl). EXACT
// whole-address match, so jane@archive.org still flags. Why not just redact the
// row: these ledgers are merge=union jsonl, and the Mac's preserved local copy
// re-appended the unredacted row on the next nightly push (2026-12-21), so a
// data-level redaction of a non-PII org address cannot hold.
// Add an address here ONLY if it is a public organisation contact mailbox quoted
// in our own text, never a person's address.
const ORG_MAILBOXES = new Set(['info@archive.org']);

/** True when a matched address is a placeholder, a known vendor mailbox or a public org mailbox. */
function isNonSubmitterAddress(addr) {
  const i = addr.lastIndexOf('@');
  return REDACTED_LOCAL_RE.test(addr.slice(0, i))
    || VENDOR_DOMAINS.has(addr.slice(i + 1).toLowerCase())
    || ORG_MAILBOXES.has(addr.toLowerCase());
}

/**
 * The first REAL (non-placeholder) address in `value`, or null when every
 * EMAIL_RE hit is a redaction placeholder.
 *
 * Scans EVERY match, not just the first. An earlier single-match version was
 * caught by its own test: "ref gho_REDACTED@github.com and contact
 * entrant@gmail.com" looked redacted because the placeholder happened to come
 * first, which would have suppressed a genuine address sitting right after it.
 *
 * Walks the '@' characters and judges each one inside a BOUNDED window, rather
 * than running the regex over the whole string. Two defects forced this shape,
 * both found by adversarial review of the previous versions:
 *
 * 1. ReDoS. EMAIL_RE's `[A-Za-z0-9.-]+\.[A-Za-z]{2,}` backtracks
 *    catastrophically on long punctuation runs. The original code escaped it
 *    only by short-circuiting on the first match; scanning every match
 *    re-exposed it. A whitespace-tokenising attempt looked fixed but only
 *    helped when the junk was whitespace-SEPARATED — concatenated into the
 *    same token, `'redacted@ex.com' + 'a.-%+_'.repeat(30000)` still measured
 *    14,715 ms (0 ms before the change), and the test written to guard it used
 *    a space, so it passed at 0 ms and could not catch it. Capping each window
 *    at RFC lengths (64-char local, 255-char domain) bounds the regex's reach
 *    structurally, whatever the input looks like.
 *
 * 2. A placeholder could swallow a real address behind it. Advancing past a
 *    rejected match skipped any address beginning inside its span:
 *    `x_redacted@github.com.jane@gmail.com` returned NO findings while the
 *    pre-change code flagged it. Judging each '@' on its own, and resuming at
 *    `m.index + 1` while still short of the target '@', finds the later
 *    address. Resuming that way only INSIDE the window is what keeps it cheap.
 *
 * A match is only judged when its '@' is the one being examined, so a
 * sub-match of a rejected placeholder (`EDACTED@github.com` inside
 * `gho_REDACTED@github.com`) can never be mistaken for a real address.
 */
const MAX_LOCAL_PART = 64;   // RFC 5321 §4.5.3.1.1
const MAX_DOMAIN_PART = 255; // RFC 1035 §2.3.4

/**
 * Judge the single '@' at absolute index `at`, looking `domainSpan` chars past
 * it. Returns the real address, the string 'placeholder', or null (no match).
 */
function judgeAt(s, at, domainSpan) {
  const start = Math.max(0, at - MAX_LOCAL_PART);
  const win = s.slice(start, Math.min(s.length, at + 1 + domainSpan));
  const atInWin = at - start;
  EMAIL_RE_G.lastIndex = 0;
  let m;
  while ((m = EMAIL_RE_G.exec(win)) !== null) {
    const atPos = m.index + m[0].indexOf('@');
    if (atPos > atInWin) break;            // this '@' is not part of any match
    if (atPos === atInWin) {
      return isNonSubmitterAddress(m[0]) ? 'placeholder' : m[0];
    }
    EMAIL_RE_G.lastIndex = m.index + 1;    // overlapping candidate may follow
  }
  return null;
}

function firstRealEmail(value) {
  const s = String(value || '');

  // FAST PATH, and it is the whole cost story. This single exec is exactly the
  // work the pre-exemption code did (it called EMAIL_RE.test), so for every
  // input without a placeholder — which is all of them but the rare quoted
  // credential — this module is no slower and no less sensitive than before the
  // exemption existed. In particular it cannot truncate a long domain, which is
  // how a bounded-window-only version silently stopped flagging
  // 'jane@' + 'a'.repeat(253) + '.com' (found by fuzzing 220,026 cases).
  const first = EMAIL_RE.exec(s);
  if (!first) return null;
  if (!isNonSubmitterAddress(first[0])) return first[0];

  // SLOW PATH, reached only when the FIRST match is a redaction placeholder.
  // Now we must keep looking for a real address behind it, and that is the scan
  // that made a whole-string version quadratic. Bounded per-'@' windows keep it
  // cheap. The residual is narrow and deliberate: in this branch alone, a real
  // address whose domain runs past MAX_DOMAIN_PART could be missed. It requires
  // a placeholder first AND a 255-char domain in the same value; the longest
  // domain run after any '@' in the entire 925-file corpus is 24.
  let at = s.indexOf('@');
  while (at !== -1) {
    const verdict = judgeAt(s, at, MAX_DOMAIN_PART);
    if (verdict !== null && verdict !== 'placeholder') return verdict;
    at = s.indexOf('@', at + 1);
  }
  return null;
}

/** True when `value` contains at least one EMAIL_RE hit and none are real. */
function isRedactedPlaceholder(value) {
  return EMAIL_RE.test(String(value || '')) && firstRealEmail(value) === null;
}
const PII_COMPOUND_KEY_RE = /^(submitter|requester|reporter|contributor|user)[_-]?(name|email)$/i;
// `submission` (BRO-4453): data/audit/pending-bug-diagnoses.json nests the
// raw Formspree submission under that key, and a name there passed this lint.
const PII_PARENT_KEY_RE = /^(submitter|requester|reporter|contributor|submission)s?$/i;
const NESTED_PII_KEYS = new Set(['name', 'email']);

/** j***@nystagereview.com — never echo a full address into (public) CI logs. */
function maskEmail(value) {
  const m = EMAIL_RE.exec(value);
  if (!m) return value;
  const [local, domain] = m[0].split('@');
  const maskedLocal =
    local.length <= 2 ? `${local[0]}*` : `${local[0]}${'*'.repeat(local.length - 2)}${local[local.length - 1]}`;
  return `${maskedLocal}@${domain}`;
}

/**
 * Replace every REAL (non-placeholder) email-shaped substring in `value` with
 * a `redacted@<domain>` placeholder — an already-redacted placeholder
 * (gho_REDACTED@github.com) is left alone, same judgment call as the scan
 * side. Write-side counterpart to the scan functions below: a caller that
 * persists free text into a data/audit/** file committed to the PUBLIC repo
 * should redact BEFORE writing, not rely on this lint to catch it after the
 * fact (BRO-3866 — enrich-card-acceptance.js's logEnrichmentWrite copied
 * card.notes/newNotes into data/audit/card-enrichment-log.jsonl verbatim,
 * and a forwarded-email escalation card's quoted "To: <owner@…>" header rode
 * straight into the committed log).
 *
 * Deliberately NOT maskEmail (first+last local char kept, e.g.
 * "t***********r@gmail.com") — that format survives a re-scan: EMAIL_RE's
 * local-part class excludes '*', so the match collapses to the single real
 * character still sitting next to '@' ("r@gmail.com"), which is itself a
 * syntactically valid email and re-trips this exact lint (found live: the
 * first version of this fix left card-enrichment-log.jsonl's redacted rows
 * still failing lint-committed-pii.js). A bare "redacted" local part instead
 * satisfies REDACTED_LOCAL_RE, so a re-scan recognizes it as the placeholder
 * it is — the same mechanism gho_REDACTED@github.com already relies on.
 *
 * NOT a global-regex `.replace()` over the whole string (adversarial review,
 * BRO-3866 ship-check: that first version hung 217s on a 100k-char string
 * with no '@' at all). EMAIL_RE's domain class `[A-Za-z0-9.-]+\.[A-Za-z]{2,}`
 * is the SAME catastrophic-backtracking pattern judgeAt()'s own comment
 * documents ("backtracks catastrophically on long punctuation runs") — a
 * single bounded `.exec()` that returns on the first EARLY match (firstRealEmail's
 * fast path) never pays that cost, but `.replace(..., 'g')` must keep
 * searching all the way to the end of the string for every subsequent match,
 * walking the regex engine straight into the unbounded tail. Reuses the same
 * per-'@' bounded-window judgeAt() the scan side already relies on for
 * exactly this reason — `indexOf('@')` skips every non-'@' stretch for free
 * (no '@' in the string at all — the worst case above — terminates in one
 * indexOf call), and each candidate is judged in a window capped at
 * MAX_LOCAL_PART + MAX_DOMAIN_PART chars, never the whole string.
 */
function redactEmails(value) {
  const s = String(value || '');
  let out = '';
  let cursor = 0;
  let at = s.indexOf('@');
  while (at !== -1) {
    const verdict = judgeAt(s, at, MAX_DOMAIN_PART);
    if (verdict && verdict !== 'placeholder') {
      const atInMatch = verdict.indexOf('@');
      const start = at - atInMatch;
      if (start >= cursor) {
        out += s.slice(cursor, start) + `redacted@${verdict.slice(atInMatch + 1)}`;
        cursor = start + verdict.length;
        at = s.indexOf('@', cursor);
        continue;
      }
    }
    at = s.indexOf('@', at + 1);
  }
  return out + s.slice(cursor);
}

/**
 * BRO-9050: clip a diagnostic string (scraper/child-process error text) for a
 * committed audit file. A plain .slice() can cut a vendor mailbox mid-domain
 * ("info@scrapingdog.com" -> "info@scrapingdog.co"), which no longer matches
 * VENDOR_DOMAINS and turns test.yml's PII lint red on main. Real addresses are
 * redacted first; a trailing address cut by the clip is dropped whole.
 */
function clipRedacted(value, maxLen) {
  const s = redactEmails(value);
  if (!maxLen || s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  // Only a token the clip actually split: a complete one that ends at the cut
  // (next char is not part of an address) is kept as-is.
  if (!/[A-Za-z0-9.-]/.test(s[maxLen])) return cut;
  const tail = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]*$/.exec(cut);
  return tail ? cut.slice(0, tail.index).trimEnd() : cut;
}

function formatPath(pathSegs) {
  return pathSegs.reduce(
    (acc, seg) => (typeof seg === 'number' ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : String(seg)),
    ''
  );
}

function walk(value, pathSegs, onFinding) {
  if (value == null) return;
  if (typeof value === 'string') {
    const realEmail = firstRealEmail(value);
    if (realEmail) {
      // Mask the REAL hit, not whatever EMAIL_RE matched first — otherwise a
      // string carrying a placeholder ahead of a genuine address would report
      // the placeholder and read as harmless.
      onFinding({ type: 'email-shaped-string', path: pathSegs, snippet: maskEmail(realEmail) });
    }
    const leafKey = pathSegs[pathSegs.length - 1];
    const grandparentKey = pathSegs[pathSegs.length - 2];
    if (typeof leafKey === 'string' && value.trim()) {
      if (PII_COMPOUND_KEY_RE.test(leafKey)) {
        onFinding({ type: 'pii-key', path: pathSegs, key: leafKey });
      } else if (
        NESTED_PII_KEYS.has(leafKey.toLowerCase()) &&
        typeof grandparentKey === 'string' &&
        PII_PARENT_KEY_RE.test(grandparentKey)
      ) {
        onFinding({ type: 'pii-key', path: pathSegs, key: leafKey });
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walk(item, [...pathSegs, i], onFinding));
    return;
  }
  if (typeof value === 'object') {
    for (const [key, v] of Object.entries(value)) {
      walk(v, [...pathSegs, key], onFinding);
    }
  }
}

/** Scan an already-parsed JSON value; returns an array of findings (empty = clean). */
function scanJsonValue(root) {
  const findings = [];
  walk(root, [], (f) => findings.push(f));
  return findings;
}

/**
 * Scan JSON Lines text (one JSON value per line). Findings carry a leading
 * `line` path segment (1-indexed) so formatPath() output points at the
 * offending line, e.g. "line12.title". A line that fails to parse is
 * skipped for the walk (can't scan what doesn't parse), but its 1-indexed
 * line number is recorded on the non-enumerable `badLineNumbers` property
 * so callers can surface it — silently dropping a malformed line would be
 * a blind spot (a future write bug could inject non-JSON content past this
 * scan undetected; ship-check finding, 2026-08-06).
 */
function scanJsonlValue(text) {
  const findings = [];
  const badLineNumbers = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      badLineNumbers.push(i + 1);
      continue;
    }
    walk(parsed, [`line${i + 1}`], (f) => findings.push(f));
  }
  Object.defineProperty(findings, 'badLineNumbers', { value: badLineNumbers, enumerable: false });
  return findings;
}

function redactEmailsDeep(v) {
  if (typeof v === 'string') return redactEmails(v);
  if (Array.isArray(v)) return v.map(redactEmailsDeep);
  if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = redactEmailsDeep(v[k]); return o; }
  return v;
}

module.exports = { clipRedacted, redactEmailsDeep, EMAIL_RE, maskEmail, redactEmails, formatPath, scanJsonValue, scanJsonlValue, isRedactedPlaceholder, firstRealEmail };
