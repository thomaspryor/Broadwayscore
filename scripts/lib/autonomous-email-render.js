/**
 * autonomous-email-render.js — pure HTML rendering for the autonomous loop's
 * morning email (S2-T6). No network, no filesystem: the sender script
 * (scripts/autonomous-email.js) gathers data, this renders it, tests assert
 * on the output.
 *
 * Layout (owner UX verdicts, 2026-07-12 mock tests):
 *   - ≤3 approve items. Each: card name + PASS badge + small grey cost tag,
 *     a "why this card existed" line ABOVE the what-was-done line,
 *     check results, Approve/Reject buttons.
 *   - one-line failed count (only when nonzero)
 *   - usage block: mini 3-row table (Tonight / This week / Monthly pace),
 *     model split demoted to one small grey line. NO invented budget:
 *     % appears only when weeklyUSD is configured or the Admin API exposes
 *     a real spend limit. Admin-API actuals replace ledger estimates when
 *     available, with a separate line isolating the loop's own share.
 *   - footer (moved OUT of the usage box): last run + awaiting count.
 */

'use strict';

const { CHECK_NAME: AUTOFIX_EFFECTIVENESS_CHECK_NAME } = require('./autofix-effectiveness.js');
const { BSC_DAILY_TITLE_PREFIX } = require('./autofix-filed-marker.js');
const { splitHealthByAudience, classifyHealthCheck } = require('./digest-audience.js');
const { rowRecord, dayOverDay } = require('./health-row-history.js');
const { isSettling, SETTLE_HOURS, LEGACY_SEED, reportableCleared } = require('./health-first-seen.js');

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function money(n) {
  return `$${(Number(n) || 0).toFixed(2)}`;
}

// First sentence-ish of the card's ## Problem section — the "why this card
// existed" line the owner asked for above the what-was-done line.
function extractWhy(notes) {
  const m = /##\s*Problem\s*\n+([\s\S]*?)(?=\n##|$)/i.exec(String(notes || ''));
  const text = (m ? m[1] : String(notes || '')).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const sentence = text.split(/(?<=[.!?])\s+/)[0] || text;
  return sentence.length > 220 ? `${sentence.slice(0, 217)}…` : sentence;
}

// ── Plain-language item copy (owner scope-add, 2026-07-14) ─────────────────
// Night-2 follow-up: the first real morning email shipped Why/Done text
// lifted straight from the card and the implementer's own summary — function
// names, file paths, test commands. Owner: "I don't follow this at all."
// autonomous-email.js calls a cheap LLM (haiku/sonnet) with this prompt to
// generate the item's PRIMARY text; the technical Why/Done/branch demotes to
// small grey text underneath (see renderItem below). Pure/testable — no
// network here, that's the caller's job.
function buildPlainLanguageItemPrompt(item) {
  return `You are writing ONE short item in an internal "overnight work" approval email for a non-technical site owner (Broadway Scorecard, a theater review aggregator). Explain a single automated fix in plain language so the owner can decide approve or reject from your text ALONE.

Card title: ${item.name || '(untitled)'}
Why this was flagged (technical, for your context only): ${item.why || '(none given)'}
What the automated engineer did (technical, for your context only): ${item.summary || '(none given)'}

Write EXACTLY 2 short sentences for a non-technical reader:
1. What was wrong, in terms of what a user or the site itself would experience or show — never function names, file paths, code terms, or test names.
2. What was done, and whether anything actually changes on the live site right now (many of these fixes are test-only and change nothing live today — say so plainly if that's the case).

Rules: no em dashes, no "not X, it's Y" constructions, no hedging phrases ("I'd love to", "just wanted to", "happy to"), no jargon (delve, leverage, robust, tapestry). Plain, direct, concrete words a theater fan would use. Output ONLY the 2 sentences — no preamble, no quotes, no markdown, no bullet points.`;
}

// Defense-in-depth strip of the most common anti-slop violations, in case
// the model output drifts from the prompt's rules — never trust free-text
// LLM output to self-enforce house style. Em dash → comma (keeps the
// sentence grammatical rather than concatenating clauses with no separator).
function sanitizePlainLanguageText(text) {
  return String(text || '')
    .trim()
    .replace(/[—–]/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,])/g, '$1');
}

// ── Queue skip summary (night-1 fix #2) ─────────────────────────────────────

// Bucket a triage-queue entry's skip into an owner-readable reason. Order
// matters: prefilter reasons are authoritative when present.
function skipBucket(entry) {
  if (entry.decision === 'failed') return 'triage failed (retried tomorrow)';
  if (entry.decision === 'split') return 'too large, split proposed';
  const r = (entry.preFilter && entry.preFilter.reason) || '';
  if (/human territory/i.test(r)) return 'human territory (marketing/partnerships)';
  if (/human action/i.test(r)) return 'human-action title (emailing, posting, meeting)';
  if (/deny-tag/i.test(r)) return 'deny-tagged domain (email/commercial/scoring/ios)';
  if (/already in Auto/i.test(r)) return 'already processed by the loop';
  if (/fetch failed/i.test(r)) return 'card fetch failed (transient)';
  if (entry.triage && entry.triage.eligible === false) return 'outside the loop\'s write scope (needs excluded paths or human judgment)';
  return 'other';
}

/**
 * Summarize a triage queue (data/audit/autonomous-queue.json) for the email's
 * "why was nothing planned" section. Returns null when there's nothing useful
 * to say (no queue, or the queue actually planned work).
 */
function summarizeQueue(queue) {
  if (!queue || !Array.isArray(queue.entries) || !queue.counts) return null;
  if ((queue.counts.attempt || 0) > 0) return null; // work was planned — items section covers it
  const tally = new Map();
  for (const e of queue.entries) {
    if (e.decision === 'attempt') continue;
    const b = skipBucket(e);
    tally.set(b, (tally.get(b) || 0) + 1);
  }
  const buckets = [...tally.entries()]
    .map(([reason, n]) => ({ reason, n }))
    .sort((a, b) => b.n - a.n || a.reason.localeCompare(b.reason));
  const workable = buckets.some(b => /write scope|human/i.test(b.reason));
  return {
    generatedAt: queue.generatedAt || null,
    total: queue.counts.total || queue.entries.length,
    fetched: queue.counts.fetched ?? null,
    candidates: queue.counts.candidates ?? null,
    buckets,
    unlock: workable
      ? 'What would unlock work: backlog cards whose fix lives inside the loop\'s allowed paths. Tonight every triaged card needed human action or out-of-scope changes.'
      : null,
  };
}

function renderQueueSummary(qs) {
  if (!qs || !qs.buckets.length) return '';
  const rows = qs.buckets.map(b =>
    `<tr><td style="padding:2px 12px 2px 0;font-size:13px;font-weight:700;text-align:right;">${b.n}</td><td style="padding:2px 0;font-size:13px;color:#333;">${esc(b.reason)}</td></tr>`).join('');
  const scanned = qs.fetched != null && qs.fetched > qs.total
    ? `${qs.total} triaged (of ${qs.fetched} fetched)` : `${qs.total} triaged`;
  // Self-labeling: the breakdown states WHICH triage it describes, so a
  // manually re-run triage can never silently pose as last night's.
  const when = qs.generatedAt ? ` <span style="font-weight:400;color:#999;">(triage ${esc(String(qs.generatedAt).slice(0, 16).replace('T', ' '))} UTC)</span>` : '';
  return `<div style="border:1px solid #e5e5e5;border-radius:10px;padding:14px 16px;margin:0 0 14px;">
    <div style="font-size:13px;font-weight:700;margin-bottom:6px;">Why nothing was planned: ${esc(scanned)}, 0 workable${when}</div>
    <table style="border-collapse:collapse;">${rows}</table>
    ${qs.unlock ? `<div style="font-size:12px;color:#666;margin-top:8px;">${esc(qs.unlock)}</div>` : ''}
  </div>`;
}

// ── Needs-your-attention block (2026-07-19 wedge postmortem) ────────────────
// The loop wedged for 3 nights (auto=failed cards holding every plan slot)
// and the email showed only "0 items" — the owner had no way to see WHY or
// what to do. This block surfaces every state that silently stalls work,
// each with the concrete owner action.
function renderAttentionBlock(attention) {
  const { configWarnings = [], failedCards = [], parkedItems = [], attemptMemoryParked = [] } = attention || {};
  const lines = [];
  for (const w of configWarnings) {
    lines.push({ label: 'config', text: w, action: 'fix .claude/autonomous-config.json' });
  }
  for (const c of failedCards) {
    lines.push({
      label: 'failed', text: c.name,
      action: 'ask in the project chat to retry it or drop it',
    });
  }
  for (const p of parkedItems) {
    lines.push({
      label: 'parked', text: `${p.name} (sized ${p.size})`,
      action: 'too big for the loop, needs an interactive session, or split the card',
    });
  }
  for (const p of attemptMemoryParked) {
    lines.push({
      label: 'parked', text: `${p.name} — ${p.reason}`,
      action: 'edit the card to re-enter the pool, or clear its park (task #635/#637)',
    });
  }
  if (!lines.length) return '';
  const rows = lines.map(l =>
    `<div style="margin:0 0 8px;">
      <span style="display:inline-block;background-color:#b45309;color:#fff;font-size:10px;font-weight:700;padding:1px 6px;border-radius:8px;vertical-align:middle;text-transform:uppercase;">${esc(l.label)}</span>
      <span style="font-size:13px;color:#333;margin-left:6px;">${esc(l.text)}</span>
      <div style="font-size:11px;color:#999;margin:2px 0 0 2px;">→ ${esc(l.action)}</div>
    </div>`).join('');
  return `<div style="border:1px solid #fbbf24;background-color:#fffbeb;border-radius:10px;padding:14px 16px;margin:0 0 14px;">
    <div style="font-size:13px;font-weight:700;margin-bottom:8px;color:#b45309;">Needs your attention: ${lines.length} item${lines.length > 1 ? 's' : ''} stalling the loop</div>
    ${rows}
  </div>`;
}

// ── Acceptance recheck (Sprint 3, S3-T4) ───────────────────────────────────
//
// What it answers for the owner: "the things that got marked finished — are
// they actually still finished?" Deliberately BELOW the divider and never
// counted in the top line's issue tally: the recheck runs in shadow mode, and
// a shadow signal that nags before it has earned trust is exactly how a good
// check gets ignored. It states its own status ("watching only") so the owner
// knows a red line here is an observation, not an alarm.
function renderRecheckBlock(recheck) {
  if (!recheck || !recheck.lines || !recheck.lines.length) return '';
  const c = recheck.counts || {};
  const bits = [];
  if (c.pass) bits.push(`${c.pass} still work`);
  if (c.fail) bits.push(`${c.fail} no longer pass their own check`);
  if (c.unverifiable) bits.push(`${c.unverifiable} can't be checked automatically`);
  if (c.skipped) bits.push(`${c.skipped} skipped (being worked on)`);
  // Cards that were in the window but had nothing runnable to check at all.
  // These used to vanish without a trace (autonomous-recheck-core.js's bare
  // `continue`); they are counted, never listed, so the section stays about
  // the work that WAS checked.
  if (c.noCriteria) bits.push(`${c.noCriteria} had no check to run`);
  const rows = recheck.lines.slice(0, 5).map(l =>
    `<div style="font-size:12px;color:#555;margin:0 0 3px;">${esc(l)}</div>`).join('');
  const more = recheck.lines.length > 5
    ? `<div style="font-size:11px;color:#999;margin-top:4px;">+${recheck.lines.length - 5} more</div>` : '';
  return `<div style="border:1px solid #e5e5e5;border-radius:10px;padding:14px 16px;margin:0 0 14px;">
    <div style="font-size:13px;font-weight:700;margin-bottom:6px;">Finished work re-checked: ${esc(bits.join(' · ') || 'nothing to check')}</div>
    ${rows}${more}
    <div style="font-size:11px;color:#999;margin-top:8px;">This is a new check that re-runs each finished job's own test a day later. It is still on trial, so nothing here was reopened, undone, or changed, and nothing on the live site is affected. You do not need to do anything. If a line looks wrong, say so and it gets looked at.</div>
  </div>`;
}

