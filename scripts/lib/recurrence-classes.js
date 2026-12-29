/**
 * recurrence-classes.js — group Linear cards into PROBLEM CLASSES and decide
 * which classes are recurring (BRO-7103, child of BRO-3425).
 *
 * WHY THIS EXISTS. Owner, 2026-11-07: "ensure most or all of our work is not
 * just spot fixing but fixing root causes and adding systems to improve
 * things. Continuous improvement". Evidence on the card: in 30 days 37 titles
 * were filed 3+ times (286 cards) while the structural card BRO-3425 sat in
 * Todo for 8 weeks and the instance cards kept closing Done. Nothing noticed
 * that the same problem kept coming back. This module is the "notice" half:
 * pure functions over cards + the alert ledger, no I/O, so the CLI
 * (scripts/recurrence-detector.js), the Done gate (linear-brain.js), the
 * worker picker (cloud-worker-pick.js) and the digest row (health-check.js)
 * all read the same verdict.
 *
 * A CLASS is card-dedupe.js titleKind() of the title once filer prefixes
 * ("Auto-fix (second try):", "[E2E Canary]", "Fix:") are stripped: the
 * same key the flood/rollup rules use, so the two never disagree about what
 * "the same kind of card" means (plan review 2026-11-07). titleKind drops
 * quoted subjects, parentheticals, numbers and dates, so every "main test.yml
 * red: Unit Tests / Run unit tests — "<test>"" card is one class per JOB (the
 * per-signature split of BRO-3865 stays for routing instances), and
 * "National tour pages show wrong information: 8 page problem(s)
 * (poster-missing)" joins its siblings; the subtype is kept (`subtypes`) and
 * listed on the root-cause card instead of splitting the class.
 *
 * Expected repeats (canaries, dated scheduled audits) are classified but
 * never escalated: they are SUPPOSED to be filed every day.
 */

'use strict';

const cardDedupe = require('./card-dedupe.js');

// Versioned: a change to the key function bumps KEY_VERSION, and a root card
// carrying an older version is still found through its listed instances
// (rootCardByOverlap) instead of getting a duplicate.
const KEY_VERSION = 'v1';
// Plain text lines: Linear drops HTML comments from descriptions and comments
// (only 1 card in 200 days kept a "<!--", inside prose; ship-check BRO-7103).
// The old comment form is still parsed.
const ROOT_CAUSE_MARKER_RE = /^[ \t]*(?:<!--[ \t]*)?root-cause-class:[ \t]*(?:(v\d+):)?([^\n]+?)[ \t]*(?:-->)?[ \t]*$/m;
const STATUS_COMMENT_MARKER = 'recurrence-detector-status:';

// Filer prefixes that say WHO filed a card, not WHAT the problem is. Applied
// repeatedly (a card can be "BSC Daily: Auto-fix: …").
const FILER_PREFIX_RE = /^\s*(?:\[[^\]]{1,40}\]\s*|(?:bsc daily|auto-fix(?:\s*\([^)]*\))?|fix|p[0-4]|re-?open(?:ed)?|follow-?up)\s*:\s*)/i;