// ── Site health digest (card #364 — owner merge decision 2026-07-26) ───────
// health-check.js used to email its own "BSC Daily"/"BSC URGENT" digest
// separately from this morning email. The owner: "I don't like getting
// emails unless they're urgent. I want things to self handle." health-check.js
// now writes its results to data/audit/health-digest-snapshot.json instead of
// sending mail; autonomous-email.js reads that snapshot and folds it in here
// so there is exactly one scheduled morning email, not two.
// Plain-English translations for recurring health checks (owner mandate
// 2026-08-02: "I can't even tell from any of the descriptions what they are or
// mean"). Keyed by name prefix; unmapped names fall back to the raw name.
// Covers every way the weekly check fails: a refused key, a missing permission, credit run out.
const SECRETS_LINE = 'One of our service accounts failed its check';
const PLAIN_HEALTH = [
  // "Cron failed:" (last-run failure) and "Workflow repeat-failure:" (N-in-a-
  // row failure) are the SAME row family as digest-autofix.js's rowFamilyKey
  // (BRO-232 S4) — sharing this translation makes renderAutofixBlock's own
  // seen-Map dedup (below) collapse them into one line instead of two, since
  // its key is this function's output.
  // BRO-9530: only the workflow name ("Rebuild Reviews Data"), never its " / job / step" tail.
  [/^Cron failed: (.+)/, (m) => `The automated "${workflowOnly(m[1])}" job keeps failing`],
  [/^Workflow repeat-failure: (.+)/, (m) => `The automated "${workflowOnly(m[1])}" job keeps failing`],
  [/^Production page parity/, () => 'Some live show pages do not match their latest critic data'],
  [/^Audience coverage/, () => 'Some shows have audience ratings that never linked up'],
  [/^Sync: baseline drift/, () => 'Shows or reviews may have left the site with no recorded reason'],
  [/^Sync: cast coverage/, () => 'Some shows are missing cast lists'],
  [/^Quality: opening date vs review dates/, () => 'Some shows have an opening date later than their reviews, hiding those reviews'],
  [/^Quality: closing dates being read/, () => 'Some small-theater shows have no closing date and nobody has looked for one'],
  [/^Quality: star-vs-score mismatch/, () => 'A few reviews have a star that does not match what the critic wrote, and the automatic check could not settle them'],
  [/^Quality: extractor vs hand-corrected ratings/, () => 'Our star reader still gets wrong some ratings that were already corrected once'],
  [/^Quality: corpus drift/, () => 'Some data-quality checks are drifting from their baselines'],
  [/^Commercial model drift/, () => 'The commercial (recoupment) model\u2019s estimates shifted'],
  [/^Commercial model: stored vs fresh run/, () => 'Some recoupment percentages are out of date until the model re-runs'],
  [/^Credits: (.+)/, (m) => `${m[1]} scraping credits are running low`],
  [/^Stuck work/, () => 'Some high-priority fix cards have sat paused too long'],
  [/^SEO/, () => 'Google page-speed/search health degraded'],
  [/^Secrets/, () => SECRETS_LINE],
  [/^Data freshness/, () => 'Some open shows are missing a poster, synopsis, or ticket link'],
  [/^Stuck pipeline/, () => 'A data pipeline looks stalled'],
  [/^Progress watch/, () => 'Some review scores are waiting longer than usual to be redone'],
  [/^Data: approved-fix drift/, () => 'Some review fixes you approved were silently undone by a later data update'],
  // Visitor-facing rows the owner-first top block names (2026-09-24 digest
  // rework). Each regex is SPECIFIC to one check: renderAutofixBlock dedups
  // on this function's output, so a broad family regex would collapse
  // distinct rows into one "(xN)" line.
  // Kept short: the first one also becomes the subject-line name.
  [/^Data: reviewed shows missing from shows\.json/, () => 'Reviewed shows missing from the site'],
  [/^Data: T1\/T2 silent review gaps/, () => 'Major-outlet reviews not counted in scores yet'],
  [/^Data: uncollected live review strands/, () => 'Found reviews of running shows not fetched yet'],
  [/^Data: live show with zero critic reviews/, () => 'A running show has no critic reviews on the site'],
  [/^Data: OB closing candidates/, () => 'An Off-Broadway show may have closed'],
  [/^Data: BWW roundup discovery misses near opening/, () => 'A new show\'s review roundup could not be found yet'],
  [/^Data: tour review sweep held/, () => 'Tour reviews stuck on a Broadway page'],
  [/^Data: tour dates need a look/, () => 'A national tour could not be dated automatically'],
  [/^Data: national tours added automatically/, () => 'New national tours were added'],
  [/^Data: tour automation stopped reporting/, () => 'A national-tour job has stopped running'],
  [/^Data: running-tour discovery failed/, () => 'Finding running national tours stopped working'],
  [/^Deploy: production freshness/, () => 'Site updates not reaching the live site'],
  [/^Quality: outlet domain moves/, () => 'A review outlet moved to a new web address'],
  [/^Data quality: cross-outlet attribution drift/, () => 'Some reviews may be credited to the wrong outlet'],
  [/^Data quality: cv-wrongproduction lifetime sweep/, () => 'A review may belong to a different production'],
  [/^Data quality: fulltext-mentions-show lifetime sweep/, () => 'A review may be listed under the wrong show'],
  [/^Data quality: slug-mismatch lifetime sweep/, () => 'Some review links point at a different show'],
  [/^Data quality: revival-unverified lifetime sweep/, () => 'Some shows are not yet confirmed as revivals'],
  [/^Data quality: missed opening-night broadcasts/, () => 'Opening-night emails to subscribers were missed'],
  [/^Data quality: stale announced shows/, () => 'A show still says "announced" after opening'],
  [/^Coverage: adversarial probe/, () => 'A published review has not been picked up yet'],
  [/^Quality: DMARC deliverability/, () => 'Email deliverability reports stopped arriving'],
  [/^Coverage: SERP census recall/, () => 'Finding fewer published reviews than usual'],
  [/^Feedback: needs-manual-review backlog/, () => 'Visitor feedback waiting to be sorted'],
  [/^Feedback: reader reports still open/, () => 'Reader reports open for more than a day'],
  // BRO-7040: the two rows that reached the owner under their raw check names
  // on 2026-11-05. Quality: Show Score gap is refined with show names below.
  [/^Quality: Show Score gap/, () => 'Some shows have no audience score yet'],
  // BRO-9165: closed shows with no Show Score page mapped (Ain't Too Proud, feedback #1239).
  [/^Quality: Show Score unmapped/, () => 'Some past shows are missing their Show Score audience reviews'],
  [/^Quality: Show Score closed shows/, () => 'Some closed shows are showing old Show Score audience ratings, or none'],
  [/^Revenue: affiliate health/, () => 'Ticket-link click numbers look unusual'],
  // BRO-7047: the remaining visitor-classified checks that showed their raw name.
  // One specific regex per check (renderAutofixBlock dedups on this output).
  [/^Data: review-texts checkout coverage/, () => 'Some saved review texts are not available to the scoring jobs'],
  [/^Sync: review-texts vs reviews\.json/, () => 'Saved review texts and the site\u2019s review list disagree'],
  [/^Sync: open show coverage/, () => 'Some open shows are missing reviews or box-office numbers'],
  [/^Sync: phantom show detection/, () => 'The site may list a show that does not exist'],
  [/^Sync: grosses weekEnding/, () => 'Weekly box-office numbers have not updated in over two weeks'],
  [/^Data: UK regional opening dates/, () => 'Some UK regional shows have an opening date later than their first review'],
  [/^Scoring: batch state/, () => 'A review-scoring batch looks stuck'],
  [/^Quality: scored review ratio/, () => 'Too few of the saved reviews have been scored'],
  [/^Quality: missing contentTier/, () => 'Some reviews have no text-quality label, so they may not count'],
  [/^Quality: outlet stub rate/, () => 'An outlet\u2019s reviews are mostly saved as fragments'],
  [/^Quality: outlet invalid-content rate/, () => 'An outlet\u2019s saved reviews are mostly unusable pages'],
  [/^Data quality: provider spend ledger/, () => 'Spending on data services is not being tracked correctly'],
  [/^Data quality: roundup-url-mismatch lifetime sweep/, () => 'Some roundup links may point at the wrong show'],
  [/^Data: OB shows no closing signal can detect/, () => 'Some Off-Broadway shows can no longer be checked for closing'],
  [/^Memory: cloud mirror reconcile failing/, () => 'Behind-the-scenes notes are not syncing between machines'],
  [/^Memory: cloud notes not reaching the Mac/, () => 'Notes written in the cloud are not reaching the owner\u2019s Mac'],
  [/^Data: Tours To You pages not checked/, () => 'Some national-tour pages were not checked'],
  // BRO-7779 rows (scripts/lib/press-night-readiness-gaps.js); main went red without these (BRO-7402 land).
  [/^Press night: openings not watched/, () => 'Some upcoming openings have no press-night watch, so their reviews are not tracked that night'],
  // Retired 2026-11-23 (BRO-8163): the row is gone, but health-check-history.json still carries its name, and the BRO-7047 ratchet reads history.
  [/^Press night: score gate undecided/, () => 'Short runs and special engagements now show a score once three reviews are in'],
  [/^Data: BWW reverse-discovery audit stale/, () => 'The check that finds shows we are missing from BroadwayWorld review roundups has not run lately'],
  [/^Data: closed national tours reopened automatically/, () => 'Closed national tours were reopened automatically'],
  [/^Data: closed national tour lists new dates/, () => 'A closed national tour is listing new dates'],
  [/^Quality: standingCoverage drift/, () => 'The share of reviews found for each show is drifting'],
  [/^Quality: expected critics missing/, () => 'A critic who reviews nearly every opening has no review of a new show yet'],
  [/^Quality: coverageExpectation drift/, () => 'Expected review counts for some shows are drifting'],
  [/^Quality: outlet-heartbeat red flags/, () => 'Some review outlets look like they stopped publishing'],
  [/^Quality: outlet feed staleness/, () => 'Some outlet feeds have not updated in a while'],
  // BRO-8152: this queue is cleared by the daily automatic check (commercial-pending-daily.yml), never a person.
  [/^Commercial pending-review queue/, () => 'Profitability research results are waiting for the daily automatic check'],
  [/^Commercial: rows held for a person/, () => 'Some profitability research results need a closer look; a fix worker is settling them'],
  [/^Commercial model: Boring Waltz fit/, () => 'The weekly analyst check on the recoupment model needs a look'],
  [/^Commercial model: running-show bar revisit/, () => 'Some running shows\u2019 recoupment estimates need a fresh look'],
  [/^Commercial: season share cards/, () => 'Season share cards for the commercial page are out of date'],
  [/^Cookies: expiration/, () => 'A scraper login cookie is about to expire'],
  [/^CWV: performance/, () => 'The site is loading slower than it should'],
  [/^Data: published scores outside the critic.s rating/, () => 'Some published scores contradict the critic\u2019s own rating'],
  [/^Data: early publish dates awaiting page-date recheck/, () => 'Some reviews have publish dates that need rechecking'],
  [/^Data: duplicate-flag leaks/, () => 'A good review may have been dropped as a duplicate'],
  [/^Data: stale-slot squatters/, () => 'A review slot for this year is held by another production'],
  // BRO-7040: family fallbacks for check names that carry a file or job name.
  // Specific rows above win (first match); these only catch what would otherwise
  // reach the owner as "Freshness: audit/same-title-confusion.json".
  [/^Freshness: (.+)/, (m) => `${capFirst(humanizeCheckTarget(m[1]))} has not refreshed on schedule`],
  [/^Push verify: (.+)/, (m) => `An update to ${humanizeCheckTarget(m[1])} may not have reached the site`],
  [/^Cron: failing every scheduled run/, () => 'A scheduled job has failed on every run'],
  [/^Cron: (.+)/, (m) => `The scheduled "${m[1]}" job is not running on time`],
  [/^Pipeline: (.+)/, (m) => `The ${humanizeCheckTarget(m[1])} update did not finish cleanly`],
];

function workflowOnly(raw) { return String(raw).split(' / ')[0].replace(/\.json\b/g, ' data').trim(); }

function capFirst(t) { return t.charAt(0).toUpperCase() + t.slice(1); }

// "audit/same-title-confusion.json" -> "same title confusion data"; "weekly-grosses" -> "weekly grosses".
function humanizeCheckTarget(raw) {
  const stem = String(raw).split('/').pop().replace(/\.json$/i, '');
  const words = stem.replace(/[-_]+/g, ' ').trim();
  return /\.json$/i.test(String(raw)) ? `${words} data` : words;
}