// Cards that are SUPPOSED to repeat. Matched against the raw TITLE (the key
// loses words like "[E2E Canary]"). Each entry carries the reason, which the
// backtest report prints. Failures of a scheduled thing ("Morning digest did
// not arrive") are NOT expected repeats: they are the thing breaking again.
const EXPECTED_REPEATS = [
  { re: /canary/i, reason: 'canary: filed on purpose to prove the alert chain works' },
  { re: /^\s*opening-night (?:audit|watch) \d{4}-\d{2}-\d{2}\b/i, reason: 'scheduled per-night opening-night audit/watch log card' },
  { re: /^\s*week in review\b/i, reason: 'weekly report' },
  { re: /^\s*land dependabot pr\b/i, reason: 'dependabot landing, one per bump' },
  { re: /^\s*commercial scorecard corrections part\b/i, reason: 'numbered work batches of one project' },
  { re: /^\s*commercial data: pending review\b/i, reason: 'owner review queue, one card per batch' },
  { re: /^\s*tech scorecard weekly port:?\s+\d{4}-\d{2}-\d{2}\b/i, reason: 'weekly porting routine (tech-scorecard docs/PORTING.md) files one dated card per week on purpose (BRO-7334)' },
  // BRO-7654: recheck-route.js files one dated batch card per night, each naming mostly different failed Done
  // claims (one claim can be re-routed at most MAX_REROUTES=3 times, by design, BRO-7557; the card body says so). Count = nights with a failure, not one problem
  // coming back; the underlying alert/health conditions are classes of their own. Side effect: these cards also leave the rootCauseShare denominator and the fix-card sample (they are queue items, not fixes).
  // BRO-8036: file-review-submission-card.js files one card per parked reader submission (BRO-7606). Count = submissions a
  // person has to look at, not one problem coming back (the 4 cards that tripped the class were a one-off backfill of old
  // parked issues plus one end-to-end test card). Real causes (scrape failed, show missing) are classes of their own.
  { re: /^\s*review submission #\d+: needs a manual check\b/i, reason: 'one card per parked reader submission (file-review-submission-card.js, BRO-7606): count is queue size, not a recurring defect (BRO-8036)' },
  // BRO-8979: once classKey stopped keying "<Problem>: <Show>" titles by the show, these per-subject queues
  // grouped for the first time. press-night-digest.js files one grade card per press night with a miss
  // (cardTitle "P<n>: Opening night miss: <show> (<night>)"): count = nights graded, and the review misses
  // in them recur per OUTLET, which missed-at-first-pass classes already track with their own root cards
  // (BRO-7375). "Missing show: <title>" is one card per production readers searched for and we lack.
  { re: /^\s*(?:p[0-4]:\s*)?opening[- ]night miss:/i, unless: (description) => isEmailOnlyGradeCard(description), reason: 'one grade card per press night with a miss (press-night-digest.js); review misses recur per outlet and are tracked by missed-at-first-pass classes (BRO-7375, BRO-8979)' },
  { re: /^\s*(?:p[0-4]:\s*)?missing show:/i, reason: 'one card per production readers searched for and we lack (zero-results search queue): count is queue size, not a recurring defect (BRO-8979)' },
  // BRO-9467: process-feedback.js files one "Feedback #N: <show>" card per reader submission. A show in launch week (Galileo,
  // opened 2026-12-06) draws several, each a DIFFERENT defect (#1223 Show Score stored 4 not 80, fixed at the scraper by BRO-8960;
  // #1248 closing date announced; BRO-8958 a shared ibdbUrl). Count = submissions about one show, not one problem coming back; real
  // causes are classes of their own. "Feedback #N: needs a manual check" stays a normal class. Trade-off accepted (second-opinion):
  // a defect that recurs across different readers' reports is no longer flagged by title; its fix cards (BRO-N) are what the detector counts.
  { re: /^\s*(?:p[0-4]:\s*)?feedback #\d+:(?!\s*needs a manual check\b)/i, reason: 'one card per reader feedback submission (process-feedback.js): a show in launch week draws several, each a different defect; count is submissions, not one problem coming back (BRO-9467)' },
  { re: /^\s*recheck \d{4}-\d{2}-\d{2}: \d+ done claims? no longer hold on main\b/i, reason: 'nightly recheck-route batch (recheck-route.js): one card per night of distinct failed Done claims (BRO-7654)' },
];

// Classes whose per-day card is a work queue item produced by a scanner,
// where the instance count measures the scanner's output, not a failure
// coming back. Still classified; escalated only on ledger reopen, never on
// count. Empty on purpose until the backtest shows a real false positive.

// Static root-cause cards that predate the detector, matched against the
// raw TITLE of the class's instances (majority wins). Keep tiny: the marker
// (a `root-cause-class: v1:KEY` line) is the normal path. BRO-3425 is the
// structural "main CI keeps going red" card; every per-job main-red class
// reuses it so the detector never files a second one (BRO-7103 card text).
const ROOT_CAUSE_OVERRIDES = [
  { re: /^\s*(?:p[0-4]:\s*)?(?:fix )?main(?: test\.yml| ci)? (?:is )?(?:still )?red\b/i, card: 'BRO-3425' },
];

function stripFilerPrefixes(title) {
  let t = String(title || '');
  for (let i = 0; i < 5; i++) {
    const next = t.replace(FILER_PREFIX_RE, '');
    if (next === t) break;
    t = next;
  }
  return t;
}

/** The parenthetical subtype of a title, e.g. "poster-missing". */
function subtypeOf(title) {
  const m = String(title || '').match(/\(([^)]{2,60})\)\s*$/);
  return m ? m[1].trim().toLowerCase() : null;
}

// A show id slug ("much-ado-about-nothing-2026", "the-snowman-off-west-end-2026").
const SHOW_ID_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*-(?:19|20)\d\d(?:-\d+)?$/;

// titleKind of the WHOLE text: titleKind alone keeps only what follows an inner ": ", so
// "Hair (2009) and Spider-Man: Turn Off the Dark" would match the show "Turn Off the Dark".
const wholeKind = (v) => cardDedupe.titleKind(String(v || '').replace(/:\s/g, ' '));

/**
 * Subject keys for classKey (BRO-8979): titleKind() of every show's title and id,
 * so "<Problem>: <Show>" titles can be keyed by the problem. Empty kinds dropped.
 * @param {Array<{id?:string,title?:string}>} shows
 */
function subjectKeysFromShows(shows) {
  const out = new Set();
  for (const s of shows || []) {
    for (const v of [s && s.title, s && s.id]) {
      const k = v ? wholeKind(v) : '';
      if (k) out.add(k);
    }
  }
  return out;
}

/**
 * The text after the title's first ": " when it is wholly a SUBJECT (one
 * show's id slug or its name, a trailing parenthetical aside), else null.
 */
function subjectSuffix(t, subjects) {
  const i = t.indexOf(': ');
  if (i <= 0) return null;
  // A ": " inside an open parenthetical ("(..., About: Other)") is not the title's split.
  const head = t.slice(0, i);
  if ((head.match(/\(/g) || []).length > (head.match(/\)/g) || []).length) return null;
  const suffix = t.slice(i + 2).replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (!suffix) return null;
  if (SHOW_ID_SLUG_RE.test(suffix)) return suffix;
  const k = wholeKind(suffix);
  return k && subjects && subjects.has(k) ? suffix : null;
}

/** The problem half of a "<Problem>: <Subject>" title (filer prefixes stripped), or null. */
function problemPart(title, subjects = null) {
  const t = stripFilerPrefixes(title);
  if (!subjectSuffix(t, subjects)) return null;
  const problem = t.slice(0, t.indexOf(': ')).trim();
  return cardDedupe.titleKind(problem).split(' ').filter(Boolean).length >= 2 ? problem : null;
}

// BRO-8979 ship-check: press-night grade cards whose misses are ALL email/Reddit drafts. Their review-miss
// siblings are expected repeats (tracked per outlet), but nothing else tracks a draft that keeps failing,
// so these keep their own, escalatable class. Reads the filer's "press-night-miss: <slug>" description
// lines (press-night-digest.js cardNotes); misses added later as comments are not seen.
const EMAIL_GRADE_KEY = 'opening night email miss';
function isEmailOnlyGradeCard(description) {
  const kinds = [...String(description || '').matchAll(/^press-night-miss:\s*([a-z0-9-]+)/gm)].map((m) => m[1]);
  return kinds.length > 0 && kinds.every((k) => k.startsWith('email-'));
}

/** Class key of a card: classKey of its title, with email-only press-night grade cards apart. */
function cardClassKey(card, opts = {}) {
  const key = classKey(card.title, opts);
  return key === 'opening night miss' && isEmailOnlyGradeCard(card.description) ? EMAIL_GRADE_KEY : key;
}

/**
 * classKey(title, {subjects}) -> string. Deterministic, order-sensitive normaliser.
 * Never returns '' for a non-empty title (falls back to the lowercased title).
 *
 * BRO-8979: titleKind() keeps the text after ": " when it has 3+ words, so a
 * "<Problem>: <Show>" title ("Opening night miss: Much Ado About Nothing
 * (2026-11-19)") was keyed by the SHOW. Three different problems on one press
 * night read as one class coming back, and the same problem on 30 shows was
 * 30 classes nobody noticed. When the suffix is wholly a subject (a show id
 * slug, or a show name in `subjects`) and the prefix has 2+ words, the key is
 * the prefix: the problem.
 */
function classKey(title, { subjects = null } = {}) {
  const problem = problemPart(title, subjects);
  return cardDedupe.titleKind(problem != null ? problem : stripFilerPrefixes(title));
}

/** Why a card is an expected repeat, or null. `description` lets an entry opt a card out (`unless`). */
function expectedRepeatReason(title, description = '') {
  const hit = EXPECTED_REPEATS.find((e) => e.re.test(String(title || '')) && !(e.unless && e.unless(description)));
  return hit ? hit.reason : null;
}

/** Override root card for a class: the one most of its instance titles match. */
function overrideRootCause(instances) {
  for (const o of ROOT_CAUSE_OVERRIDES) {
    const n = instances.filter((c) => o.re.test(c.title || '') || o.re.test(stripFilerPrefixes(c.title))).length;
    if (n && n * 2 > instances.length) return o.card;
  }
  return null;
}

/** {version, key} carried by a root-cause card's description, or null. */
function rootCauseMarker(description) {
  const m = String(description || '').match(ROOT_CAUSE_MARKER_RE);
  // Linear's markdown may store the all-markets '*' as '\\*' (BRO-8025); read it back as '*'.
  return m ? { version: m[1] || 'v0', key: m[2].replace(/\\([*_])/g, '$1') } : null;
}

function markerLine(key) {
  return `root-cause-class: ${KEY_VERSION}:${key}`;
}

/** BRO ids a root card lists (its description names its instances). */
function listedIds(description) {
  return new Set(String(description || '').match(/\bBRO-\d+\b/g) || []);
}

const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const DAY = 864e5;

/**
 * Ledger conditions that REOPENED after a resolve: the router keeps
 * firstSeen forever and moves incidentOpenedAt when a resolved condition
 * fires again (owner-alert-router.js "A resolved condition that reoccurs is
 * treated as a NEW incident"). An hour of slack absorbs same-run writes.
 */
function ledgerReopens(ledger) {
  const out = [];
  const conds = (ledger && ledger.conditions) || {};
  for (const [key, c] of Object.entries(conds)) {
    const first = ms(c.firstSeen);
    const opened = ms(c.incidentOpenedAt);
    // A real reopen needs a recorded resolve BEFORE the current incident
    // opened. incidentOpenedAt also moves after a 96h quiet gap with no
    // resolve at all (owner-alert-router.js currentIncidentOpenedAt), which
    // is not "fixed, then came back" (plan review: 49 of 163 were that).
    const resolved = ms(c.resolvedAt);
    if (Number.isFinite(first) && Number.isFinite(opened) && opened - first > 36e5
        && Number.isFinite(resolved) && resolved <= opened) {
      out.push({ conditionKey: key, reopenedAt: c.incidentOpenedAt, firstSeen: c.firstSeen, card: c.linearIdentifier || null, title: c.title || '' });
    }
  }
  return out;
}

const isDone = (card) => (card.state && card.state.type === 'completed') || (!!card.completedAt && !card.canceledAt);
const isOpen = (card) => !card.state || !['completed', 'canceled', 'duplicate'].includes(card.state.type);

// ---------- files touched (BRO-7105) ----------

// Files that say nothing about which problem a commit fixed: data, docs,
// lockfiles and the shared registries nearly every change edits.
// The approved-plan executor handles many unrelated repairs, and its tests
// change alongside it. Counting these as independent signals joined unrelated
// URL, locked-review, rename and duplicate repairs (BRO-8750).
const NOISE_FILE_RE = /^(?:data\/|docs\/|memory\/|cloud-memory\/)|\.(?:json|jsonl|md|lock)$|^(?:CLAUDE\.md|package(?:-lock)?\.json|\.github\/workflows\/test\.yml|scripts\/lib\/review-field-edit(?:-[^/]*)?\.(?:js|test\.mjs))$/;
const FILES_JACCARD = 0.6;
const FILES_MIN_SHARED = 2;
const FILES_HUB_SHARE = 0.05; // a file in more than 5% of carded commits is a hub, not a signal

/**
 * identifier -> sorted code files, from `git log --format=%x00%s --name-only`.
 * A commit counts for every BRO-N in its subject; reverts are skipped.
 */
function filesByCardFromLog(logText) {
  const out = new Map();
  for (const chunk of String(logText || '').split('\0').slice(1)) {
    const [subject, ...rest] = chunk.split('\n');
    if (/^revert/i.test(subject)) continue;
    const ids = [...new Set((subject.match(/\bBRO-\d+\b/g) || []))];
    if (!ids.length) continue;
    const files = rest.map((f) => f.trim()).filter((f) => f && !NOISE_FILE_RE.test(f));
    for (const id of ids) {
      if (!out.has(id)) out.set(id, new Set());
      for (const f of files) out.get(id).add(f);
    }
  }
  const res = new Map();
  for (const [id, set] of out) if (set.size) res.set(id, [...set].sort());
  return res;
}

/**
 * Join classes whose cards fixed the same code under different titles.
 * Each class gets a file profile: the code files touched by at least half of
 * its carded commits, hub files (in >5% of all carded cards) removed. A
 * smaller class joins the larger class whose profile it shares best, when
 * they share 2+ files at Jaccard >= 0.6. No chaining: an absorbed class
 * cannot pull others in. The larger class keeps its key, so an existing
 * root-card marker still matches; absorbed keys go in cls.mergedFrom so
 * their markers and --check-class keys keep working.
 * First pass (2026-11-08) linked single cards transitively: one class soaked
 * up 104 unrelated cards. Class profiles plus the 2-file floor stop that.
 */
function mergeByFiles(classes, filesById, { pinned = new Set() } = {}) {
  const get = (id) => (filesById instanceof Map ? filesById.get(id) : filesById[id]) || null;
  const perClass = new Map();
  const freq = new Map();
  let carded = 0;
  for (const cls of classes.values()) {
    const lists = cls.instances.map((c) => get(c.identifier)).filter((f) => f && f.length);
    if (!lists.length) continue;
    perClass.set(cls.key, lists);
    carded += lists.length;
    for (const l of lists) for (const f of new Set(l)) freq.set(f, (freq.get(f) || 0) + 1);
  }
  const hubMax = Math.max(5, Math.floor(carded * FILES_HUB_SHARE));
  const profile = new Map();
  for (const [key, lists] of perClass) {
    const count = new Map();
    for (const l of lists) for (const f of new Set(l)) if (freq.get(f) <= hubMax) count.set(f, (count.get(f) || 0) + 1);
    const prof = new Set([...count].filter(([, n]) => n * 2 >= lists.length).map(([f]) => f));
    if (prof.size >= FILES_MIN_SHARED) profile.set(key, prof);
  }
  const keys = [...profile.keys()].sort((x, y) => classes.get(y).instances.length - classes.get(x).instances.length || (x < y ? -1 : 1));
  const absorbed = new Set();
  const marked = new Set(pinned); // grows as a target takes in a marked class
  const into = new Map(); // small key -> big key
  // Largest first, so a class is settled (kept or absorbed) before any
  // smaller class looks at it: an absorbed class is never a target.
  for (let i = 1; i < keys.length; i++) {
    const small = keys[i];
    let best = null; let bestJ = 0;
    for (let j = 0; j < i; j++) {
      const big = keys[j];
      if (absorbed.has(big)) continue;
      if (marked.has(small) && marked.has(big)) continue; // both have a root card
      const A = profile.get(small); const B = profile.get(big);
      let inter = 0; for (const f of A) if (B.has(f)) inter++;
      const jac = inter / (A.size + B.size - inter);
      if (inter >= FILES_MIN_SHARED && jac >= FILES_JACCARD && jac > bestJ) { best = big; bestJ = jac; }
    }
    if (best) { into.set(small, best); absorbed.add(small); if (marked.has(small)) marked.add(best); }
  }
  for (const [k, target] of into) {
    const keep = classes.get(target); const o = classes.get(k);
    if (!keep || !o) continue;
    keep.mergedFrom = keep.mergedFrom || [];
    keep.instances.push(...o.instances);
    keep.inWindow += o.inWindow;
    keep.reopens.push(...o.reopens);
    for (const [st, n] of Object.entries(o.subtypes)) keep.subtypes[st] = (keep.subtypes[st] || 0) + n;
    if (o.firstSeen && (!keep.firstSeen || o.firstSeen < keep.firstSeen)) keep.firstSeen = o.firstSeen;
    if (o.lastSeen && (!keep.lastSeen || o.lastSeen > keep.lastSeen)) keep.lastSeen = o.lastSeen;
    keep.mergedFrom.push(k, ...(o.mergedFrom || []));
    classes.delete(k);
  }
}

/**
 * detectClasses(cards, ledger, opts) -> Map<key, cls>
 *   cards: [{identifier,title,createdAt,completedAt,canceledAt,state:{type},description,relationIds?:string[]}]
 *   opts.now (ms), opts.windowDays (30), opts.minInstances (3),
 *   opts.filesById (Map id -> code files; joins classes that fixed the same files)
 *   opts.subjects (Set from subjectKeysFromShows; "<Problem>: <Show>" keys by problem, BRO-8979)
 * cls: {key, instances, inWindow, firstSeen, lastSeen, reopens, expected,
 *       recurring, reasons, rootCause, subtypes}
 */
// BRO-9216: the plan-health live-API test files cards titled "LIVE-API TEST (ignore, auto-closes): ..." and
// closes them itself. Their class key matched the real card's, so 4 test cards plus 1 real one read as
// "5 cards in 30 days" and filed a root-cause card for a problem that had come up once.
const SELF_TEST_TITLE_RE = /^\s*LIVE-API TEST \(ignore, auto-closes\)/i;
const isSelfTestCard = (card) => SELF_TEST_TITLE_RE.test(String((card && card.title) || ''));

// BRO-9754: app-parity-watch (BRO-9475) files one "App parity (BRO-N): bring ... to the iPhone app" card per
// website change to a screen the app copies. That is the watch working as designed, so four of them in 30
// days is four web changes, not a problem coming back. Each carries an APP-PARITY-WEB marker.
const APP_PARITY_MARKER_RE = /APP-PARITY-WEB\s+\S+/;
const APP_PARITY_TITLE_RE = /^\s*App parity \(/i;
const isAppParityPortCard = (card) => APP_PARITY_TITLE_RE.test(String((card && card.title) || '')) && APP_PARITY_MARKER_RE.test(String((card && card.description) || ''));

function detectClasses(cards, ledger, opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const windowDays = opts.windowDays || 30;
  const minInstances = opts.minInstances || 3;
  const since = now - windowDays * DAY;
  const byId = new Map();
  const classes = new Map();
  const rootCards = []; // [{card, marker, listed}]

  for (const card of cards) {
    if (!card || !card.title || ms(card.createdAt) > now) continue;
    if (isSelfTestCard(card)) continue; // a test card is never a case, nor a root card
    if (isAppParityPortCard(card)) { byId.set(card.identifier, card); continue; } // one port task per web change is the design, not a recurrence
    byId.set(card.identifier, card);
    const marker = rootCauseMarker(card.description);
    if (marker) {
      rootCards.push({ card, marker, listed: listedIds(card.description) });
      continue; // a root-cause card is never its own instance
    }
    const key = cardClassKey(card, { subjects: opts.subjects });
    if (!key) continue; // junk title ("x"): nothing to group on
    if (!classes.has(key)) {
      classes.set(key, { key, instances: [], inWindow: 0, firstSeen: null, lastSeen: null, reopens: [], subtypes: {} });
    }
    const cls = classes.get(key);
    cls.instances.push(card);
    if (ms(card.createdAt) >= since) cls.inWindow++;
    const st = subtypeOf(card.title);
    if (st) cls.subtypes[st] = (cls.subtypes[st] || 0) + 1;
    if (!cls.firstSeen || card.createdAt < cls.firstSeen) cls.firstSeen = card.createdAt;
    if (!cls.lastSeen || card.createdAt > cls.lastSeen) cls.lastSeen = card.createdAt;
  }

  // Ledger reopens join the class of the card the condition filed.
  for (const r of ledgerReopens(ledger)) {
    const at = ms(r.reopenedAt);
    if (!(at >= since && at <= now)) continue;
    const card = r.card && byId.get(r.card);
    const key = card && !isAppParityPortCard(card) && !rootCauseMarker(card.description) ? cardClassKey(card, { subjects: opts.subjects }) : null;
    if (key && classes.has(key)) classes.get(key).reopens.push(r);
  }

  // Two classes that each have a root card never join: the result would read
  // as a duplicate root card and both would stop being worked.
  if (opts.filesById) mergeByFiles(classes, opts.filesById, { pinned: new Set(rootCards.map((r) => r.marker.key)) });

  for (const cls of classes.values()) {
    cls.instances.sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    // Expected when most of its cards are scheduled repeats (canary etc.).
    const exp = cls.instances.map((c) => expectedRepeatReason(c.title, c.description)).filter(Boolean);
    cls.expected = exp.length * 2 > cls.instances.length ? exp[0] : null;
    cls.reasons = [];
    if (cls.inWindow >= minInstances) cls.reasons.push(`${cls.inWindow} cards in ${windowDays} days`);
    if (cls.reopens.length) cls.reasons.push(`${cls.reopens.length} alert(s) came back after being resolved`);
    cls.suspect = suspectReason(cls.instances, cls.reopens);
    cls.recurring = !cls.expected && !cls.suspect && cls.reasons.length > 0;
    // Root card: exact current-version marker first, then any marker whose
    // listed instances overlap this class by half or more (survives a key
    // change), then the static override.
    const ids = new Set(cls.instances.map((c) => c.identifier));
    const keys = new Set([cls.key, ...(cls.mergedFrom || [])]);
    const exact = rootCards.filter((r) => keys.has(r.marker.key));
    const overlap = rootCards.filter((r) => !keys.has(r.marker.key) && !isMissKey(r.marker.key) && r.listed.size
      && [...r.listed].filter((id) => ids.has(id)).length * 2 >= Math.min(r.listed.size, ids.size));
    const marked = [...exact, ...overlap].map((r) => r.card).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    const live = marked.filter((c) => c.state && c.state.type !== 'canceled' && c.state.type !== 'duplicate');
    const pick = live[0] || marked[0];
    cls.rootCause = pick ? pick.identifier : overrideRootCause(cls.instances);
    cls.extraRootCauses = exact.map((r) => r.card.identifier).filter((id) => id !== cls.rootCause); // >0 = duplicate bug, reported
  }
  return classes;
}

/**
 * Why a class that crossed the count is probably NOT a problem coming back,
 * or null. Backtest 2026-11-07: 13 of 65 flagged classes were one of these.
 *  - every card canceled/duplicate: nobody had anything to fix (a noisy
 *    filer the flood rules already fold, or a retitled plan);
 *  - every card filed within 24h: one incident filed several times.
 * Ledger reopens override both (a resolved alert came back: real).
 */
function suspectReason(instances, reopens = []) {
  if (reopens.length) return null;
  if (!instances.some((c) => isDone(c) || isOpen(c))) return 'every card was canceled or a duplicate';
  const ts = instances.map((c) => ms(c.createdAt)).filter(Number.isFinite);
  if (ts.length && Math.max(...ts) - Math.min(...ts) < DAY) return 'all cards filed within 24 hours (one incident, not a repeat)';
  return null;
}

/**
 * PURE. Comment bodies oldest first. listIssueComments returns Linear's page
 * order (newest first), but checkRootCauseClose lets the LAST value of a field
 * win, so unsorted input made the digest count a card's stale line (BRO-7132).
 */
function commentBodiesOldestFirst(nodes) {
  return [...(nodes || [])]
    .sort((a, b) => String((a && a.createdAt) || '').localeCompare(String((b && b.createdAt) || '')))
    .map((n) => (n && n.body) || '');
}

/**
 * PREVENTION: or CLASS-GUARD: lines in a text blob. Both name the guard; the
 * close check (root-cause-close.js) reads both, so the claim count must too
 * (BRO-7132).
 */
function preventionLines(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*(?:[-*]\s+)?(?:\*\*)?(?:PREVENTION|CLASS-GUARD)(?:\*\*)?:(?:\*\*)?\s*(.+)$/);
    if (m) out.push(m[1].trim().slice(0, 300));
  }
  return out;
}

/**
 * Prevention claims of a class, each checked against what happened next:
 * a claim FAILED when another instance of the class was filed after the
 * claiming card was completed. `commentsById` maps identifier -> [body].
 */
function checkPreventionClaims(cls, commentsById = {}) {
  const claims = [];
  for (const card of cls.instances) {
    if (!isDone(card) || !card.completedAt) continue;
    const texts = [card.description || '', ...(commentsById[card.identifier] || [])];
    const lines = texts.flatMap(preventionLines);
    const doneAt = ms(card.completedAt);
    const next = cls.instances.find((c) => ms(c.createdAt) > doneAt);
    // claim:null = closed with no PREVENTION line at all (counted apart, so
    // "no failed preventions" can't come from nobody claiming any).
    claims.push({ card: card.identifier, completedAt: card.completedAt, claim: lines.length ? lines[lines.length - 1] : null, failed: !!(lines.length && next), recurredAs: next ? next.identifier : null });
  }
  return claims;
}

/**
 * Kind of finished work: 'root-cause' (a root-cause card), 'instance' (a
 * member of a class with 2+ cards, or auto-filed), or 'system' (one-off
 * build). The digest's root-cause share = (root-cause + system) / all Done.
 */
const AUTO_FILED_RE = /^\s*(?:\[[^\]]+\]|bsc daily:|auto-fix|main test\.yml|main red|cron stale|time-bomb test armed|t1\/t2 review stuck)/i;
const CLASS_INDEX = new WeakMap();
/** The class holding this card (by identifier), from a detectClasses() result. */
function classOfCard(card, classes) {
  let idx = CLASS_INDEX.get(classes);
  if (!idx) {
    idx = new Map();
    for (const cls of classes.values()) for (const c of cls.instances) idx.set(c.identifier, cls);
    CLASS_INDEX.set(classes, idx);
  }
  return idx.get(card.identifier) || null;
}