// "midnight-2026" -> "Midnight", "parcel-from-america-2026" -> "Parcel From America".
function prettyShowSlug(id) {
  const words = String(id || '').trim().replace(/-(?:19|20)\d\d$/, '').replace(/-(?:off-west-end|off-broadway|broadway|west-end|regional)$/, '').split('-').filter(Boolean);
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

// Rows whose message carries the thing the owner cares about (the show names).
// Returns null to fall back to the static line.
function plainHealthFromMessage(name, message) {
  const msg = String(message || '');
  // BRO-9530: name the critic and show, and the failing job, so a fix that stalls is recognisable.
  if (/^Quality: expected critics missing/.test(name)) {
    // "...automatically): The Times (UK) on Show A: why. TheaterMania on Show B: why."
    const cut = msg.includes('): ') ? msg.indexOf('): ') + 3 : msg.includes(': ') ? msg.indexOf(': ') + 2 : -1;
    const body = cut < 0 ? '' : msg.slice(cut);
    const pairs = body ? [...body.matchAll(/(?:^|\.\s+)([A-Z][^:;]*?) on ([^;]+?):\s+(?=[a-z])/g)].map((x) => `${x[1].trim()} on ${x[2].trim()}`) : [];
    if (!pairs.length) return null;
    const n = Number((msg.match(/^(\d+) usual-critic/) || [])[1]) || pairs.length;
    const named = pairs.slice(0, 2);
    const more = n - named.length;
    return `No review yet from ${named.join(', or ')}${more > 0 ? ` (and ${more} more like it)` : ''}`;
  }
  if (/^Data freshness: shows missing poster/.test(name)) {
    const n = Number((msg.match(/^(\d+) open show/) || [])[1]);
    return n > 1 ? `${n} open shows are missing a poster, synopsis, or ticket link` : null;
  }
  if (/^Sync: baseline drift/.test(name)) {
    // BRO-10319: say what was lost. "Fewer shows/reviews than yesterday" was printed for one page that lost 5 of 5,
    // on days the site had gained hundreds. The baseline is the last clean data check, not always yesterday.
    // health-check.js joins every loss it finds, so say each one: a drop in open shows must not hide behind one page.
    const said = [];
    const shows = msg.match(/Shows dropped: (\d+) vs baseline (\d+)(?: \((\d+) retired)?/);
    if (shows) { const n = shows[2] - shows[1] - (shows[3] || 0); said.push(`${n} show page${n === 1 ? '' : 's'} left the site with no recorded reason`); }
    const open = msg.match(/Open shows dropped by (\d+)/);
    if (open) said.push(`${open[1]} show${open[1] === '1' ? '' : 's'} stopped being listed as playing with no recorded closing`);
    const all = msg.match(/Reviews dropped: (\d+) vs baseline (\d+)/);
    if (all) said.push(`the site has ${Number(all[2]) - Number(all[1])} fewer reviews than at its last clean check`);
    const m = msg.match(/(\d+) show\(s\) lost many of their reviews: ([^;]*)/);
    const list = m ? [...m[2].matchAll(/([a-z0-9-]+) (\d+) to (\d+)/g)].slice(0, 2).map((x) => `${prettyShowSlug(x[1])}, ${x[2]} to ${x[3]}`) : [];
    if (list.length) said.push(`${m[1] === '1' ? 'one show page' : `${m[1]} show pages`} lost most of ${m[1] === '1' ? 'its' : 'their'} reviews with no recorded reason (${list.join('; ')})`);
    if (!said.length) return null;
    const line = said.join(', and ');
    return line.charAt(0).toUpperCase() + line.slice(1);
  }
  if (/^Data quality: cv-wrongproduction lifetime sweep/.test(name)) {
    // Both numbers from the same "(N total across M shows)" scope.
    const m = msg.match(/(\d+) total across (\d+) show/);
    return m && Number(m[1]) > 1 ? `${m[1]} reviews across ${m[2]} show${m[2] === '1' ? '' : 's'} may belong to a different production` : null;
  }
  if (/^Secrets: health/.test(name)) {
    // "may be expiring" named no key and was wrong when a key only lacked a permission (Sentry, 2027-01-01).
    const m = msg.match(/^Last check FAILED \([^)]*\): (.+)$/);
    return m ? `${SECRETS_LINE} (${m[1]})` : null;
  }
  if (/^Cron: failing every scheduled run/.test(name)) {
    // Everything after the failing list (switched off, passed when re-run, lookups) is not failing. Counting those
    // names told the owner "5 jobs have failed on every run" on 2026-12-28, when 1 had (BRO-10187).
    const failing = msg.split(/\.\s+\d+ (?:disabled on purpose|passed when re-run|lookup)/)[0];
    const total = Number((msg.match(/^(\d+) of \d+ scheduled/) || [])[1]) || 0;
    const jobs = [...failing.matchAll(/([a-z0-9-]+)\.ya?ml\b/g)].map((x) => x[1].replace(/-/g, ' '));
    if (!jobs.length) return null;
    const n = Math.max(total, jobs.length); // the message names at most 10
    return n === 1 ? `The scheduled "${jobs[0]}" job has failed on every run` : `${n} scheduled jobs have failed on every run, including "${jobs[0]}"`;
  }
  if (/^Quality: Show Score gap/.test(name)) {
    const m = msg.match(/^(\d+) opened show\(s\).*\(([^)]*)\)/);
    if (!m) return null;
    const total = Number(m[1]);
    const shown = m[2].split(',').map((x) => x.trim()).filter((x) => x && x !== '...').map(prettyShowSlug);
    if (!shown.length) return null;
    if (total === 1) return `${shown[0]} has no audience score yet`;
    if (total <= shown.length) return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]} have no audience score yet`;
    return `${shown.join(', ')} and ${total - shown.length} more have no audience score yet`;
  }
  return null;
}
function plainHealthLine(name, message) {
  // BRO-5669: owner-login-dependent sources (lib/login-sources.js). The row
  // name after the prefix is already the plain sentence.
  const login = String(name).match(/^Login expired:\s*(.+)$/);
  if (login) return login[1];
  const fromMsg = message ? plainHealthFromMessage(String(name), message) : null;
  if (fromMsg) return fromMsg;
  for (const [re2, fn] of PLAIN_HEALTH) { const m = String(name).match(re2); if (m) return fn(m); }
  return String(name);
}

// Which health rows the email reports on. Kept pure + exported (CLAUDE.md §15)
// so digest-content-invariants asserts against the SAME selection the renderer
// uses. Since Digest v3 there is no row budget: every issue is listed because
// every issue is being auto-fixed — the list IS the fix report, not a to-do.
function selectHealthRows({ errors = [], warns = [] } = {}) {
  const errs = Array.isArray(errors) ? errors : [];
  const warnings = Array.isArray(warns) ? warns : [];
  return {
    rows: [...errs.map(e => ({ ...e, kind: 'error' })), ...warnings.map(w => ({ ...w, kind: 'warn' }))],
    hiddenWarns: 0,
  };
}

// Scoreboard table — the owner's "original format" (his Jul 22 email): one row
// per category, icon + pass state, zero prose. Categories derive from the
// check-name prefix before ":" ("Quality: corpus drift" → Quality).
function renderHealthScoreboard(health) {
  const { rows } = selectHealthRows({ errors: health.errors, warns: health.warns });
  const byCat = new Map();
  for (const r of rows) {
    if (!r || !r.name) continue;
    const cat = String(r.name).split(':')[0].trim() || 'Other';
    const cur = byCat.get(cat) || { errors: 0, warns: 0 };
    cur[r.kind === 'error' ? 'errors' : 'warns']++;
    byCat.set(cat, cur);
  }
  const tr = (icon, label, right, color) => `<tr>
    <td style="padding:6px 10px;border-bottom:1px solid #eee;font-size:13px;color:#333;">${icon} ${esc(label)}</td>
    <td style="padding:6px 10px;border-bottom:1px solid #eee;font-size:13px;text-align:right;color:${color};font-weight:700;">${esc(right)}</td>
  </tr>`;
  const rowsHtml = [...byCat.entries()].map(([cat, c]) =>
    c.errors ? tr('\u274c', cat, `${c.errors + c.warns} issue${c.errors + c.warns === 1 ? '' : 's'}`, '#dc2626')
             : tr('\u26a0\ufe0f', cat, `${c.warns} issue${c.warns === 1 ? '' : 's'}`, '#b45309')).join('');
  const passed = Number(health.passedCount);
  const passedRow = Number.isFinite(passed) && passed > 0
    ? tr('\u2705', 'Everything else', `${passed} checks passed`, '#16a34a') : '';
  return `<div style="border:1px solid #e5e5e5;border-radius:10px;overflow:hidden;margin:0 0 14px;">
    <table style="border-collapse:collapse;width:100%;">
      <tr><td style="padding:6px 10px;font-size:11px;color:#999;text-transform:uppercase;">Category</td><td style="padding:6px 10px;font-size:11px;color:#999;text-transform:uppercase;text-align:right;">Status</td></tr>
      ${rowsHtml}${passedRow}
    </table>
  </div>`;
}

// "Automation queue" block — one line per issue with its auto-fix status
// (renamed from "Being fixed automatically" by the BRO-286 honesty fix;
// scripts/lib/digest-content-invariants.js checks for this exact header
// text, so keep them in sync on any future rename). NO buttons, NO asks
// (owner, 2026-08-02: "Just have a Claude session fix them"). rows come from
// digest-autofix's annotated plan; health rows the plan didn't cover
// (shouldn't happen) degrade to a bare plain-English line.
const AUTOFIX_STATE_LABEL = {
  // BRO-286 honesty (settles the task #1311/#1220 class): 'dispatched' means
  // a launch was ATTEMPTED \u2014 the spawn is detached and its journal entry
  // lands after this email renders, so the truthful claim is "launched,
  // verified tomorrow", never "being fixed, nothing for you to do". The
  // next-day verification is real: attempt-memory folds the dispatch
  // ledger's job outcome into card-pass/card-fail, and the throughput +
  // canary rows surface a dead pipeline.
  'dispatched': ['\u{1f527}', 'fix session launched \u2014 tomorrow\u2019s digest verifies it actually ran'],
  'in-progress': ['\u{1f527}', 'a live fix session is on it (liveness-checked this run)'],
  'queued': ['\u23f3', 'tracker filed \u2014 dispatches on the next automated pass'],
  'card-filed': ['\u23f3', 'tracker filed \u2014 dispatches on the next automated pass'],
  // BRO-7520: over the cloud filer's daily cap; no card yet, the next run files it.
  'file-next-run': ['\u23f3', 'fix card is filed on the next automated run (this run\u2019s filing limit was reached)'],
  'card-failed': ['\u26a0\ufe0f', 'tracker filing FAILED \u2014 nothing is working on this yet; retries tomorrow'],
  'acknowledged': ['\u2139\ufe0f', 'already tracked with a known resolve-by date \u2014 no new card needed'],
  // BRO-5099: router notice for a condition that already has a Linear card.
  'tracked': ['\u2139\ufe0f', 'already has a tracking card \u2014 no new card needed'],
  // BRO-4487: first seen under 3 days ago. Most of these clear on their own
  // (88 of 154 resolved alert conditions did within 3 days), so no card yet.
  'watching': ['\u{1f440}', 'being watched \u2014 a fix card is filed if it is still here after 3 days'],
  // Attempt-memory (task #843): same fixed content failed twice unchanged —
  // never redispatched blind, needs a human look at the card itself.
  'parked': ['\u23f8\ufe0f', 'kept failing the same way \u2014 parked, needs a manual look'],
  // BRO-6632: every recent dispatch was refused before a job started, so no
  // fix ever ran; told apart from 'parked' (fixes ran and failed).
  'launch-refused': ['\u23f8\ufe0f', 'automatic fix could not start \u2014 the launch was refused every time'],
  // Liveness gate (task #940): the task list said in_progress but neither a
  // live cmux workspace nor an open headless job backs that claim right
  // now \u2014 the session that was working it may have died silently. Never
  // say "working on it" without proof; this is the honest downgrade.
  'no-live-session': ['\u23f8\ufe0f', 'marked in progress but no live session was found \u2014 worth a look'],
};
// Loop-wide dead-fleet honesty (task #1220/BRO-230). Every row-level label in
// AUTOFIX_STATE_LABEL is optimism ABOUT THAT ONE ROW: "dispatched" means a
// launch was attempted, "in-progress" (post-liveness-gate) means a live
// session was actually found. Neither says anything about whether launches
// are completing AT ALL across the fleet — a logged-out CLI dispatches every
// job "successfully" and every row still reads "fix session launched" while
// the real fix rate is zero (the 2026-08-10 incident: 13 near-identical
// digests under this exact banner). health-check.js's "Autofix: jobs
// actually succeeding" row (scripts/lib/autofix-effectiveness.js) is the one
// signal that reads OUTCOMES across the whole fleet instead of one row's
// dispatch attempt; when it lands in health.errors the loop itself is dead,
// and every per-row "launched"/"queued" claim below needs that context.
function autofixLoopDeadMessage(health) {
  const row = (health && Array.isArray(health.errors) ? health.errors : [])
    .find((e) => e && e.name === AUTOFIX_EFFECTIVENESS_CHECK_NAME);
  return row ? (row.message || 'Auto-fix loop is DEAD.') : null;
}

function renderAutofixBlock(autofixRows, loopDeadMessage = null) {
  // 'decision' rows are genuine judgment calls (task #843) — they belong ONLY
  // in the "Needs your attention" card with a button, never here (this block
  // would otherwise mislabel them as an in-flight auto-fix). Task #1641: also
  // drop any row whose name STARTS WITH a forbidden heading (verbatim
  // prefix match, same as the queued-title filter — digest-autofix.js's
  // planAutofix copies q.title into row.name unchanged for queued rows, so
  // this catches the same string form) — defense in depth so a second
  // consumer of an unfiltered `queued` array can't reintroduce
  // "T1 Coverage Scoreboard"/"Deployed coverage" the way
  // send-morning-digest.js's queuedForAutofix did. NOT source-agnostic: a
  // caller that wraps or prefixes the name (e.g. "BSC Daily: T1 Coverage
  // Scoreboard") would bypass this — it guards the exact shape the queued
  // path produces today, not every conceivable future shape.
  let rows = (autofixRows || []).filter(r => r && r.name && r.state !== 'decision' && r.state !== 'info'
    && !QUEUED_TELEMETRY_BLOCKLIST.some((re) => re.test(String(r.name))));
  if (!rows.length) return '';
  // Two checks can share a plain-English translation (e.g. two "Stuck work:"
  // variants) — collapse them so the owner never reads the same sentence twice.
  const seen = new Map();
  for (const r of rows) {
    const key = plainHealthLine(r.name);
    if (seen.has(key)) seen.get(key).dupCount = (seen.get(key).dupCount || 1) + 1;
    else seen.set(key, r);
  }
  rows = [...seen.values()];
  const lines = rows.map(r => {
    const [icon, label] = AUTOFIX_STATE_LABEL[r.state] || ['\u23f3', 'queued'];
    const attemptNote = r.state === 'dispatched' && r.attempt > 1 ? ` (attempt ${r.attempt})` : '';
    // BRO-3427: a folded row's r.name is just the FIRST affected show \u2014 show
    // the condition (r.title, minus the "BSC Daily: " prefix) plus the fold
    // count instead, so the owner sees "N shows", not one arbitrary show
    // standing in for all of them.
    const foldedCount = Array.isArray(r.affected) && r.affected.length > 1 ? r.affected.length : 0;
    const displayName = foldedCount
      ? `${plainHealthLine(r.title && r.title.startsWith(BSC_DAILY_TITLE_PREFIX) ? r.title.slice(BSC_DAILY_TITLE_PREFIX.length) : r.name)} (${foldedCount} ${r.affectedNoun || 'shows'})`
      : plainHealthLine(r.name);
    return `<div style="margin:0 0 6px;">
      <div style="font-size:13px;color:#333;">${icon} ${esc(displayName)}${r.dupCount ? ` (\u00d7${r.dupCount})` : ''}</div>
      <div style="font-size:11px;color:#999;margin:1px 0 0 22px;">${esc(label)}${attemptNote}</div>
    </div>`;
  }).join('');
  // Header claims exactly what is proven: trackers exist
  // and launches were attempted; whether they RAN is verified by tomorrow's
  // throughput/canary rows \u2014 never "nothing for you to do" on faith (#1311).
  // Task #1220/BRO-230: that promise is only honest when the fleet-wide
  // effectiveness check hasn't already proven it false. When it has, say so
  // here instead of repeating "launched" for rows nothing will actually run.
  const header = loopDeadMessage
    ? `\u26a0\ufe0f Automation queue \u2014 the auto-fix loop looks DEAD, so these are FILED but likely NOT running: ${esc(loopDeadMessage)}`
    : 'Automation queue \u2014 filed and launched; tomorrow\u2019s digest verifies each one ran';
  return `<div style="border:1px solid ${loopDeadMessage ? '#fca5a5' : '#e5e5e5'};background-color:${loopDeadMessage ? '#fef2f2' : '#fff'};border-radius:10px;padding:14px 16px;margin:0 0 14px;">
    <div style="font-size:13px;font-weight:700;margin-bottom:8px;${loopDeadMessage ? 'color:#b91c1c;' : ''}">${header}</div>
    ${lines}
  </div>`;
}

// Queued owner-router lines that are pure internal telemetry never belong in
// the owner email (mandate 2026-08-02) — everything else renders as a
// "Needs your attention" card. Task #1641: deliberately NOT derived from
// digest-content-invariants.js's full FORBIDDEN_HEADINGS list — that was
// tried and reverted (codex adversarial finding) for two reasons: (1) that
// list is HTML-invariant text, so its one entity-escaped entry
// ('Fixes &amp; features merged') would never match a queued item's raw,
// unescaped `title`, a silent no-op false sense of coverage; (2) it would
// couple queue-input filtering to four unrelated display headings
// ('Closing soon'/'Score drift'/'Backlog drain'/'Fixes & features merged')
// that no queued source has ever emitted, silently dropping a legitimate
// future queued item that happened to start with one of those words. This
// list stays scoped to what routeAlert's disposition:'digest' path actually
// produces today (scripts/audit-opening-night-coverage.js's
// 't1-coverage:scoreboard' and scripts/audit-deployed-coverage.js) — add a
// new entry here explicitly if a new mandate-deleted heading starts
// reaching the email through the queued path.
const QUEUED_TELEMETRY_BLOCKLIST = [/^T1 Coverage/i, /^Deployed coverage/i];

// Single choke point for stripping forbidden-telemetry rows out of a queued
// list — used both here (display) and by send-morning-digest.js (before the
// list feeds planAutofix), so a third render path can't reintroduce them by
// reading health.queued directly.
function filterForbiddenQueued(queued) {
  return (queued || []).filter((q) => q && !QUEUED_TELEMETRY_BLOCKLIST.some((re) => re.test(String(q.title || ''))));
}

// "Needs your attention" cards — queued rows that are genuine owner
// decisions. Extracted from renderHealthDigestBlock (2026-09-24 digest
// rework) so send-morning-digest.js can lift owner decisions to the TOP of
// the email while the rest of the health block moves under "Technical
// details". Same markup, same mandates as before.
function renderNeedsAttentionBlock(queued) {
  // Receipts (BRO-5481) are never a card with a button, whichever caller got here.
  const validQueued = filterForbiddenQueued((Array.isArray(queued) ? queued : []).filter((q) => q && !(q.info === true && q.decision !== true)));
  const safeUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null);
  const clip = (s2, n) => { const t = String(s2); return t.length > n ? `${t.slice(0, n - 1)}\u2026` : t; };
  // Owner mandate 2026-08-02 (second half, stated twice): anything that still
  // needs the human MUST carry a one-click action — "If something TRULY needs
  // approval, give me a link to click Approve so I can move on with my life."
  // composeDigestEmail attaches q.actionUrl (signed dispatch link, same HMAC
  // machinery as the API's approve/dispatch flow); prose-only cards are a
  // regression the content invariant now catches.
  // BRO-7075: one bold title, ONE plain sentence (the question if there is one,
  // else the description; they used to print both and read as the same text
  // twice), then buttons. No raw links or URLs are ever printed.
  const btn = (href, label, bg) => `<a href="${esc(href)}" style="display:inline-block;font-size:15px;font-weight:700;color:#fff;background-color:${bg};text-decoration:none;padding:9px 18px;border-radius:8px;margin:0 8px 0 0;">${label}</a>`;
  return validQueued.length
    ? `<div style="border:1px solid #e5e5e5;border-radius:10px;padding:14px 16px;margin:0 0 14px;">
        <div style="font-size:16px;font-weight:700;margin-bottom:8px;">Needs your attention</div>
        ${validQueued.map(q => {
          const href = safeUrl(q.url);
          const action = safeUrl(q.actionUrl);
          const question = q.decisionPrompt ? clip(String(q.decisionPrompt).replace(/^Decision needed:\s*/i, ''), 220) : '';
          const detail = question || (q.description ? clip(q.description, 160) : '');
          return `<div style="margin:0 0 14px;">
            <div style="font-size:15px;font-weight:700;color:#111;margin:0 0 4px;">${esc(clip(q.title || '(untitled)', 110))}</div>
            ${detail ? `<div style="font-size:15px;color:${question ? '#b45309' : '#333'};margin:0 0 8px;">${esc(detail)}</div>` : ''}
            <div>${href ? btn(href, 'Open', '#1d4ed8') : ''}${action ? btn(action, 'Dispatch a fix \u2192', '#16a34a') : ''}</div>
          </div>`;
        }).join('')}</div>`
    : '';
}

function renderHealthDigestBlock(health, autofixRows = null, loopDeadMessageOverride = null, { omitQueued = false } = {}) {
  if (!health) return '';
  const errors = Array.isArray(health.errors) ? health.errors : [];
  const warns = Array.isArray(health.warns) ? health.warns : [];
  const queued = Array.isArray(health.queued) ? health.queued : [];
  const urgent = errors.length > 0;
  const autoFixedNote = health.autoFixedCount > 0
    ? `<div style="font-size:12px;color:#16a34a;margin-top:8px;">${health.autoFixedCount} auto-fixed overnight</div>` : '';
  const asOf = health.generatedAt
    ? `<div style="font-size:11px;color:#999;margin-top:6px;">as of ${esc(String(health.generatedAt).slice(0, 16).replace('T', ' '))} UTC</div>` : '';
  const queuedHtml = omitQueued ? '' : renderNeedsAttentionBlock(queued);

  const header = `<div style="border:1px solid ${urgent ? '#fca5a5' : '#e5e5e5'};background-color:${urgent ? '#fef2f2' : '#fff'};border-radius:10px;padding:14px 16px;margin:0 0 14px;">
    <div style="font-size:15px;font-weight:700;${urgent ? 'color:#dc2626;' : ''}">${errors.length} error${errors.length === 1 ? '' : 's'}, ${warns.length} warning${warns.length === 1 ? '' : 's'}${health.consecutiveErrorDays > 1 ? ` <span style="color:#999;font-weight:400;font-size:12px;">(day ${health.consecutiveErrorDays} of consecutive errors)</span>` : ''}</div>
    ${autoFixedNote}${asOf}
  </div>`;

  if (!errors.length && !warns.length) {
    return `${header}${queuedHtml}`;
  }
  const { rows } = selectHealthRows({ errors, warns });
  const plan = autofixRows || rows.map(r => ({ name: r.name, state: 'queued', taskId: null }));
  // Task #1220/BRO-230 (ship-check adversarial finding): a caller running on
  // the same machine as the dispatch ledger (send-morning-digest.js) knows
  // the loop's real state more reliably than this `health` object ever can
  // (health.errors only carries this signal when health-check.js itself ran
  // somewhere the ledger is visible, which in steady state is nowhere) — let
  // that caller's own assessment win so the top summary line and this block
  // can never contradict each other.
  const loopDeadMessage = loopDeadMessageOverride || autofixLoopDeadMessage(health);
  return `${header}${renderHealthScoreboard(health)}${renderAutofixBlock(plan, loopDeadMessage)}${queuedHtml}`;
}

// ── Owner-first view (2026-09-24 digest rework) ─────────────────────────────
// Owner: "they're almost all confusing and un-actionable and annoying" and
// "Clearly our site is not a strong system ... if I get updates like this
// every morning!" The email led with red rows that were the automation fleet
// monitoring itself. The owner needs three answers, in this order:
//   1. Is the site working for visitors?  (visitor-facing health rows only,
//      classified by lib/digest-audience.js; unknown checks count as visitor)
//   2. Is there anything only I can decide?  (decisions with one-click links,
//      approvals, and finished work parked for review)
//   3. Briefly, what did the automation do?
// Everything else collapses to ONE neutral "Behind the scenes" line, and the
// full technical report moves below a "Technical details" heading.
// Pure; send-morning-digest.js's buildSubject and buildHtml both read it so
// the subject line and the top block can never disagree.
//
// Honesty rules (adversarial review of the first cut):
//   - Visitor WARNINGS are shown with their plain description too; some of
//     them hide content from visitors (e.g. a stale data file whose consumer
//     has a staleness guard). A warning-only day is "mostly OK", never "OK".
//   - Any "being fixed" claim is per ROW, from that row's verified execution
//     state (same vocabulary as AUTOFIX_STATE_LABEL above): only a
//     liveness-checked 'in-progress' row may be called "being worked on"; a
//     'dispatched' launch is an unconfirmed attempt; failed/parked/
//     no-live-session rows say plainly that nothing is fixing them.
const OWNER_TOP_MAX_ROWS = 5;
const OWNER_FIX_STATUS = {
  'in-progress': 'a fix session is working on it now',
  'dispatched': 'fix attempt launched, not confirmed yet',
  'queued': 'queued for an automatic fix, not started yet',
  'card-filed': 'queued for an automatic fix, not started yet',
  'acknowledged': 'already tracked, with a known fix date',
  'tracked': 'already has a tracking card',
  'card-failed': 'not being fixed automatically yet',
  'parked': 'automatic fixes kept failing; not being fixed automatically',
  'launch-refused': 'automatic fix could not start; not being fixed automatically',
  'no-live-session': 'fix attempt not confirmed (no live session found)',
  'watching': 'being watched; a fix is queued if it is still here after 3 days',
  'file-next-run': 'a fix ticket is filed on the next automatic run',
};

// BRO-5430 (owner, 2026-10-16: "I hate getting emailed about issues that can
// be fixed just by me pasting it into a Claude session"): states where the
// automation already owns the row. 'watching' has no card yet but files one
// itself if the row is still there after 3 days; a watching visitor ERROR
// stays listed (a fixable one never waits, see digest-autofix's gate, so one
// still watching is an owner/Mac row). These rows leave the owner's top block
// and subject; the wording never calls them "being fixed". Everything else
// (parked, card-failed, no-live-session, no matching row, or a dead loop)
// means nothing is fixing it, so it stays listed.
const OWNER_HANDLED_STATES = new Set(['watching', 'file-next-run', 'queued', 'card-filed', 'dispatched', 'in-progress', 'tracked', 'acknowledged']);

function findAutofixRow(row, autofixRows) {
  if (!Array.isArray(autofixRows) || !row || !row.name) return null;
  return autofixRows.find((r) => r && (r.name === row.name
    || (Array.isArray(r.affected) && r.affected.some((a) => a && a.name === row.name)))) || null;
}

// Plain status for one visitor row. Never optimistic without row evidence.
function ownerFixStatus(row, autofixRows, loopDead = false) {
  if (loopDead) return 'not being fixed automatically right now (automatic fixing looks stalled)';
  const r = findAutofixRow(row, autofixRows);
  if (!r) return 'no automatic fix confirmed';
  return OWNER_FIX_STATUS[r.state] || 'no automatic fix confirmed';
}

function countSectionItems(section) {
  if (!section) return 0;
  const items = (Array.isArray(section.items) ? section.items : []).filter(Boolean).length;
  const more = Number(section.moreCount) > 0 ? Number(section.moreCount) : 0;
  return items + more;
}

// Identity for de-duplicating one Linear issue that shows up in more than
// one owner channel (an awaiting-owner issue can also sit In Review).
function ownerItemKey(it) {
  return String((it && (it.url || it.title)) || '');
}

// "Nov 3" in the owner's timezone (America/New_York) for a since-date.
function shortDateET(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric' }).format(new Date(t));
}
function isMondayET(nowMs) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(new Date(nowMs)) === 'Mon';
}
// firstSeen older than the 1970 seed is a real date; the seed means "was already there when tracking began".
function realFirstSeen(iso) {
  const t = Date.parse(iso);
  return Number.isFinite(t) && iso !== LEGACY_SEED ? iso : null;
}

function buildOwnerView({
  health = null, autofixRows = null, needsYou = null, awaitingOwner = null, inReviewBacklog = null, loopDead = false,
  nowMs = Date.now(), inboxCheck = null, projectAsks,
} = {}) {
  const split = splitHealthByAudience(health);
  const allQueued = filterForbiddenQueued(Array.isArray(health?.queued) ? health.queued : []);
  // BRO-5481: receipts (`info`, unless the row is also a decision) are told as
  // one FYI line and never counted as decisions or shown with a button.
  const isInfoRow = (q) => q.info === true && q.decision !== true;
  const infoQueued = allQueued.filter(isInfoRow);
  const queued = allQueued.filter((q) => !isInfoRow(q));
  // With autofix rows, main() has already narrowed health.queued to genuine
  // decisions (state:'decision'). Without them (autofix failed before
  // compose) only rows explicitly marked decision:true are decisions; the
  // rest are technical and stay under Technical details.
  const decisionQueuedAll = Array.isArray(autofixRows) ? queued : queued.filter((q) => q.decision === true);
  // A health row that names a Linear card (its text cites BRO-N) which the
  // owner already sees as a decision card is the same ask rendered twice
  // (BRO-5433: the Mezzanine token row and BRO-5235). Exact id match only; a
  // fuzzy text match could hide a different, real decision.
  const decisionCardIds = new Set([
    ...(Array.isArray(needsYou?.items) ? needsYou.items : []),
    ...(Array.isArray(needsYou?.cardUrls) ? needsYou.cardUrls.map((url) => ({ url })) : []),
    ...(Array.isArray(needsYou?.heldCardUrls) ? needsYou.heldCardUrls.map((url) => ({ url })) : []),
  ].map((it) => String((it && (it.title || it.url)) || '').match(/\bBRO-\d+\b/i))
    .filter(Boolean).map((m) => m[0].toUpperCase()));
  const coveredByCard = (q) => {
    if (!decisionCardIds.size) return false;
    const text = `${q.title || ''}\n${q.description || ''}\n${q.decisionPrompt || ''}\n${JSON.stringify(q.fields || [])}`;
    const ids = text.match(/\bBRO-\d+\b/gi) || [];
    return ids.some((id) => decisionCardIds.has(id.toUpperCase()));
  };
  const decisionQueued = decisionQueuedAll.filter((q) => !coveredByCard(q));
  const otherQueued = Array.isArray(autofixRows) ? [] : queued.filter((q) => q.decision !== true);
  // Parked in review (BRO-3376): finished work waiting on the owner WITHOUT
  // an opt-in marker. It is owner work, so it counts toward "N for you";
  // items already listed under awaitingOwner are dropped so one issue is
  // never counted (or shown) twice.
  let reviewQueue = null;
  if (inReviewBacklog) {
    // needsYou too (BRO-3444): it now carries Linear DECISION NEEDED cards,
    // which can also sit In Review.
    const seen = new Set([
      ...(Array.isArray(awaitingOwner?.items) ? awaitingOwner.items : []),
      ...(Array.isArray(needsYou?.items) ? needsYou.items : []).filter((it) => it && it.url),
      // Hidden past the shown cap too (moreCount), or a decision card that
      // also sits In Review counts twice.
      ...(Array.isArray(needsYou?.cardUrls) ? needsYou.cardUrls : []).map((url) => ({ url })),
      // BRO-9896: asks still in their chat-first wait are not listed under any heading.
      ...(Array.isArray(needsYou?.heldCardUrls) ? needsYou.heldCardUrls : []).map((url) => ({ url })),
    ].filter(Boolean).map(ownerItemKey));
    const items = (Array.isArray(inReviewBacklog.items) ? inReviewBacklog.items : [])
      .filter((it) => it && !seen.has(ownerItemKey(it)));
    const moreCount = Number(inReviewBacklog.moreCount) > 0 ? Number(inReviewBacklog.moreCount) : 0;
    if (items.length || moreCount) reviewQueue = { ...inReviewBacklog, items, moreCount };
  }
  const decisions = decisionQueued.length + countSectionItems(needsYou) + countSectionItems(awaitingOwner)
    + countSectionItems(reviewQueue);
  // BRO-10468: mail, drafts and project-chat questions wait on the owner as much as a Linear decision does.
  const otherWaiting = require('./waiting-on-owner.js').otherWaiting({ inboxCheck, projectAsks, now: new Date(nowMs),
    shownItems: [...[needsYou, awaitingOwner, reviewQueue].flatMap((x) => (x && Array.isArray(x.items) ? x.items : [])),
      ...(Array.isArray(needsYou?.cardUrls) ? needsYou.cardUrls : []).map((url) => ({ url })), ...decisionQueued.map((q) => ({ title: `${q.title || ''} ${q.description || ''}` }))] });
  const staleApprovals = Array.isArray(awaitingOwner?.items) ? awaitingOwner.items.filter((i) => i && i.stale).length : 0;
  const rows = Array.isArray(autofixRows) ? autofixRows.filter((r) => r && r.state !== 'decision' && r.state !== 'info') : null;
  const internalCount = split.internal.errors.length + split.internal.warns.length;
  const visitorCount = split.visitors.errors.length + split.visitors.warns.length;
  // Errors first, then warnings; plain names de-duplicated (two rows that
  // share a plain-English line read as one problem).
  // A merged plain line is handled only when every row behind it is.
  const byPlain = new Map();
  // BRO-7040: a WARNING stays out of the email until it has lasted
  // SETTLE_HOURS (errors never wait; a row with no first-seen date is shown).
  let settling = 0;
  const settlingNames = [];
  const shownNames = [];
  // BRO-9530: every still-open row by its message-free line, so a row whose open text is built from
  // its message (critic names, counts) still blocks a same-name sibling from "cleared".
  const openStatic = new Set();
  // BRO-9840: how many separate times this row has appeared; only a returning row says so.
  const returnsOf = (name) => { const rec = rowRecord(health && health.rowHistory, name); return rec && rec.times > 1 ? { times: rec.times, firstEver: shortDateET(rec.firstEver) } : {}; };
  for (const [severity, list] of [['error', split.visitors.errors], ['warn', split.visitors.warns]]) {
    for (const r of list) {
      openStatic.add(plainHealthLine(r.name));
      if (isSettling(r, severity, nowMs)) { settling++; settlingNames.push(r.name); continue; }
      shownNames.push(r.name);
      const plain = plainHealthLine(r.name, r.message);
      // BRO-5669: an expired login can only be fixed by the owner, so no
      // autofix row may ever demote it to "handled" ("all with automation").
      const loginRow = r.loginSource === true || /^Login expired:/.test(String(r.name));
      const fix = loopDead || loginRow ? null : findAutofixRow(r, autofixRows);
      const handled = !!fix && OWNER_HANDLED_STATES.has(fix.state) && !(fix.state === 'watching' && severity === 'error');
      const seenAt = realFirstSeen(r.firstSeen);
      const item = {
        name: r.name, plain, severity, handled, ...returnsOf(r.name), since: seenAt ? shortDateET(seenAt) : null,
        sinceDays: seenAt ? Math.max(0, Math.floor((nowMs - Date.parse(seenAt)) / 86400000)) : null, status: loginRow ? 'needs your login: only you can fix this' : ownerFixStatus(r, autofixRows, loopDead),
        ...(loginRow ? { loginSource: true, fixUrl: r.fixUrl || null } : {}),
        kind: !handled ? null : fix.state === 'watching' ? 'watching' : fix.state === 'file-next-run' ? 'nextRun' : fix.state === 'acknowledged' ? 'acknowledged' : 'ticket',
      };
      const prev = byPlain.get(plain);
      // The unfixed member is what the owner needs to see, at its own severity.
      if (prev) { if (prev.handled && !handled) Object.assign(prev, item); continue; }
      byPlain.set(plain, item);
    }
  }
  const all = [...byPlain.values()];
  // visitorItems: only rows nothing is fixing (BRO-5430); the rest are counted.
  const visitorItems = all.filter((i) => !i.handled).map(({ handled, kind, ...i }) => i);
  const handledItems = all.filter((i) => i.handled);
  let siteState = 'ok';
  if (!health) siteState = 'unknown';
  else if (visitorItems.some((i) => i.severity === 'error')) siteState = 'affected';
  else if (visitorItems.length) siteState = 'minor';
  else if (handledItems.length) siteState = 'handled';
  // Rows that left the list since yesterday and that the email could have
  // shown (errors, or warnings that outlasted the hold). Names are plain.
  const clearedNames = [];
  for (const c of reportableCleared(health && health.cleared, nowMs)) {
    if (classifyHealthCheck({ name: c.name }) !== 'visitors') continue; // machinery rows are not for the owner
    const plain = plainHealthLine(c.name, c.message);
    // Two rows can share one plain line; if the sibling is still open it is not "cleared".
    if (byPlain.has(plain) || openStatic.has(plainHealthLine(c.name)) || clearedNames.includes(plain)) continue;
    clearedNames.push(plain);
  }
  return {
    siteState,
    settling,
    settlingNames,
    cleared: clearedNames,
    dayOverDay: health && health.rowHistory ? dayOverDay(health.rowHistory, nowMs, { settling: settlingNames, shown: shownNames }) : null,
    isMonday: isMondayET(nowMs),
    visitorItems,
    visitorHandled: handledItems.length,
    // BRO-9530 (Tom, Dec 18: "Are these actually getting fixed?"): the handled rows by name and age,
    // so a problem that has sat for weeks is visible instead of hidden in a count.
    visitorHandledItems: handledItems.map((i) => ({ plain: i.plain, times: i.times, firstEver: i.firstEver, since: i.since, sinceDays: i.sinceDays, kind: i.kind })),
    visitorHandledWatching: handledItems.filter((i) => i.kind === 'watching').length,
    visitorHandledAcknowledged: handledItems.filter((i) => i.kind === 'acknowledged').length,
    visitorHandledNextRun: handledItems.filter((i) => i.kind === 'nextRun').length,
    visitorErrors: split.visitors.errors,
    visitorWarns: split.visitors.warns,
    internalErrors: split.internal.errors,
    internalWarns: split.internal.warns,
    internalCount,
    decisionQueued,
    infoQueued,
    otherQueued,
    reviewQueue,
    decisions,
    otherWaiting,
    waitingTotal: decisions + otherWaiting.count,
    staleApprovals,
    loopDead: !!loopDead,
    tracked: rows ? rows.length : internalCount + visitorCount,
    // Only liveness-checked rows count as "being worked on"; a 'dispatched'
    // launch is an unconfirmed attempt (AUTOFIX_STATE_LABEL, BRO-286).
    inProgress: rows ? rows.filter((r) => r.state === 'in-progress').length : 0,
    launched: rows ? rows.filter((r) => r.state === 'dispatched').length : 0,
    autoFixed: Number(health?.autoFixedCount) > 0 ? Number(health.autoFixedCount) : 0,
  };
}

// Plain, de-duplicated names of visitor-facing rows: errors when there are
// any, otherwise warnings (used by the subject line).
function visitorProblemNames(view) {
  const items = (view && view.visitorItems) || [];
  const errs = items.filter((i) => i.severity === 'error');
  return (errs.length ? errs : items).map((i) => i.plain);
}

// One plain line for the visitor rows the automation owns (BRO-5430).
function visitorHandledLine(view, { more = false } = {}) {
  const n = view.visitorHandled || 0;
  if (!n) return '';
  const w = view.visitorHandledWatching || 0;
  const a = view.visitorHandledAcknowledged || 0;
  const x = view.visitorHandledNextRun || 0;
  const t = n - w - a - x;
  const bits = [];
  if (t) bits.push(`${t} already ${t === 1 ? 'has a fix ticket' : 'have fix tickets'}`);
  if (a) bits.push(`${a} already known, with a set end date`);
  if (x) bits.push(`${x} get${x === 1 ? 's' : ''} a fix ticket on the next automatic run`);
  if (w) bits.push(`${w} new, which get${w === 1 ? 's' : ''} a fix ticket if still there after 3 days`);
  const lead = more
    ? `${n} more ${n === 1 ? 'is' : 'are'} with the automation, nothing for you to do`
    : `${n} problem${n === 1 ? '' : 's'} visitors could notice, none need you`;
  return `${lead}: ${bits.join('; ')}.`;
}

// BRO-9530: plain words for warnings still inside the hold. Most clear on their own; the 3 days
// is when a fix starts automatically, not a deadline anyone is missing. PURE.
function settlingLine(n) {
  const one = n === 1;
  return `${n} possible ${one ? 'problem' : 'problems'} showed up in the last day or two. ${one ? 'It is' : 'They are'} not listed yet because most clear on their own; any still there after 3 days gets a fix started automatically.`;
}

// BRO-9840: tells a problem that keeps coming back from a new one. PURE.
function returnNote(i) {
  if (!(i.times > 1)) return '';
  const t = i.times % 100;
  const suffix = t >= 11 && t <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' }[t % 10] || 'th');
  return `${i.times}${suffix} time since ${i.firstEver}`;
}

// BRO-9530: the problems that already have a fix ticket, one line each with how long they have
// been there, so a fix that is not moving shows (an item there a week or more is marked "taking a while"). PURE.
function renderHandledList(view) {
  const all = view.visitorHandledItems || [];
  if (!all.length) return '';
  const old = (i) => i.sinceDays != null && i.sinceDays >= 7;
  // Oldest first: the ones taking longest are the ones worth seeing.
  const items = all.slice().sort((a, b) => (b.sinceDays ?? -1) - (a.sinceDays ?? -1)).slice(0, OWNER_TOP_MAX_ROWS);
  const rest = all.length - items.length;
  // No first-seen date means the age is unknown: say nothing rather than "today".
  const when = (i) => (!i.since || i.sinceDays == null ? '' : i.sinceDays >= 1 ? `since ${i.since}` : 'since today');
  return `<div style="margin:0 0 12px;">${items.map((i) => `<div style="font-size:13px;color:#333;margin:0 0 4px;">• ${esc(i.plain)}${when(i) || i.times ? ` <span style="color:${old(i) || i.times ? '#92400e' : '#555'};">(${esc([when(i), old(i) ? 'taking a while' : '', returnNote(i)].filter(Boolean).join(', '))})</span>` : ''}</div>`).join('')}${rest > 0 ? `<div style="font-size:12px;color:#555;">+${rest} more in the attached report</div>` : ''}</div>`;
}

function renderVisitorItems(view) {
  const shown = view.visitorItems.slice(0, OWNER_TOP_MAX_ROWS);
  const rest = view.visitorItems.length - shown.length;
  // A dead loop gives every row the same status; say it once, not per row.
  return shown.map((i) => `<div style="margin:0 0 5px;">
        <div style="font-size:13px;color:#333;">• ${esc(i.plain)}${(i.since && i.sinceDays >= 1) || i.times ? ` <span style="font-size:11px;color:#777;">(${esc([i.since && i.sinceDays >= 1 ? `since ${i.since}` : '', returnNote(i)].filter(Boolean).join(', '))})</span>` : ''}</div>
        ${i.loginSource ? `<div style="font-size:11px;color:#92400e;margin:1px 0 0 12px;">${esc(i.status)}${i.fixUrl ? ` · <a href="${esc(i.fixUrl)}" style="color:#1d4ed8;">fix it here</a>` : ''}</div>` : view.loopDead ? '' : `<div style="font-size:11px;color:#777;margin:1px 0 0 12px;">${esc(i.status)}</div>`}
      </div>`).join('')
    + (rest > 0 ? `<div style="font-size:11px;color:#777;margin-top:4px;">+${rest} more (listed under Technical details)</div>` : '')
    + (view.visitorHandled ? `<div style="font-size:11px;color:#777;margin-top:4px;">${esc(visitorHandledLine(view, { more: true }))}</div>` : '')
    + (view.loopDead ? `<div style="font-size:12px;color:#92400e;margin-top:6px;">Automatic fixing looks stalled right now, so none of these is being fixed automatically.</div>` : '');
}

// BRO-5481: plain FYI sentences for receipt rows (`info`). User-feedback
// receipts collapse into one line (messages summed from their Submissions
// field); any other info row is shown by its own title.
// BRO-8859: monitor ids mean nothing to the owner; these receipts render in the technical report only.
const REPORT_ONLY_INFO_KEYS = ['corpus-drift:monitor-only'];
function isReportOnlyInfoRow(q) {
  return REPORT_ONLY_INFO_KEYS.some((k) => String((q && q.conditionKey) || '').startsWith(k));
}
function infoLines(view) {
  const rows = ((view && Array.isArray(view.infoQueued)) ? view.infoQueued : []).filter((q) => !isReportOnlyInfoRow(q));
  const lines = [];
  let feedback = 0;
  let feedbackRows = 0;
  for (const q of rows) {
    // An escalated/tracked receipt keeps its own title (it names the tracker).
    if (String(q.conditionKey || '').startsWith('feedback-outcomes:') && !q.tracked) {
      const sub = (Array.isArray(q.fields) ? q.fields : []).find((f) => f && f.name === 'Submissions');
      const n = Number.parseInt(sub && sub.value, 10);
      feedback += n > 0 ? n : 1;
      feedbackRows++;
    } else if (q.title) {
      lines.push(String(q.title));
    }
  }
  if (feedbackRows) {
    lines.unshift(`User feedback: ${feedback} message${feedback === 1 ? '' : 's'} came in, all handled automatically.`);
  }
  return lines;
}

/** Yesterday against today in numbers and names (BRO-10359). HTML, '' when there is nothing to compare. */
function dayOverDayLine(view) {
  const d = view.dayOverDay;
  if (!d) {
    const gone = view.cleared || [];
    return gone.length ? `<b>Gone since yesterday:</b> ${listNames(gone)}.` : '';
  }
  const plain = (names) => [...new Set(names.map((n) => plainHealthLine(n)))];
  // A warning is held off the list for 2 days while the repairs run: named here, never counted as a listed problem.
  const held = view.settlingNames || [];
  const parts = [['Gone', d.gone], ['New', d.fresh], ['Back after being gone', d.back], ['Still here, now on the list', d.joined], ['Not checked yesterday, still there', d.checkedAgain], ['Found in the last two days, repairs are running', held], ['Not checked today', d.unmeasured], ['Still open, no longer listed', d.eased]]
    .filter(([, names]) => names.length).map(([label, names]) => `<b>${label}:</b> ${listNames(plain(names))}.`);
  return `<b>Problems on the site the checks found: ${d.before} yesterday, ${d.now} today.</b>${parts.length ? ` ${parts.join(' ')}` : ''}`;
}
const listNames = (names) => `${esc(names.slice(0, 4).join('; '))}${names.length > 4 ? ` (+${names.length - 4} more)` : ''}`;

// The top of the email: site status for visitors, owner decisions, one line
// of what the automation did, one neutral "Behind the scenes" line.
// `decisionBlocksHtml` is pre-rendered by the caller (Needs your attention
// cards with their one-click links, Needs your decision, Waiting on your
// approval, Review queue) so every existing block keeps its own markup and
// mandates.
function renderOwnerTopBlock(view, { decisionBlocksHtml = '', overnightLine = null, lastNightHtml = '', decisionsUnknown = false } = {}) {
  const parts = [];
  if (view.siteState === 'affected' || view.siteState === 'minor') {
    const affected = view.siteState === 'affected';
    const n = view.visitorItems.length;
    const heading = affected
      ? '⚠️ Visitors may notice a problem'
      : `Site mostly OK. ${n} minor issue${n === 1 ? '' : 's'} visitors could notice`;
    parts.push(`<div style="border:1px solid ${affected ? '#fcd34d' : '#e5e5e5'};background-color:${affected ? '#fffbeb' : '#fff'};border-radius:10px;padding:12px 16px;margin:0 0 12px;">
      <div style="font-size:14px;font-weight:700;color:${affected ? '#92400e' : '#333'};margin-bottom:6px;">${esc(heading)}</div>
      ${renderVisitorItems(view)}
    </div>`);
  } else if (view.siteState === 'handled') {
    parts.push(`<p style="font-size:13px;color:#444;margin:0 0 4px;">${esc(visitorHandledLine(view))}</p>`);
    parts.push(renderHandledList(view));
  } else if (view.siteState === 'ok') {
    parts.push(`<p style="font-size:14px;font-weight:700;color:#15803d;margin:0 0 12px;">✅ The site is working normally for visitors.</p>`);
  } else {
    parts.push(`<p style="font-size:13px;color:#666;margin:0 0 12px;">The overnight site check did not report in, so site status is unknown this morning.</p>`);
  }

  // BRO-10359: judged against yesterday, every day. "Fixed after 21 days" told the owner to wait for an answer.
  const versus = dayOverDayLine(view);
  if (versus) parts.push(`<p style="font-size:13px;color:#444;margin:0 0 6px;">${versus}</p>`);
  if (view.settling > 0 && !view.dayOverDay) { // with a comparison, the line above names them
    parts.push(`<p style="font-size:12px;color:#555;margin:0 0 12px;">${esc(settlingLine(view.settling))}</p>`);
  }

  if (lastNightHtml) parts.push(lastNightHtml);

  const { renderOtherWaiting, uncheckedLine } = require('./waiting-on-owner.js');
  const other = view.otherWaiting || null;
  const otherHtml = renderOtherWaiting(other, esc);
  const unchecked = uncheckedLine(other);
  if (view.decisions > 0) {
    parts.push(`<p style="font-size:16px;font-weight:700;color:#1d4ed8;margin:4px 0 2px;">${view.decisions} decision${view.decisions === 1 ? '' : 's'} for you</p>`);
    // BRO-7040: the how-to-answer paragraph only on Mondays (a weekly nudge),
    // otherwise one short line. Lettered answers: comment with just the letter.
    parts.push(view.isMonday
      ? `<p style="font-size:12px;color:#555;margin:0 0 10px;">Tap Chat with Claude on an item to ask anything about it and give your answer there. Each one says what happens if you do nothing.</p>`
      : `<p style="font-size:12px;color:#555;margin:0 0 10px;">Tap Chat with Claude to ask anything and give your answer there.</p>`);
    if (decisionsUnknown) parts.push(`<p style="font-size:12px;font-weight:700;color:#b45309;margin:0 0 8px;">Couldn't check every source this morning, so this list may be incomplete.</p>`);
    if (decisionBlocksHtml) parts.push(decisionBlocksHtml);
    if (otherHtml) parts.push(`<p style="font-size:14px;font-weight:700;color:#1d4ed8;margin:8px 0 4px;">Also waiting on you</p>${otherHtml}`);
    if (unchecked) parts.push(`<p style="font-size:12px;color:#b45309;margin:0 0 8px;">${esc(unchecked)}</p>`);
  } else if (otherHtml) {
    parts.push(`<p style="font-size:16px;font-weight:700;color:#1d4ed8;margin:4px 0 6px;">${other.count} thing${other.count === 1 ? '' : 's'} waiting on you</p>${otherHtml}`);
    if (decisionsUnknown) parts.push(`<p style="font-size:12px;font-weight:700;color:#b45309;margin:0 0 8px;">Couldn't check every source this morning, so this list may be incomplete.</p>`);
    else if (unchecked) parts.push(`<p style="font-size:12px;color:#b45309;margin:0 0 8px;">${esc(unchecked)}</p>`);
  } else if (!decisionsUnknown && unchecked) {
    parts.push(`<p style="font-size:13px;color:#b45309;margin:0 0 12px;"><b>No decisions on the board${other.mailUnchecked ? '' : ' and no mail waiting'}.</b> ${esc(unchecked)}</p>`);
  } else if (decisionsUnknown) {
    // BRO-8859: a failed read (Linear 429) is not "none".
    parts.push(`<p style="font-size:13px;font-weight:700;color:#b45309;margin:0 0 12px;">Couldn't check for decisions this morning, so none are shown here. Ask in the project chat what is waiting on you.</p>`);
  } else if (view.siteState !== 'affected') {
    // About the OWNER's attention only (no decisions waiting); the visitor
    // status above stays honest on its own.
    parts.push(`<p style="font-size:13px;font-weight:700;color:#15803d;margin:0 0 12px;">Nothing needs your attention this morning.</p>`);
  } else {
    parts.push(`<p style="font-size:13px;color:#666;margin:0 0 12px;">No decisions needed from you.</p>`);
  }

  // Receipts (BRO-5481): told to the owner, never counted as a decision.
  const info = infoLines(view);
  // BRO-6131: one short line each (they used to run together into one wall of text).
  if (info.length) parts.push(`<ul style="font-size:12px;color:#444;margin:0 0 8px;padding-left:18px;">${info.map((l) => `<li style="margin:0 0 3px;">${esc(l)}</li>`).join('')}</ul>`);

  // overnightLine is pre-built plain text from send-morning-digest.js (the
  // "Overnight: N new shows added" sentence); escape it here.
  const did = [];
  if (overnightLine) did.push(String(overnightLine));
  if (view.autoFixed) did.push(`${view.autoFixed} problem${view.autoFixed === 1 ? ' was' : 's were'} repaired automatically overnight.`);
  if (did.length) parts.push(`<p style="font-size:12px;color:#444;margin:0 0 8px;">${esc(did.join(' '))}</p>`);

  return parts.join('\n');
}