function workKind(card, classes, ledgerCards = new Set(), comments = null) {
  // What the closer declared wins (item 8): a full ROOT-CAUSE block is
  // root-cause work, NO-ROOT-CAUSE is a spot fix (root-cause-close.js).
  if (comments && comments.length) {
    const declared = require('./root-cause-close.js').checkRootCauseClose({ title: card.title, texts: comments });
    if (declared.kind === 'root-cause') return 'root-cause';
    if (declared.kind === 'spot') return 'instance';
  }
  if (rootCauseMarker(card.description)) return 'root-cause';
  if (ROOT_CAUSE_OVERRIDES.some((o) => o.card === card.identifier)) return 'root-cause';
  // By membership, not by re-deriving the key: the key needs the subjects
  // detectClasses was given, and a files join moves cards between classes.
  const cls = classOfCard(card, classes);
  if (cls && cls.instances.length >= 2) return 'instance';
  if (AUTO_FILED_RE.test(card.title) || ledgerCards.has(card.identifier)) return 'instance';
  // A one-off fix that declared nothing is a spot fix, not system work
  // (BRO-7103 review: counting it as system inflated the share).
  if (require('./root-cause-close.js').isFixCard({ title: card.title })) return 'instance';
  return 'system';
}

/** Share of Done work in [from,to) that was root-cause or system work. */
function rootCauseShare(cards, classes, { from, to, ledgerCards, commentsById = {} } = {}) {
  const done = cards.filter((c) => isDone(c) && c.completedAt && ms(c.completedAt) >= from && ms(c.completedAt) < to && !isSelfTestCard(c) && !expectedRepeatReason(c.title, c.description));
  const counts = { 'root-cause': 0, system: 0, instance: 0 };
  for (const c of done) counts[workKind(c, classes, ledgerCards, commentsById[c.identifier])]++;
  const total = done.length;
  return { total, ...counts, share: total ? Math.round(((counts['root-cause'] + counts.system) / total) * 1000) / 10 : null };
}

/**
 * Advisory close check for one card, from the committed classes snapshot
 * (data/audit/recurrence-classes.json). Returns null when nothing to say.
 * `relatedIds` are identifiers the card already relates to.
 */
const CLOSE_GATE_BLOCKING_FROM = '2026-12-15';
const CLOSE_GATE_SNAPSHOT_MAX_MS = 48 * 36e5;

/**
 * PURE. Does the "name the root card" check refuse the close? Only from
 * CLOSE_GATE_BLOCKING_FROM, only on a snapshot under 48h old (a stale one
 * fails open), and never with RECURRENCE_CLOSE_GATE=advisory (rollback, no deploy).
 */
function recurrenceCloseBlocking(snapshot, nowMs = Date.now(), env = process.env) {
  if (String(env.RECURRENCE_CLOSE_GATE || '').toLowerCase() === 'advisory') return false;
  if (!snapshot || !(nowMs - ms(snapshot.generatedAt) < CLOSE_GATE_SNAPSHOT_MAX_MS)) return false;
  return nowMs >= Date.parse(`${CLOSE_GATE_BLOCKING_FROM}T00:00:00Z`);
}

function recurrenceCloseWarning(identifier, snapshot, relatedIds = [], blocking = false) {
  if (!snapshot || !snapshot.instances) return null;
  const hit = snapshot.instances[identifier];
  if (!hit || !hit.rootCause || hit.rootCause === identifier) return null;
  if (relatedIds.includes(hit.rootCause)) return null;
  return `${identifier} is one more case of a problem that keeps coming back ("${hit.classKey}"). ` +
    `Name the root-cause card ${hit.rootCause} in the close comment (or link it) so the fix lands on the cause, not one more case. ` +
    (blocking
      ? `Refused until it is named (BRO-7103; rollback: RECURRENCE_CLOSE_GATE=advisory).`
      : `Advisory now; blocking from ${CLOSE_GATE_BLOCKING_FROM} (BRO-7103).`);
}