// "Behind the scenes" status line. BRO-7040: no longer part of the owner-first
// top; the caller puts it in the collapsed bottom section.
function renderBehindTheScenesLine(view) {
  const items = `${view.tracked} maintenance item${view.tracked === 1 ? '' : 's'} tracked`;
  let behind;
  if (view.loopDead) {
    behind = `Behind the scenes: ${items}; automatic fixing looks stalled (see Technical details).`;
  } else {
    // BRO-6081: "0 confirmed in progress, 3 launched but not confirmed" read
    // as a failure to the owner; it is the normal state right after this
    // morning's launches, which tomorrow's reconcile confirms. Say that.
    const parts2 = [];
    if (view.inProgress) parts2.push(`${view.inProgress} confirmed in progress right now`);
    if (view.launched) parts2.push(`${view.launched} fix attempt${view.launched === 1 ? '' : 's'} launched this morning (tomorrow's email confirms ${view.launched === 1 ? 'it' : 'they'} ran)`);
    behind = `Behind the scenes: ${items}${parts2.length ? `, ${parts2.join(', ')}` : ''}.`;
  }
  return `<p style="font-size:12px;color:#888;margin:0 0 8px;">${esc(behind)}</p>`;
}

// Heading that demotes the full technical report (kept for debugging) below
// the owner-first top block. It deliberately does NOT claim "nothing below
// needs you": the PR supervisor and other machinery alarms render there.
const TECHNICAL_DETAILS_HEADING = 'Technical details';
function renderTechnicalDetailsHeading() {
  return `<div style="border-top:1px solid #e5e5e5;margin:18px 0 10px;padding-top:10px;">
    <div style="font-size:11px;color:#999;text-transform:uppercase;letter-spacing:0.04em;">${TECHNICAL_DETAILS_HEADING}</div>
    <div style="font-size:11px;color:#999;margin-top:2px;">For debugging.</div>
  </div>`;
}