/**
 * PURE. Why the cloud picker should leave this instance card for now, or
 * null. Only while its root-cause card is actually being worked: In Progress,
 * or a START-NOW Todo under 48h old (cloud-worker-pick's START-NOW window).
 * A P0 (Urgent) card is never held back: a live outage beats the cause.
 * A stale snapshot (>48h) routes nothing.
 */
const ROUTE_STALE_MS = 48 * 36e5;
const ROOT_WORK_MAX_MS = 14 * 24 * 36e5;
function rootCauseRouteReason(issue, snapshot, nowMs = Date.now()) {
  // Urgent and High cases (main red, outages) are never held back.
  if (!issue || !snapshot || !snapshot.instances || [1, 2].includes(Number(issue.priority))) return null;
  if (!(nowMs - ms(snapshot.generatedAt) <= ROUTE_STALE_MS)) return null;
  const hit = snapshot.instances[issue.identifier];
  if (!hit || !hit.rootCause || hit.rootCause === issue.identifier) return null;
  const cls = (snapshot.classes || []).find((c) => c.key === hit.classKey && c.rootCause === hit.rootCause);
  if (!cls) return null;
  // A root card left In Progress for weeks is not being worked: stop holding
  // its cases back (startedAt, not updatedAt: the detector's own comments
  // bump updatedAt every day).
  const startedAt = ms(cls.rootCauseStartedAt);
  // No start time means no way to age it out: do not hold cases behind it.
  const working = (cls.rootCauseState === 'started' && Number.isFinite(startedAt) && nowMs - startedAt <= ROOT_WORK_MAX_MS)
    || (cls.rootCauseState === 'unstarted' && cls.rootCauseStartedNow && nowMs - ms(cls.rootCauseCreatedAt) < ROUTE_STALE_MS);
  return working ? 'routed-to-root-cause' : null;
}

/**
 * PURE. The morning digest's one improvement line, plain English, from the
 * detector snapshot. Share = root-cause or new-system work / all Done work
 * (expected repeats such as canaries left out).
 */
/**
 * PURE. Cases created after the class's root card was closed (done, canceled
 * or duplicate): the cause fix did not hold. [] when the root is open.
 */
function recurredAfterRootClosed(root, instances) {
  if (!root || !root.state || !['completed', 'canceled', 'duplicate'].includes(root.state.type)) return [];
  const closedAt = ms(root.completedAt || root.canceledAt);
  if (!Number.isFinite(closedAt)) return [];
  return instances.filter((c) => ms(c.createdAt) > closedAt).map((c) => c.identifier);
}

/** BRO-10187: `oldProblems` (health-row-history.js oldProblemsLine) leads, in place of the count of repeat classes. */
function improvementLine(snap, oldProblems = null) {
  if (!snap || !snap.share) return null;
  const tw = snap.share.thisWeek || {};
  const lw = snap.share.lastWeek || {};
  const pct = (v) => (v == null ? 'n/a' : `${Math.round(v)}%`);
  const waiting = snap.recurringCount - snap.withRootCause;
  const parts = [
    ...(oldProblems ? [oldProblems] : []),
    `Fixing causes: ${pct(tw.share)} of the ${tw.total || 0} cards finished this week fixed a cause or added a system, the rest fixed one more case of a repeat problem (last week ${pct(lw.share)}).`,
    ...(oldProblems ? [] : [`${snap.recurringCount} problem${snap.recurringCount === 1 ? '' : 's'} keep coming back; ${snap.withRootCause} ha${snap.withRootCause === 1 ? 's' : 've'} a card to fix the cause${waiting > 0 ? `, ${waiting} more get one over the next days` : ''}.`]),
  ];
  // BRO-9301: once the snapshot has fixOutcomes, fixHeldLine says whether fixes held, dated from
  // the land. These two older counts use other clocks (filing, close), so they would disagree with it.
  if (!snap.fixOutcomes) {
    const p = snap.preventions || {};
    if (p.failed) parts.push(`${p.failed} fix${p.failed === 1 ? '' : 'es'} claimed to stop a repeat, and it came back anyway.`);
    const reopened = (snap.classes || []).filter((c) => c.recurredAfterRootClosed && c.recurredAfterRootClosed.length).length;
    if (reopened) parts.push(`${reopened} problem${reopened === 1 ? '' : 's'} came back after the card fixing the cause was closed.`);
  }
  const smp = snap.sample;
  const decided = smp ? (smp.rootCause || 0) + (smp.spot || 0) : 0;
  if (smp && decided >= 4 && smp.share != null && smp.calibrationOk === true && Date.now() - ms(smp.generatedAt) <= 8 * 24 * 36e5) {
    parts.push(`An independent check of ${decided} fixes from this week, reading only the code, found ${smp.rootCause} of ${decided} fixed the cause.`);
  }
  return parts.join(' ');
}

/**
 * BRO-9301: the owner-facing "did the fixes work" sentence, from the detector's
 * fixOutcomes (counted per fix attempt, dated from the land). Plain words, with
 * the denominator, last week's point when there is one, and a small-sample note.
 * -> { text, tone: 'good'|'warn'|'neutral' } or null.
 */
const FIX_HELD_MIN_SAMPLE = 10;
function fixHeldLine(snap, nowMs = Date.now()) {
  const fo = snap && snap.fixOutcomes;
  if (!fo || !Number.isFinite(fo.judged)) return null;
  // BRO-9728: a reading from before method 2 undercounts fixes that held; wait for tonight's run.
  if (!(fo.method >= 2)) return { text: 'Fixes that held: being recounted, the old number was wrong. Next reading tomorrow.', tone: 'neutral' };
  const atMs = Date.parse(fo.at);
  if (fo.stale || (Number.isFinite(atMs) && nowMs - atMs > 3 * 864e5)) {
    return { text: `Fixes that held: not measured this morning (last measured ${Number.isFinite(atMs) ? new Date(atMs).toISOString().slice(0, 10) : 'earlier'}).`, tone: 'neutral' };
  }
  if (fo.judged === 0) return { text: `Fixes that held: none old enough to judge yet (${(fo.tooEarly || 0) + (fo.cameBackEarly || 0)} still inside their 3 to 4 week wait).`, tone: 'neutral' };
  const parts = [`Fixes that held: ${fo.held} of ${fo.judged} fixes old enough to judge (at least 3 to 4 weeks since they landed). ${fo.cameBack} came back.`];
  // Young failures are said, never mixed into the share: young successes are not in it either.
  if (fo.cameBackEarly) parts.push(`${fo.cameBackEarly} newer fixes have already come back too.`);
  // Last week's point by date, not position: a skipped week must not pass for last week.
  const weekOf = (ms) => { const d = new Date(ms); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7) - 7)).toISOString().slice(0, 10); };
  const hist = Array.isArray(snap.fixOutcomesHistory) ? snap.fixOutcomesHistory : [];
  const prev = hist.find((p) => p && p.week === weekOf(Number.isFinite(atMs) ? atMs : nowMs));
  if (prev && prev.judged) parts.push(`Last week: ${prev.held} of ${prev.judged}.`);
  else parts.push('No reading from last week yet.');
  if (fo.judged < FIX_HELD_MIN_SAMPLE) parts.push('Small sample, read loosely.');
  if (fo.tooEarly) parts.push(`${fo.tooEarly} more are quiet so far but too new to judge.`);
  const share = fo.held / fo.judged;
  return { text: parts.join(' '), tone: share >= 0.75 ? 'good' : share < 0.5 ? 'warn' : 'neutral' };
}

// ---------- first-pass misses (BRO-7375) ----------

// Reviews the first pass (opening-night poller, gather-reviews,
// collect-outlet-reviews, outlet-listing-poller) did not get, from
// opening-grades.json firstPassMisses (opening-grade.js firstPassMisses).
// They are fixed by the nightly sweep or a person and never become a card,
// so the card classes above cannot see them repeat.
const MISS_KEY_PREFIX = { 'discovery-gap': 'missed-at-first-pass', 'text-gap': 'text-missed-at-first-pass' };
const MISS_KEY_RE = /^(?:text-)?missed-at-first-pass:/;
const isMissKey = (key) => MISS_KEY_RE.test(String(key || ''));
const ALL_MARKETS = '*';
const ALL_MARKETS_WINDOW_DAYS = 60;
const missKey = (m) => `${MISS_KEY_PREFIX[m.cause]}:${m.category}:${m.outletId}`;

/**
 * PURE. Miss classes: one per (cause, category, outlet). An instance is a
 * SHOW (identifier = showId) dated by its embargo, so one recovery batch
 * fixing old shows neither makes a class nor resets the quiet clock.
 * Recurring at minShows+ distinct shows opened in the window. Root card by
 * exact marker only (miss cards list shows, not cards). suspectReason does
 * not apply: each show is its own opening night.
 */