// Count of health-digest errors+warnings — folded into renderSummaryLine's
// "N things to look at below" so the top line never says "nothing broken"
// while the merged site-health block below shows real issues.
function healthIssueCount(health) {
  const h = health || {};
  return (h.errors?.length || 0) + (h.warns?.length || 0);
}

// ── Named digest snapshots (card #497 — daily-digest.yml score-drift +
// opening-digest.yml — and card #511 — reddit-engagement-digest.js — folded
// in the same way #364 folded in site health) ──────────────────────────────
// All three scripts write { generatedAt, subject, bannerText, items: [{title,
// detail, url?}], moreCount } — routine FYI content, not errors/warnings, so
// unlike renderHealthDigestBlock this never bumps the "N things to look at"
// count; it's context, same tier as the overnight digest block below it.
function renderNamedDigestBlock(label, snapshot, { actionCards = false, showBanner = false, compactOld = false, maxFull = Infinity, maxItems = Infinity } = {}) {
  if (!snapshot) return '';
  // .filter(Boolean): a corrupted/partial snapshot write must not crash the
  // whole email render — same guard as renderHealthDigestBlock's queued items
  // (ship-check follow-up finding, card #497).
  const allItems = (Array.isArray(snapshot.items) ? snapshot.items : []).filter(Boolean);
  // BRO-7075: a row cap for the email body; the overflow joins "+N more waiting".
  const items = allItems.slice(0, maxItems);
  const moreCount = (snapshot.moreCount > 0 ? snapshot.moreCount : 0) + (allItems.length - items.length);
  // http(s) only: same guard as renderHealthDigestBlock's safeUrl() above —
  // a malformed/malicious url must not become a live javascript:/data: link
  // in the owner's inbox (ship-check follow-up finding, card #497).
  const safeUrl = (u) => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null);
  // BRO-9074: decisions past the row cap are still the owner's. On action cards the "+N more waiting" line
  // carries one Claude chat that walks the owner through all of them, instead of a dead count. One short
  // line, so the body budget the row cap protects (BRO-7075) still holds.
  let moreChat = null;
  if (actionCards && moreCount > 0) {
    try {
      // Identity only from an explicit id or a Linear card link: a BRO- mention in a
      // Mac tab's title or a chat link is not that card (Codex review).
      const idOf = (it) => it.identifier || ((String(it.cardUrl || '').match(/\bBRO-\d+\b/) || [])[0]) || ((/linear\.app\//.test(String(it.url || '')) && (String(it.url).match(/\bBRO-\d+\b/) || [])[0]) || null);
      // BRO-9074: the snapshot producer already capped items (moreCount), so the
      // folded cards survive only in cardUrls; name them minus the ones shown.
      const shownIds = new Set(items.map(idOf).filter(Boolean));
      const upstream = (Array.isArray(snapshot.cardUrls) ? snapshot.cardUrls : []).map((u) => (String(u).match(/\bBRO-\d+\b/) || [])[0]);
      const cut = [...allItems.slice(items.length).map(idOf), ...upstream].filter((x) => x && !shownIds.has(x));
      // Only when a folded card is known, or the count came from the snapshot itself: a link for folded items
      // that have no card at all (Mac tabs, review rows) would promise what a Linear search cannot find.
      const url = cut.length ? require('../../src/lib/owner-decision-chat-link.js').moreChatUrl(cut, [...shownIds]) : null;
      if (url && require('./owner-decision-session-link.js').isChatUrl(url)) moreChat = url;
    } catch { moreChat = null; }
  }
  const more = moreCount > 0
    ? `<div style="font-size:12px;color:#666;margin-top:4px;">+${moreCount} more waiting${moreChat ? ` \u00b7 <a href="${esc(moreChat)}" style="color:#1d4ed8;font-weight:700;">Chat with Claude about these</a>` : ''}</div>` : '';
  const asOf = snapshot.generatedAt && !Number.isNaN(new Date(snapshot.generatedAt).getTime())
    ? `<div style="font-size:11px;color:#999;margin-top:6px;">as of ${esc(String(snapshot.generatedAt).slice(0, 16).replace('T', ' '))} UTC</div>` : '';
  if (actionCards) {
    // BRO-6131: owner-action sections. One readable card per item with a
    // visible button, instead of gray one-line rows whose link was styled to
    // look like plain text.
    return `<div style="margin:0 0 14px;">
    <div style="font-size:13px;font-weight:700;color:#333;margin:0 0 8px;">${esc(label)}${showBanner && snapshot.bannerText ? `<span style="font-weight:400;color:#777;"> \u00b7 ${esc(snapshot.bannerText)}</span>` : ''}</div>
    ${(() => {
    // BRO-7075: at most maxFull cards render in full (question, options, answer
    // buttons); the rest are one line plus an Open button, so a 30-decision
    // Monday is not a wall of option text on the owner's phone.
    let full = 0;
    return items.map((it) => {
      const compact = (compactOld && it.ageDays >= 2) || full >= maxFull;
      if (!compact) full += 1;
      return renderActionCard(it, safeUrl, { compact });
    }).join('');
  })()}${more}${asOf}
  </div>`;
  }
  const rows = items.map(it => {
    const href = safeUrl(it.url);
    return `<div style="margin:0 0 6px;">
      <span style="font-size:13px;color:#333;">${href ? `<a href="${esc(href)}" style="color:#1d4ed8;text-decoration:underline;">${esc(it.title)}</a>` : esc(it.title)}</span>
      ${it.detail ? `<div style="font-size:11px;color:#999;margin:2px 0 0 2px;">${esc(it.detail)}</div>` : ''}
    </div>`;
  }).join('');
  return `<div style="border:1px solid #e5e5e5;border-radius:10px;padding:14px 16px;margin:0 0 14px;">
    <div style="font-size:13px;font-weight:700;margin-bottom:8px;">${esc(label)}: ${esc(snapshot.bannerText || '')}</div>
    ${rows}${more}${asOf}
  </div>`;
}

// BRO-8921 / BRO-9074: every owner card links to Claude, so the owner can ask questions and answer
// there instead of in Linear. The live asking session when known, else a new chat already briefed on
// the card (owner-decision-session-link.js chatUrlFor). Only claude.ai/code URLs are ever linked.
function chatLinkOf(it) {
  try {
    const m = require('./owner-decision-session-link.js');
    const url = m.chatUrlFor(it);
    return url && m.isChatUrl(url) ? { url, live: m.isSessionUrl(url) } : null;
  } catch { return null; }
}
// `secondary`: the card already has a filled signed button (one-tap answer or action link). BRO-9074 keeps
// that as the one primary button, so the chat link is outlined, never a second filled button (BRO-9349).
function talkLinkHtml(it, { compact = false, secondary = false } = {}) {
  const chat = chatLinkOf(it);
  if (!chat) return '';
  const label = chat.live ? 'Talk to Claude about this' : 'Chat with Claude about this';
  const note = chat.live ? "opens the chat that asked; type your question, and say 'record my answer' to save one" : 'opens a Claude chat with the question typed in; tap send';
  return `<div style="margin:${compact ? '6px' : '10px'} 0 0;"><a href="${esc(chat.url)}" style="display:inline-block;font-size:${compact ? '13px' : '14px'};font-weight:700;${secondary ? 'color:#1d4ed8;background-color:#ffffff;border:2px solid #1d4ed8;' : 'color:#ffffff;background-color:#1d4ed8;'}text-decoration:none;padding:${compact ? '5px 14px' : '8px 16px'};border-radius:8px;">${label}</a> <span style="font-size:11px;color:#666;">(${note})</span></div>`;
}

// One owner-action card (BRO-6131). A parsed DECISION NEEDED card (`it.decision`,
// from decision-card-parse.js) shows the question, why it is the owner's call,
// each option with its upside/downside, the recommended pick and what happens
// if nothing is answered. Any other row (approval, review queue, cmux tab)
// shows its title and one line of context. A card with a URL ends in a button.
function renderActionCard(it, safeUrl, { compact = false } = {}) {
  const { cleanOwnerText, recommendedKey } = require('./decision-card-parse.js');
  const href = safeUrl(it.url);
  const cardHref = safeUrl(it.cardUrl) || href;
  const d = it.decision || null;
  const accent = it.stale ? '#dc2626' : '#f59e0b';
  const bg = it.stale ? '#fef2f2' : '#fffbeb';
  // Rows built as "BRO-N: title" (approvals, review queue) show the id small and the title big.
  const split = !it.identifier && !d ? /^(BRO-\d+):\s*(.+)$/.exec(String(it.title || '')) : null;
  const identifier = it.identifier || (split && split[1]) || '';
  const ref = identifier ? `<span style="font-size:11px;color:#92400e;font-weight:700;">${esc(identifier)}</span>` : '';
  const age = it.ageDays >= 1 ? `<span style="font-size:11px;color:${it.stale ? '#b91c1c' : '#92400e'};"> \u00b7 waiting ${esc(it.ageDays)}d</span>` : '';
  // A long question is a paragraph: the card's short title becomes the headline
  // and the full question reads as normal text under it.
  const question = d ? d.question : '';
  const headline = cleanOwnerText(it.headline || '');
  const longQuestion = d && question.length > 110 && headline && headline !== question;
  const title = longQuestion ? headline : cleanOwnerText(d ? question : (split ? split[2] : it.title));
  // BRO-9074: the headline opens Claude, not Linear, whenever a chat link exists.
  const titleChat = href && /^https:\/\/linear\.app\//.test(href) ? chatLinkOf(it) : null;
  const titleHref = titleChat ? titleChat.url : href;
  const titleHtml = titleHref
    ? `<a href="${esc(titleHref)}" style="color:#1d4ed8;text-decoration:underline;">${esc(title)}</a>`
    : esc(title);
  // BRO-7040: a decision the owner has already seen (waiting 2+ days) is one
  // line plus a button on ordinary days; Mondays and new decisions show it in full.
  if (compact) {
    // BRO-7075: Open goes to the card (its full question and options), not a signed action URL;
    // a row with no link at all keeps its one-line context so the question is not lost.
    const openHref = cardHref;
    const ctx = !openHref ? cleanOwnerText(d ? (longQuestion ? question : '') : (it.detail || '')) : '';
    const ctxHtml = ctx ? `<div style="font-size:13px;color:#333;margin:0 0 6px;">${esc(ctx.length > 220 ? `${ctx.slice(0, 217)}...` : ctx)}</div>` : '';
    // BRO-9074: when a Claude link exists it is the button; the card itself is a small text link.
    // Only a Linear link is demoted; a signed one-tap action link stays the button.
    const hasChat = Boolean(chatLinkOf(it)) && (!openHref || /^https:\/\/linear\.app\//.test(openHref));
    const openLabel = !openHref ? '' : hasChat
      ? `<div style="margin:4px 0 0;"><a href="${esc(openHref)}" style="font-size:11px;color:#666;">see the card</a></div>`
      : `<a href="${esc(openHref)}" style="display:inline-block;font-size:13px;font-weight:700;color:#ffffff;background-color:#1d4ed8;text-decoration:none;padding:5px 14px;border-radius:8px;">Open</a>`;
    return `<div style="border-left:4px solid ${accent};background-color:${bg};border-radius:6px;padding:8px 12px;margin:0 0 8px;">
    <div style="font-size:14px;font-weight:700;color:#111;margin:0 0 2px;">${esc(title)}</div>
    <div style="font-size:11px;color:${it.stale ? '#b91c1c' : '#92400e'};margin:0 0 6px;">${[ref, it.ageDays >= 1 ? `waiting ${esc(it.ageDays)} days` : ''].filter(Boolean).join(' \u00b7 ')}</div>
    ${ctxHtml}${hasChat ? `${talkLinkHtml(it, { compact: true })}${openLabel}` : openLabel}
  </div>`;
  }
  const pick = d ? recommendedKey(d.recommendation, d.options) : null;
  let body = '';
  if (d) {
    if (longQuestion) body += `<div style="font-size:13px;color:#222;margin:0 0 6px;">${esc(question)}</div>`;
    if (d.why) body += `<div style="font-size:12px;color:#555;margin:0 0 6px;"><b>Why it is yours:</b> ${esc(d.why)}</div>`;
    body += d.options.map((o) => {
      const mine = pick === o.key;
      const detail = [o.upside, o.downside ? `but ${o.downside}` : ''].filter(Boolean).join(', ');
      return `<div style="font-size:13px;color:#222;margin:0 0 4px;padding-left:2px;"><b>${esc(o.key)}.</b> ${esc(o.name)}${detail ? ` <span style="color:#666;">(${esc(detail)})</span>` : ''}${mine ? ' <span style="color:#15803d;font-weight:700;">\u2605 my pick</span>' : ''}</div>`;
    }).join('');
    if (d.recommendation) body += `<div style="font-size:12px;color:#15803d;margin:4px 0 0;"><b>My pick:</b> ${esc(d.recommendation)}</div>`;
    if (d.defaultLine) body += `<div style="font-size:12px;color:#666;margin:4px 0 0;"><b>If you do nothing:</b> ${esc(d.defaultLine)}</div>`;
  } else if (it.detail) {
    body += `<div style="font-size:12px;color:#666;margin:0 0 2px;">${esc(cleanOwnerText(it.detail))}</div>`;
  }
  const label = it.actionLabel || (d ? 'Read and answer \u2192' : 'Open \u2192');
  // BRO-6715: one signed button per option (confirm page first), the recommended pick filled in.
  const answers = (Array.isArray(it.answerButtons) ? it.answerButtons : []).filter((b) => b && safeUrl(b.url));
  const answerHtml = answers.length
    ? `<div style="margin:10px 0 0;">${answers.map((b) => {
      const primary = b.key !== 'own' && (pick ? String(pick).toLowerCase() === String(b.key).toLowerCase() : b === answers[0]);
      const style = b.key === 'own'
        ? 'color:#1d4ed8;background-color:#ffffff;border:1px solid #1d4ed8;font-weight:600;'
        : primary ? 'color:#ffffff;background-color:#1d4ed8;border:1px solid #1d4ed8;font-weight:700;'
          : 'color:#1d4ed8;background-color:#ffffff;border:2px solid #1d4ed8;font-weight:700;';
      return `<a href="${esc(b.url)}" style="display:block;text-align:center;text-decoration:none;font-size:14px;padding:10px 12px;border-radius:8px;margin:0 0 6px;${style}">${esc(cleanOwnerText(b.label))}</a>`;
    }).join('')}${cardHref ? `<div style="margin:2px 0 0;"><a href="${esc(cardHref)}" style="font-size:12px;color:#1d4ed8;">see the full card</a></div>` : ''}${talkLinkHtml(it, { secondary: true })}</div>`
    : '';
  // BRO-9074: a plain Linear link is never the big button when a Claude chat is offered.
  const linearOnly = href && /^https:\/\/linear\.app\//.test(href) && chatLinkOf(it);
  const button = answerHtml ? answerHtml : linearOnly
    ? `${talkLinkHtml(it)}<div style="margin:4px 0 0;"><a href="${esc(href)}" style="font-size:11px;color:#666;">see the card</a></div>`
    : href
    ? `<div style="margin:8px 0 0;"><a href="${esc(href)}" style="display:inline-block;font-size:13px;font-weight:700;color:#ffffff;background-color:#1d4ed8;text-decoration:none;padding:7px 16px;border-radius:8px;">${esc(label)}</a>${cardHref && cardHref !== href ? ` <a href="${esc(cardHref)}" style="font-size:12px;color:#1d4ed8;margin-left:10px;">see the full card</a>` : ''}${talkLinkHtml(it, { secondary: true })}</div>`
    : talkLinkHtml(it);
  return `<div style="border-left:4px solid ${accent};background-color:${bg};border-radius:6px;padding:10px 14px;margin:0 0 10px;">
    <div style="margin:0 0 3px;">${ref}${age}</div>
    <div style="font-size:15px;font-weight:700;color:#111;margin:0 0 6px;">${titleHtml}</div>
    ${body}${button}
  </div>`;
}

function renderDailyDigestBlock(snapshot) {
  return renderNamedDigestBlock('Score drift', snapshot);
}

function renderOpeningDigestBlock(snapshot) {
  return renderNamedDigestBlock('Opening radar', snapshot);
}

function renderRedditDigestBlock(snapshot) {
  return renderNamedDigestBlock('r/Broadway', snapshot);
}

// Parked cards (card #777): bsc-prune's tab-close park (#776) writes a
// 'vanished' ledger entry and pauses the Notion card, but nothing surfaced
// that anywhere — a card could sit parked indefinitely with no signal, the
// same write-only-signal class as #689/#690/#641/#692. `parkedCards` is the
// array shape autonomous-email.js builds from dispatchLedger.parkedTasks():
// [{taskId, subject, workspaceRef}].
function renderParkedCardsBlock(parkedCards, moreCount = 0) {
  if (!Array.isArray(parkedCards) || !parkedCards.length) return '';
  const total = parkedCards.length + (Number(moreCount) || 0);
  const names = parkedCards
    .map(p => `#${esc(p.taskId)}${p.subject ? ` "${esc(p.subject)}"` : ''}${p.workspaceRef ? ` (${esc(p.workspaceRef)})` : ''}`)
    .join(', ');
  const more = moreCount > 0 ? ` +${moreCount} more` : '';
  return `<p style="font-size:12px;color:#666;margin:0 0 10px;">Parked by you: ${total} card${total > 1 ? 's' : ''} — ${names}${more}. Resume with <code>bsc-next.js --id &lt;id&gt; --force</code>.</p>`;
}

function renderItem(item) {
  const badge = `<span style="display:inline-block;background-color:#16a34a;color:#fff;font-size:11px;font-weight:700;padding:2px 8px;border-radius:10px;vertical-align:middle;">PASS</span>`;
  const cost = `<span style="color:#999;font-size:12px;margin-left:6px;">~${money(item.usd)}</span>`;
  const checks = (item.checks || []).map(esc).join(' · ');
  const btn = (label, url, bg) =>
    `<a href="${esc(url)}" style="display:inline-block;background-color:${bg};color:#fff;text-decoration:none;font-size:14px;font-weight:600;padding:10px 22px;border-radius:8px;margin-right:10px;">${label}</a>`;
  // item.plainText (owner scope-add 2026-07-14): the LLM-generated
  // non-technical explanation becomes the PRIMARY text; the card's own
  // Why/Done/branch demote to small grey text underneath. Falls back to the
  // old bold Why/Done layout when plainText is absent (LLM call failed, or a
  // caller — including older tests — never populated it).
  const body = item.plainText
    ? `<div style="font-size:15px;color:#111;line-height:1.45;margin-bottom:8px;">${esc(item.plainText)}</div>
    <div style="font-size:11px;color:#aaa;margin-bottom:10px;">${item.why ? `Why: ${esc(item.why)} · ` : ''}Done: ${esc(item.summary || 'change implemented and verified')} · ${esc(item.branch)}</div>`
    : `${item.why ? `<div style="font-size:13px;color:#666;margin-bottom:4px;"><b>Why:</b> ${esc(item.why)}</div>` : ''}
    <div style="font-size:13px;color:#333;margin-bottom:6px;"><b>Done:</b> ${esc(item.summary || 'change implemented and verified')} <span style="color:#999;">(${esc(item.branch)})</span></div>`;
  // UI evidence gate (S2-T6). A change to how the site LOOKS is not
  // approvable from green checks: tsc/lint/build all pass on a page that
  // renders wrong. With screenshots the owner can judge it from the email;
  // WITHOUT them there is no approve link at all — the tap is withheld, not
  // quietly downgraded to "checks passed". Reject stays available either way.
  const shots = Array.isArray(item.screenshots) ? item.screenshots : [];
  const uiUnseen = item.ui === true && shots.length === 0;
  const shotList = shots.length
    ? `<div style="font-size:11px;color:#999;margin-bottom:10px;">Screenshots attached to this email · ${shots.map(s => esc(String(s).split('/').pop())).join(' · ')}</div>`
    : '';
  const uiNotice = uiUnseen
    ? `<div style="border-left:3px solid #b45309;background-color:#fffbeb;padding:8px 10px;margin:0 0 10px;font-size:13px;color:#7c2d12;">
        <b>This one changes how a page looks, and the overnight run could not take pictures of it.</b>
        There is no approve button because you would be approving something nobody has seen.
        <div style="margin-top:6px;">Easiest option: tap Reject. It will try again tonight and send pictures next time.</div>
        <div style="margin-top:6px;">If you want it now, paste this into a terminal on the Mac and it will open the changed page for you:</div>
        <div style="margin-top:4px;font-family:ui-monospace,Menlo,monospace;font-size:12px;background-color:#fff;border:1px solid #fde68a;border-radius:6px;padding:6px 8px;word-break:break-all;">npm run preview-branch ${esc(item.branch)}</div>
      </div>`
    : '';
  // BRO-5146: autonomous-email.js no longer builds approve/reject URLs (the
  // endpoint answers 410), so a button renders only when its URL exists.
  const buttons = [
    !uiUnseen && item.approveUrl ? btn('Approve', item.approveUrl, '#16a34a') : '',
    item.rejectUrl ? btn('Reject', item.rejectUrl, '#6b7280') : '',
  ].join('');
  const actions = buttons ? `<div>${buttons}</div>` : '';
  return `<div style="border:1px solid #e5e5e5;border-radius:10px;padding:16px;margin:0 0 14px;">
    <div style="font-size:15px;font-weight:700;margin-bottom:6px;">${esc(item.name)} ${badge}${cost}</div>
    ${body}
    ${checks ? `<div style="font-size:12px;color:#16a34a;margin-bottom:10px;">${checks}</div>` : ''}
    ${shotList}
    ${uiNotice}
    ${actions}
  </div>`;
}

// stats = usageStats() from autonomous-ledger; admin = fetchAdminUsage()
// result or null; config = { weeklyUSD } (never defaulted).
function renderUsageBlock(stats, admin, config = {}) {
  const rows = [];
  const row = (label, value) =>
    `<tr><td style="padding:4px 24px 4px 0;color:#666;font-size:13px;">${label}</td><td style="padding:4px 0;font-size:14px;font-weight:700;">${value}</td></tr>`;

  const weekUSD = admin && admin.actualUSD7d != null ? admin.actualUSD7d : stats.week.usd;
  const weekSuffix = (() => {
    if (Number.isFinite(config.weeklyUSD) && config.weeklyUSD > 0) {
      return ` <span style="color:#999;font-weight:400;">(${Math.round((weekUSD / config.weeklyUSD) * 100)}% of $${config.weeklyUSD}/wk budget)</span>`;
    }
    if (admin && Number.isFinite(admin.spendLimitUSD) && admin.spendLimitUSD > 0) {
      return ` <span style="color:#999;font-weight:400;">(${Math.round((weekUSD / admin.spendLimitUSD) * 100)}% of $${admin.spendLimitUSD} account limit)</span>`;
    }
    return ''; // no configured budget → spend + pace only, never invented
  })();

  rows.push(row('Tonight', money(stats.tonight.usd)));
  rows.push(row(admin ? 'This week (account)' : 'This week', money(weekUSD) + weekSuffix));
  const pace = admin && admin.actualUSD7d != null ? Math.round((admin.actualUSD7d / 7) * 30 * 100) / 100 : stats.paceMonthlyUSD;
  rows.push(row('Monthly pace', pace == null ? '—' : `~${money(pace)}`));

  const modelBits = Object.entries(stats.tonight.byModel || {})
    .filter(([, v]) => v.usd > 0 || v.tokensIn > 0 || v.tokensOut > 0)
    .map(([m, v]) => `${m.replace(/^claude-/, '')} ${money(v.usd)} (${Math.round(v.tokensIn / 1000)}k in / ${Math.round(v.tokensOut / 1000)}k out)`);
  const loopShare = admin ? `<div style="font-size:11px;color:#999;margin-top:2px;">autonomous loop's share this week: ${money(stats.week.usd)} (ledger)</div>` : '';

  return `<div style="border:1px solid #e5e5e5;border-radius:10px;padding:14px 16px;margin:18px 0 6px;">
    <table style="border-collapse:collapse;">${rows.join('')}</table>
    ${modelBits.length ? `<div style="font-size:11px;color:#999;margin-top:6px;">${esc(modelBits.join(' · '))}</div>` : ''}
    ${loopShare}
  </div>`;
}

// ── One-line "read me first" summary (owner reformat, card #409) ────────────
// The owner reads text-heavy and can't tell at a glance whether anything
// needs them. This is the single line at the very top: what to do, what it
// cost, and one plain health word. Owner-facing copy — plain language, no
// em dashes, no jargon (anti-slop rules).

function attentionCountOf(attention) {
  const a = attention || {};
  return (a.configWarnings?.length || 0) + (a.failedCards?.length || 0) + (a.parkedItems?.length || 0) + (a.attemptMemoryParked?.length || 0);
}

// Subset of attentionCountOf that names an actual owner decision (clear a
// failed card's Auto tag, fix a config warning). parkedItems are a routine
// skip reason — "this card is bigger than the loop's enabled size tiers" —
// not new information the owner must act on tonight, so they're excluded
// here even though they still show in the attention block body. Card #475
// (2026-07-26): the subject line escalated to "needs your triage" purely off
// attentionCountOf (which counted parked items), while this function's
// sibling drove the body headline off items.length only — the two disagreed
// whenever parked items were the ONLY attention signal, producing "10 items
// stalling the loop — needs your triage" next to a body that opened with
// "Nothing needs you this morning". Both the subject and the headline must
// use THIS count for the "needs your triage" framing so they can't diverge.
function actionableAttentionCountOf(attention) {
  const a = attention || {};
  return (a.configWarnings?.length || 0) + (a.failedCards?.length || 0);
}

// Count the digest signals renderDigestBlock flags as "possibly stuck", so the
// top-line "nothing broken" is never contradicted by a ⚠️ shown below.
// Delegates to overnight-digest.js's countStuckSignals — the ONE definition of
// those thresholds — instead of re-implementing them here (card #409 review: a
// second copy silently drifts the next time renderDigestBlock is edited).
function digestStuckCount(digest) {
  return require('./overnight-digest.js').countStuckSignals(digest);
}

function renderSummaryLine(data) {
  const { items = [], failedCount = 0, throttled = null, runSkipped = null, attention = null, stats = null, digest = null, health = null } = data;
  // A partially-failed digest (a source it couldn't check) means health is
  // UNKNOWN, not clean — count it so the top line never says "nothing broken"
  // while the digest below shows a "Couldn't check: …" line.
  const digestUnknown = digest && Array.isArray(digest.errors) && digest.errors.length ? 1 : 0;
  const issues = failedCount + attentionCountOf(attention) + digestStuckCount(digest) + digestUnknown + healthIssueCount(health) + (throttled ? 1 : 0);
  const actionableAttention = actionableAttentionCountOf(attention);

  let headline;
  if (runSkipped) headline = 'The overnight run did not finish';
  else if (items.length) headline = `${items.length} fix${items.length > 1 ? 'es' : ''} waiting for your tap`;
  // Must agree with autonomous-email.js's subject line, which escalates to
  // "needs your triage" off this SAME actionable count — otherwise the
  // subject can say "needs your triage" while this headline says "Nothing
  // needs you this morning" (card #475 regression: parked-item-only nights
  // hit exactly this split).
  else if (actionableAttention) headline = `${actionableAttention} item${actionableAttention > 1 ? 's' : ''} need${actionableAttention > 1 ? '' : 's'} your triage`;
  else headline = 'Nothing needs you this morning';

  const bits = [];
  const spend = stats && stats.tonight ? stats.tonight.usd : null;
  if (spend != null) bits.push(`${money(spend)} overnight`);
  if (!runSkipped) bits.push(issues > 0 ? `${issues} thing${issues > 1 ? 's' : ''} to look at below` : 'nothing broken');

  return `<div style="font-size:20px;font-weight:800;line-height:1.3;margin:0 0 4px;color:#111;">${esc(headline)}</div>
    ${bits.length ? `<div style="font-size:13px;color:#666;margin:0 0 4px;">${esc(bits.join(' · '))}</div>` : ''}`;
}

/**
 * @param {object} data
 *   items: [{ name, why, summary, branch, usd, checks[], approveUrl, rejectUrl }]
 *   moreAwaiting: number (needs-approval beyond the ≤3 shown)
 *   failedCount: number, skippedCount: number, throttled: string|null
 *   runSkipped: string|null (run-skip ledger note — auth expiry etc.)
 *   executorSkipped: string|null (#476 — "executor skipped (monitor night): N deferred")
 *   queueSummary: summarizeQueue() result|null (0-planned skip breakdown)
 *   stats: usageStats() result · admin: fetchAdminUsage() result|null
 *   config: { weeklyUSD } · lastRunNote: string|null · awaitingTotal: number
 *
 * Layout (card #409 reformat): one-line summary → any urgent banner → items
 * that need a tap (the ONE action, visually dominant) → a divider → all the
 * informational context (what changed, cost, why nothing was planned) demoted
 * below in quieter type. The owner should be able to act, or close the email,
 * from everything ABOVE the divider alone.
 */
function renderEmail(data) {
  const { items = [], moreAwaiting = 0, failedCount = 0, throttled = null, runSkipped = null, executorSkipped = null, queueSummary = null, attention = null, stats, admin = null, config = {}, lastRunNote = null, awaitingTotal = 0 } = data;

  const parts = [];
  parts.push(`<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:560px;margin:0 auto;padding:18px 14px;color:#111;">`);

  // 1. The read-me-first line: action + cost + health, in one glance.
  parts.push(renderSummaryLine(data));

  // 2. Urgent banners. A skipped run or a queue-read failure is the first
  //    real content after the summary — never a silent no-op night.
  if (runSkipped) {
    parts.push(`<p style="font-size:14px;font-weight:700;color:#dc2626;margin:12px 0 12px;">⛔ ${esc(runSkipped)}</p>`);
  }
  // #476: a deliberate, expected deferral (opening-night monitor holding the
  // git tree) — distinct from runSkipped's auth/preflight failures, so it
  // gets its own amber (not red) banner, but still ranks above the routine
  // "for your records" section. Without this, a monitor night looked
  // identical to a genuine do-nothing night.
  if (executorSkipped) {
    parts.push(`<p style="font-size:14px;font-weight:700;color:#b45309;margin:12px 0 12px;">⏸ ${esc(executorSkipped)}</p>`);
  }
  if (throttled) {
    // `throttled` is a generic banner string — it may carry an actual
    // throttle, a Notion listing failure, or a missing-evidence notice, each
    // self-describing, so use a neutral marker not a hardcoded "Throttled:".
    parts.push(`<p style="font-size:13px;color:#b45309;margin:0 0 12px;">⚠️ ${esc(throttled)}</p>`);
  }

  // 3. Anything stalling the loop outranks routine taps — three silent-zero
  //    nights (07-17..19) is the incident this block fixes.
  const attentionHtml = renderAttentionBlock(attention);
  if (attentionHtml) parts.push(attentionHtml);

  // 4. THE action: approval cards, visually dominant, right up top.
  if (items.length) {
    parts.push(`<div style="height:6px;"></div>`);
    for (const item of items) parts.push(renderItem(item));
  }
  if (moreAwaiting > 0) {
    parts.push(`<p style="font-size:13px;color:#666;">+${moreAwaiting} more item${moreAwaiting > 1 ? 's' : ''} awaiting approval (shown over the next mornings).</p>`);
  }
  if (failedCount > 0) {
    parts.push(`<p style="font-size:13px;color:#666;margin:6px 0;">${failedCount} card${failedCount > 1 ? 's' : ''} failed overnight (details on the cards; nothing was pushed for them).</p>`);
  }

  // 5. The divider. Everything below is context, not action: what changed
  //    overnight, cost, and (on a 0-planned night) why nothing was planned.
  const tail = [];
  // Acceptance recheck (S3-T4): shadow-mode observation about work already
  // marked finished. Context, never action — see renderRecheckBlock.
  if (data.recheck) tail.push(renderRecheckBlock(data.recheck));
  // 0-planned night: say WHY (night-1 fix — a bare "nothing to approve" read
  // as a malfunction and the owner immediately distrusted it).
  if (!items.length && queueSummary) tail.push(renderQueueSummary(queueSummary));
  // Owner's daily "what changed / did anything get stuck" digest — data is
  // gathered fail-soft by scripts/lib/overnight-digest.js; null renders nothing.
  if (data.digest) tail.push(require('./overnight-digest.js').renderDigestBlock(data.digest));
  // Site health (card #364 owner merge decision 2026-07-26): health-check.js's
  // former standalone "BSC Daily"/"BSC URGENT" email now lands here instead —
  // one scheduled morning email, not two. null when no fresh snapshot exists.
  if (data.health) tail.push(renderHealthDigestBlock(data.health));
  // Card #497: the two remaining routine scheduled digests (score-drift +
  // opening-night radar) fold in the same way. null when no fresh snapshot.
  if (data.dailyDigest) tail.push(renderDailyDigestBlock(data.dailyDigest));
  if (data.openingDigest) tail.push(renderOpeningDigestBlock(data.openingDigest));
  // Card #511: reddit-engagement-digest.js's twice-daily "worth replying to"
  // digest folds in the same way — one scheduled morning email, not three.
  // null when no fresh snapshot exists.
  if (data.redditDigest) tail.push(renderRedditDigestBlock(data.redditDigest));
  tail.push(renderUsageBlock(stats, admin, config));

  // "Closed N finished tabs" (S4-T3): the owner watches the workspace list
  // shrink overnight; without this line nothing says who did it.
  if (Number.isFinite(data.prunedCount) && data.prunedCount > 0) {
    tail.push(`<p style="font-size:12px;color:#666;margin:0 0 10px;">Closed ${data.prunedCount} finished tab${data.prunedCount > 1 ? 's' : ''} from earlier sessions.</p>`);
  }

  // Parked cards (card #777) — see renderParkedCardsBlock.
  if (Array.isArray(data.parkedCards) && data.parkedCards.length) {
    tail.push(renderParkedCardsBlock(data.parkedCards, data.parkedCardsMoreCount));
  }

  const footerBits = [];
  if (lastRunNote) footerBits.push(esc(lastRunNote));
  footerBits.push(`${awaitingTotal} awaiting approval`);
  tail.push(`<p style="color:#999;font-size:11px;margin-top:12px;text-align:center;">${footerBits.join(' · ')} · Broadway Scorecard autonomous loop</p>`);

  parts.push(`<div style="border-top:2px solid #e5e5e5;margin:24px 0 0;padding-top:8px;">
    <div style="font-size:11px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;color:#bbb;margin:0 0 10px;">For your records</div>
    ${tail.join('\n')}
  </div>`);

  parts.push(`</div>`);
  return parts.join('\n');
}

module.exports = {
  settlingLine, renderHandledList,
  infoLines,
  renderEmail, renderItem, renderUsageBlock, renderQueueSummary, renderAttentionBlock, renderRecheckBlock, renderSummaryLine, summarizeQueue, skipBucket, extractWhy, esc,
  attentionCountOf, actionableAttentionCountOf, digestStuckCount,
  renderHealthDigestBlock, healthIssueCount, selectHealthRows,
  renderHealthScoreboard, renderAutofixBlock, plainHealthLine, autofixLoopDeadMessage, renderBehindTheScenesLine, prettyShowSlug,
  renderNamedDigestBlock, renderDailyDigestBlock, renderOpeningDigestBlock, renderRedditDigestBlock,
  buildPlainLanguageItemPrompt, sanitizePlainLanguageText,
  renderParkedCardsBlock,
  filterForbiddenQueued,
  renderNeedsAttentionBlock, isReportOnlyInfoRow, buildOwnerView, renderOwnerTopBlock, visitorProblemNames,
  renderTechnicalDetailsHeading, TECHNICAL_DETAILS_HEADING, ownerFixStatus, OWNER_HANDLED_STATES, OWNER_FIX_STATUS,
};