function missClasses(misses, cards = [], opts = {}) {
  const now = opts.now != null ? opts.now : Date.now();
  const windowDays = opts.windowDays || 30;
  const allMarketsWindowDays = opts.allMarketsWindowDays || ALL_MARKETS_WINDOW_DAYS;
  const minShows = opts.minShows || 3;
  const byKey = new Map();
  const add = (key, m, proto) => {
    if (!byKey.has(key)) byKey.set(key, { key, kind: 'first-pass-miss', cause: m.cause, outletId: m.outletId, shows: new Map(), ...proto });
    const cls = byKey.get(key);
    const prev = cls.shows.get(m.showId);
    if (!prev || String(m.at || '') < String(prev.at || '')) cls.shows.set(m.showId, m);
  };
  for (const m of misses || []) {
    if (!m || !m.showId || !m.outletId || !m.category || m.category === ALL_MARKETS || !MISS_KEY_PREFIX[m.cause]) continue;
    const at = ms(m.embargoAt);
    if (!Number.isFinite(at) || at > now) continue;
    add(missKey(m), m, { category: m.category, windowDays });
    // BRO-8025: the same outlet missed on 2-3 shows in each of several markets
    // never reaches minShows in any one market, so also count it across all markets.
    add(missKey({ ...m, category: ALL_MARKETS }), m, { category: ALL_MARKETS, windowDays: allMarketsWindowDays });
  }
  const rootCards = (cards || []).map((c) => ({ card: c, marker: c && rootCauseMarker(c.description) })).filter((r) => r.marker && isMissKey(r.marker.key));
  const out = new Map();
  for (const cls of byKey.values()) {
    const since = now - cls.windowDays * DAY;
    const instances = [...cls.shows.values()]
      .map((m) => ({ identifier: m.showId, title: m.title, createdAt: new Date(ms(m.embargoAt)).toISOString(), foundAt: m.at || null, via: m.via || null }))
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : (a.identifier < b.identifier ? -1 : 1)));
    const inWindow = instances.filter((i) => ms(i.createdAt) >= since).length;
    const marked = rootCards.filter((r) => r.marker.key === cls.key).map((r) => r.card).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
    const live = marked.filter((c) => c.state && c.state.type !== 'canceled' && c.state.type !== 'duplicate');
    const pick = live[0] || marked[0];
    const reasons = inWindow >= minShows ? [`${inWindow} shows in ${cls.windowDays} days`] : [];
    out.set(cls.key, {
      key: cls.key, kind: cls.kind, cause: cls.cause, category: cls.category, outletId: cls.outletId,
      windowDays: cls.windowDays,
      instances, inWindow,
      firstSeen: instances.length ? instances[0].createdAt : null,
      lastSeen: instances.length ? instances[instances.length - 1].createdAt : null,
      reopens: [], subtypes: {}, expected: null, suspect: null,
      reasons, recurring: reasons.length > 0,
      rootCause: pick ? pick.identifier : null,
      extraRootCauses: marked.map((c) => c.identifier).filter((id) => pick && id !== pick.identifier),
    });
  }
  // One root card per gap (BRO-8025 ship-check). A market class that is recurring or already has
  // a root card covers its own shows; the all-markets class then counts only the shows from
  // markets NOT covered, so it never duplicates a card or hides an uncovered market. When the
  // all-markets class already has a root card, it covers every market: recurring market classes
  // without a root of their own point at it (comment, not a new card).
  const cover = (c) => c.recurring || c.rootCause;
  for (const cls of out.values()) {
    if (cls.category !== ALL_MARKETS) continue;
    const mine = [...out.values()].filter((o) => o.category !== ALL_MARKETS && o.cause === cls.cause && o.outletId === cls.outletId);
    if (cls.rootCause) {
      for (const o of mine) if (o.recurring && !o.rootCause) { o.rootCause = cls.rootCause; o.extraRootCauses = []; }
      continue;
    }
    const coveredShows = new Set(mine.filter(cover).flatMap((o) => o.instances.map((i) => i.identifier)));
    if (!coveredShows.size) continue;
    const since = now - cls.windowDays * DAY;
    const left = cls.instances.filter((i) => !coveredShows.has(i.identifier));
    cls.coveredByMarketClass = cls.instances.length - left.length;
    cls.instances = left;
    cls.inWindow = left.filter((i) => ms(i.createdAt) >= since).length;
    cls.firstSeen = left.length ? left[0].createdAt : null;
    cls.lastSeen = left.length ? left[left.length - 1].createdAt : null;
    cls.reasons = cls.inWindow >= minShows ? [`${cls.inWindow} shows in ${cls.windowDays} days`] : [];
    cls.recurring = cls.reasons.length > 0;
  }
  return out;
}

module.exports = {
  isSelfTestCard,
  isAppParityPortCard,
  ALL_MARKETS,
  ALL_MARKETS_WINDOW_DAYS,
  MISS_KEY_RE,
  isMissKey,
  missKey,
  missClasses,
  filesByCardFromLog,
  mergeByFiles,
  improvementLine,
  fixHeldLine,
  FIX_HELD_MIN_SAMPLE,
  recurredAfterRootClosed,
  rootCauseRouteReason,
  KEY_VERSION,
  ROOT_CAUSE_MARKER_RE,
  markerLine,
  listedIds,
  STATUS_COMMENT_MARKER,
  EXPECTED_REPEATS,
  ROOT_CAUSE_OVERRIDES,
  CLOSE_GATE_BLOCKING_FROM,
  recurrenceCloseBlocking,
  stripFilerPrefixes,
  subtypeOf,
  classKey,
  cardClassKey,
  problemPart,
  isEmailOnlyGradeCard,
  EMAIL_GRADE_KEY,
  subjectKeysFromShows,
  SHOW_ID_SLUG_RE,
  classOfCard,
  expectedRepeatReason,
  overrideRootCause,
  rootCauseMarker,
  ledgerReopens,
  suspectReason,
  detectClasses,
  preventionLines,
  commentBodiesOldestFirst,
  checkPreventionClaims,
  workKind,
  rootCauseShare,
  recurrenceCloseWarning,
  isDone,
  isOpen,
};
