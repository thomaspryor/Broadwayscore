// BRO-7171 Stage 4: terminal "text cannot be recovered" state. One validity
// predicate, used by the gap classifier and classifyIncompleteReason; durable
// across rebases; cleared by a url change or a recorded clear.
// Run: node --test scripts/lib/gap-terminal.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // BRO-9446: validateTerminal looks shows up by id; never the live file
const GT = require('./gap-terminal.js');
const { classifyTextGap } = require('./text-gap-classify.js');
const { classifyIncompleteReason } = require('./incomplete-reason.js');
const guard = require('./review-write-guard.js');
const { URL_DERIVED_FIELDS } = require('./url-change-invariant.js');
const { clearFailureFlags } = require('./clear-failure-flags.js');

const NOW = Date.parse('2026-11-09T00:00:00Z');
const oldShow = { status: 'closed', openingDate: '2012-03-01', closingDate: '2012-09-01' }; // BRO-9446: settled run
const recentShow = { openingDate: '2026-03-01' };

function stub(over = {}) {
  return { showId: 's', outletId: 'wolf-entertainment-guide', url: null, contentTier: 'excerpt', fullText: '', dtliExcerpt: 'A fine evening.', assignedScore: 72, ...over };
}
const auto = (review) => GT.buildTerminalRecord({ review, reason: 'OUTLET_DEFUNCT', decidedBy: 'gap-terminal-auto', evidence: ['dns: wolfentertainmentguide.com ENOTFOUND 2026-11-09'], nowIso: '2026-11-09T00:00:00Z' });

test('valid auto record on a historic show is TERMINAL and permanently_unavailable', () => {
  const r = stub();
  r.textUnrecoverable = auto(r);
  assert.deepEqual(GT.validateTerminal(r, { recency: 'historic' }), { valid: true, reason: 'OUTLET_DEFUNCT' });
  const g = classifyTextGap(r, null, { show: oldShow, nowMs: NOW });
  assert.equal(g.gapClass, 'TERMINAL');
  assert.equal(g.open, false);
  assert.deepEqual(classifyIncompleteReason(r, null), { incompleteReason: 'permanently_unavailable', incompleteDetail: 'OUTLET_DEFUNCT' });
  // still a scored review: nothing about the record touches the score or excerpt
  assert.equal(r.assignedScore, 72);
});

test('recent shows are never terminal, whoever decided', () => {
  const r = stub();
  r.textUnrecoverable = { ...auto(r), reason: 'PAYWALL_NO_ACCESS', approvedBy: 'owner: approve all' };
  assert.equal(GT.validateTerminal(r, { recency: 'recent' }).reason, 'recent_show');
  assert.notEqual(classifyTextGap(r, null, { show: recentShow, nowMs: NOW }).gapClass, 'TERMINAL');
});

test('owner reasons need approvedBy; unknown reasons, no evidence, old policy are invalid', () => {
  const r = stub();
  r.textUnrecoverable = { ...auto(r), reason: 'PAYWALL_NO_ACCESS' };
  assert.equal(GT.validateTerminal(r).reason, 'owner_approval_missing');
  r.textUnrecoverable = { ...auto(r), reason: 'GAVE_UP' };
  assert.equal(GT.validateTerminal(r).reason, 'unknown_reason');
  r.textUnrecoverable = { ...auto(r), evidence: [] };
  assert.equal(GT.validateTerminal(r).reason, 'no_evidence');
  r.textUnrecoverable = { ...auto(r), policyVersion: 0 };
  assert.equal(GT.validateTerminal(r).reason, 'policy_version');
  // the pre-Stage-4 shape (reason/decidedAt/evidence only) no longer counts
  r.textUnrecoverable = { reason: 'x', decidedAt: '2026-01-01', evidence: ['y'] };
  assert.equal(classifyTextGap(r, null, { show: oldShow, nowMs: NOW }).gapClass === 'TERMINAL', false);
});

test('a url change invalidates the record and the url-change invariant clears it', () => {
  const r = stub({ url: 'https://old.example.com/review' });
  r.textUnrecoverable = auto(r);
  assert.equal(GT.validateTerminal({ ...r, url: 'https://new.example.com/review' }).reason, 'url_changed');
  assert.equal(GT.validateTerminal({ ...r, url: null }).reason, 'url_changed');
  assert.ok(URL_DERIVED_FIELDS.includes('textUnrecoverable'));
});

test('grouping: recent and routable rows never terminal; auto only with DNS + archive evidence', () => {
  const rows = [
    { reviewKey: 'a/x.json', recency: 'recent', strategy: null, gapClass: 'NO_URL', outletId: 'wolf' },
    { reviewKey: 'b/x.json', recency: 'historic', strategy: 'ARCHIVE', gapClass: 'URL_DEAD', outletId: 'v' },
    { reviewKey: 'c/x.json', recency: 'historic', strategy: null, gapClass: 'NO_URL', subclass: 'PRINT_OR_DEFUNCT', outletId: 'wolf', url: null },
    { reviewKey: 'd/x.json', recency: 'historic', strategy: null, gapClass: 'URL_DEAD', outletId: 'dead', url: 'https://dead.example/r' },
    { reviewKey: 'e/x.json', recency: 'historic', strategy: null, gapClass: 'URL_DEAD', outletId: 'alive', url: 'https://alive.example/r' },
    { reviewKey: 'f/x.json', recency: 'historic', strategy: null, gapClass: 'PAYWALL_PAGE', outletId: 'telegraph', url: 'https://telegraph.co.uk/r' },
    { reviewKey: 'g/x.json', recency: 'historic', strategy: null, gapClass: 'NO_URL', subclass: 'AGG_REF', outletId: 'alive', url: null },
    { reviewKey: 'h/x.json', recency: 'historic', strategy: null, gapClass: 'GARBAGE_PAGE', outletId: 'alive', url: 'https://alive.example/g' },
  ];
  const empty = [{ strategy: 'ARCHIVE', outcome: 'no_evidence', reason: 'archive_empty', runId: 'r1' }];
  const att = new Map([['d/x.json', empty], ['e/x.json', empty]]);
  const hosts = { wolf: 'wolf.example', dead: 'dead.example', alive: 'alive.example', telegraph: 'telegraph.co.uk' };
  const g = GT.groupTerminalCandidates(rows, att, { deadHosts: new Map([['wolf.example', 'ENOTFOUND'], ['dead.example', 'ENOTFOUND']]), hostFor: (r) => hosts[r.outletId] });
  assert.deepEqual(g.auto.map((a) => a.row.reviewKey), ['c/x.json', 'd/x.json']);
  assert.ok(g.auto.every((a) => a.reason === 'OUTLET_DEFUNCT' && a.evidence.length === 2));
  assert.deepEqual(g.owner.URL_DEAD_NO_ARCHIVE.map((a) => a.row.reviewKey), ['e/x.json']);
  // No attempts logged: neither the Telegraph paywall row nor the no-url row
  // is written off (it used to be, by outlet / class rule).
  assert.deepEqual(g.owner.PAYWALL_NO_ACCESS, []);
  assert.deepEqual(g.owner.NOT_FINDABLE, []);
  assert.deepEqual(g.open, { recent_never_terminal: 1, route_left_to_try: 1, 'no_evidence_yet:GARBAGE_PAGE': 1, 'no_evidence_yet:PAYWALL_PAGE': 1, 'no_evidence_yet:NO_URL': 1 });
});

test('ship-check: waiting rows, owned rows, garbage and pre-reopen evidence never go terminal', () => {
  const base = { recency: 'historic', strategy: null, outletId: 'dead', url: 'https://dead.example/r' };
  const rows = [
    { ...base, reviewKey: 'cool/x.json', gapClass: 'NO_URL', url: null, skipped: [{ strategy: 'AGG_LINK', reason: 'collector_cooldown' }] },
    { ...base, reviewKey: 'own/x.json', gapClass: 'URL_DEAD', skipped: [{ strategy: 'ANY', reason: 'manual_tier' }] },
    { ...base, reviewKey: 'garb/x.json', gapClass: 'GARBAGE_PAGE', url: null, skipped: [{ strategy: 'REFETCH_FREE', reason: 'no_url' }] },
    { ...base, reviewKey: 'reop/x.json', gapClass: 'URL_DEAD', skipped: [{ strategy: 'URL_REDISCOVER', reason: 'disabled' }] },
    { ...base, reviewKey: 'ok/x.json', gapClass: 'NO_URL', url: null, skipped: [{ strategy: 'URL_REDISCOVER', reason: 'disabled' }] },
  ];
  const att = new Map([['reop/x.json', [
    { strategy: 'ARCHIVE', outcome: 'no_evidence', reason: 'archive_empty', runId: 'old' },
    { strategy: 'ANY', outcome: 'reopened', reason: 'url_changed' },
  ]]]);
  const g = GT.groupTerminalCandidates(rows, att, { deadHosts: new Map([['dead.example', 'ENOTFOUND']]), hostFor: () => 'dead.example' });
  assert.deepEqual(g.auto.map((a) => a.row.reviewKey), ['ok/x.json']);
  assert.equal(g.open.waiting_on_retry, 1);
  assert.equal(g.open['owned:manual_tier'], 1);
  assert.equal(g.open['no_evidence_yet:GARBAGE_PAGE'], 1);
  assert.equal(g.open['no_evidence_yet:URL_DEAD'], 1);
});

// Owner challenge 2026-11-09 (BRO-7171): 14 Telegraph reviews went to the
// owner as PAYWALL_NO_ACCESS by an outlet rule with ZERO ledger attempts, and
// 780 NO_URL reviews as NOT_FINDABLE after a SERP pilot on one outlet. A write-
// off now needs a logged failure on every route, never an outlet or class rule.
test('class guard: PAYWALL_NO_ACCESS only after a logged failure on every access route, never by outlet', () => {
  const base = { recency: 'historic', strategy: null, skipped: [{ strategy: 'ARCHIVE', reason: 'disabled' }] };
  const rows = [
    // no url: no paywall was ever met, whatever the outlet
    { ...base, reviewKey: 'tel-nourl/x.json', gapClass: 'NO_URL', subclass: 'AGG_REF', outletId: 'telegraph', url: null },
    // paywalled page, no attempts logged
    { ...base, reviewKey: 'tel-none/x.json', gapClass: 'PAYWALL_PAGE', outletId: 'telegraph', url: 'https://www.telegraph.co.uk/r/' },
    // free + archive failed, paid fetch never tried
    { ...base, reviewKey: 'tel-part/x.json', gapClass: 'PAYWALL_PAGE', outletId: 'telegraph', url: 'https://www.telegraph.co.uk/p/' },
    // every route failed: owner group A, evidence names each route
    { ...base, reviewKey: 'any-all/x.json', gapClass: 'PAYWALL_PAGE', outletId: 'some-paper', url: 'https://paper.example/a/' },
  ];
  const fail = (strategy, outcome = 'rejected', reason = 'paywall') => ({ strategy, outcome, reason, runId: 'r', ts: '2026-11-09T01:00:00Z' });
  const att = new Map([
    ['tel-part/x.json', [fail('REFETCH_FREE'), fail('ARCHIVE', 'no_evidence', 'archive_empty')]],
    ['any-all/x.json', [fail('REFETCH_FREE'), fail('PAID_FETCH'), fail('ARCHIVE', 'no_evidence', 'archive_empty'), fail('BROWSER_SESSION', 'auth_failed', 'login')]],
  ]);
  const g = GT.groupTerminalCandidates(rows, att, { hostFor: () => 'alive.example', hasAdapter: (r) => r.outletId === 'some-paper' });
  assert.equal(GT.NO_ACCESS_OUTLETS, undefined, 'no outlet-level write-off list');
  assert.deepEqual(g.owner.PAYWALL_NO_ACCESS.map((a) => a.row.reviewKey), ['any-all/x.json']);
  const ev = g.owner.PAYWALL_NO_ACCESS[0].evidence.join(' | ');
  for (const r of ['REFETCH_FREE', 'PAID_FETCH', 'ARCHIVE', 'BROWSER_SESSION']) assert.match(ev, new RegExp(r));
  assert.deepEqual(g.owner.NOT_FINDABLE, []);
  assert.equal(g.open['no_evidence_yet:NO_URL'], 1);
  assert.equal(g.open['no_evidence_yet:PAYWALL_PAGE'], 2);
});

test('class guard: NOT_FINDABLE only after every url-finding method completed without a usable link', () => {
  const base = { recency: 'historic', strategy: null, gapClass: 'NO_URL', subclass: 'AGG_REF', outletId: 'alive', url: null, skipped: [] };
  const rows = [
    { ...base, reviewKey: 'none/x.json' },
    { ...base, reviewKey: 'part/x.json' },
    { ...base, reviewKey: 'err/x.json' },
    { ...base, reviewKey: 'all/x.json' },
  ];
  const UF = require('./gap-url-find.js');
  const allDone = Object.fromEntries(UF.METHODS.map((m) => [m, 'no_candidates']));
  const row = (methods, ts = '2026-11-09T01:00:00Z') => ({ strategy: 'URL_FIND', outcome: 'no_evidence', reason: 'url_not_found', runId: 'r', ts, detail: { policy: 2, refusalPolicy: UF.REFUSAL_POLICY, serpPolicy: UF.SERP_POLICY, methods } });
  const att = new Map([
    ['part/x.json', [row({ AGG_LINK: 'no_candidates', WAYBACK_CDX: 'no_candidates' })]],
    ['err/x.json', [row({ ...allDone, WAYBACK_CDX: 'error' })]],
    // methods completed over two nights still count (union of live rows)
    ['all/x.json', [row({ ...allDone, SERP: 'skipped_paid' }), row({ SERP: 'candidates_refused' }, '2026-11-10T01:00:00Z')]],
  ]);
  const g = GT.groupTerminalCandidates(rows, att, { hostFor: () => 'alive.example' });
  assert.deepEqual(g.owner.NOT_FINDABLE.map((a) => a.row.reviewKey), ['all/x.json']);
  assert.ok(g.owner.NOT_FINDABLE[0].evidence.some((e) => /SERP/.test(e)));
  assert.equal(g.open['no_evidence_yet:NO_URL'], 3);
  // BRO-8949: a junk outlet id (bww-roundup parse artifact) is never written off, even with every method answered.
  const junk = [{ ...base, reviewKey: 'all/x.json', outletId: 'her-voice-is-not-ideally-tuned' }];
  const gj = GT.groupTerminalCandidates(junk, att, { hostFor: () => 'alive.example', isRegisteredOutlet: (id) => id === base.outletId });
  assert.equal(gj.owner.NOT_FINDABLE.length, 0);
  assert.equal(gj.open['no_evidence_yet:unregistered_outlet'], 1);
  const gk = GT.groupTerminalCandidates([{ ...base, reviewKey: 'all/x.json' }], att, { hostFor: () => 'alive.example', isRegisteredOutlet: (id) => id === base.outletId });
  assert.equal(gk.owner.NOT_FINDABLE.length, 1, 'a registered outlet still qualifies');
});

test('ship-check: a terminal record never masks a garbage fetch (scorer reads incompleteReason)', () => {
  const r = stub({ fullText: 'Subscribe now to keep reading' });
  r.textUnrecoverable = auto(r);
  const res = classifyIncompleteReason(r, { failureReason: 'garbage_content', garbageReason: 'nav chrome', failureCount: 2 });
  assert.equal(res.incompleteReason, 'scraper_garbage');
});

test('durable across a rebase; a recorded clear is honored (three-way sync)', () => {
  assert.ok(guard.PROTECTED_FIELDS.includes('textUnrecoverable'));
  assert.ok(guard.PROTECTED_FIELDS.includes('textUnrecoverableClearReason'));
  const { MANUAL_FIELDS } = require('./restore-protected-fields.js');
  assert.ok(MANUAL_FIELDS.includes('textUnrecoverable'));
  const committed = stub();
  committed.textUnrecoverable = auto(committed);
  // lost without a breadcrumb: not an intentional clear (restore puts it back)
  assert.equal(guard.isIntentionalClear('textUnrecoverable', stub(), committed), false);
  // clearFailureFlags on a recovered (complete) file retires it WITH the breadcrumb
  const local = { ...committed, contentTier: 'complete', fullText: 'x'.repeat(3000) };
  assert.ok(clearFailureFlags(local).includes('textUnrecoverable'));
  assert.equal(local.textUnrecoverable, undefined);
  assert.match(local.textUnrecoverableClearReason, /^text recovered/);
  assert.equal(guard.isIntentionalClear('textUnrecoverable', local, committed), true);
});

test('BRO-8949/BRO-9365: the standing approval covers groups A, B and C, and its records validate', () => {
  assert.deepEqual([...GT.STANDING_APPROVAL.groups], ['PAYWALL_NO_ACCESS', 'URL_DEAD_NO_ARCHIVE', 'NOT_FINDABLE']);
  assert.deepEqual([...GT.STANDING_APPROVAL.groups].sort(), [...GT.OWNER_REASONS].sort(), 'every owner group is standing');
  assert.match(GT.STANDING_APPROVAL.approvedBy, /2026-12-03/);
  assert.match(GT.STANDING_APPROVAL.approvedBy, /2026-12-14/);
  for (const reason of ['PAYWALL_NO_ACCESS', 'URL_DEAD_NO_ARCHIVE']) {
    const r = { outletId: 'alive', url: 'https://example.com/r' };
    r.textUnrecoverable = GT.buildTerminalRecord({ review: r, reason, evidence: ['url dead (http_404)', 'wayback: no capture'], decidedBy: 'owner-standing', approvedBy: GT.STANDING_APPROVAL.approvedBy });
    assert.equal(GT.validateTerminal(r, { recency: 'historic' }).valid, true, reason);
    assert.equal(GT.validateTerminal(r, { recency: 'recent' }).valid, false, `${reason}: recent shows are never closed`);
  }
  assert.deepEqual(GT.ownerBatchGroups(['PAYWALL_NO_ACCESS', 'URL_DEAD_NO_ARCHIVE', 'NOT_FINDABLE', 'SOME_FUTURE_GROUP']), ['SOME_FUTURE_GROUP'], 'owner batch never re-asks a standing group');
});

test('BRO-9365: the standing cap is per group, so one spike never blocks the others', () => {
  const items = (n) => Array.from({ length: n }, (_, i) => ({ row: { reviewKey: `s/${i}.json` } }));
  assert.deepEqual(GT.standingPlan({ PAYWALL_NO_ACCESS: items(2), URL_DEAD_NO_ARCHIVE: items(301), NOT_FINDABLE: items(5) }, 300),
    { apply: ['PAYWALL_NO_ACCESS', 'NOT_FINDABLE'], refused: [{ group: 'URL_DEAD_NO_ARCHIVE', count: 301, cap: 300 }] });
  assert.deepEqual(GT.standingPlan({}, 300), { apply: [], refused: [] });
  assert.deepEqual(GT.standingPlan({ NOT_FINDABLE: items(300) }, 300), { apply: ['NOT_FINDABLE'], refused: [] }, 'at the cap is allowed');
  const review = { outletId: 'alive', url: null };
  review.textUnrecoverable = GT.buildTerminalRecord({ review, reason: 'NOT_FINDABLE', evidence: ['SERP: no_candidates'], decidedBy: 'owner-standing', approvedBy: GT.STANDING_APPROVAL.approvedBy });
  assert.equal(GT.validateTerminal(review, { recency: 'historic' }).valid, true);
  assert.equal(GT.validateTerminal(review, { recency: 'recent' }).valid, false, 'recent shows are never closed');
});

test('BRO-8949 ship-check: the standing run has a per-run cap and the CLI honours clears', () => {
  assert.ok(GT.STANDING_MAX_PER_RUN > 0 && GT.STANDING_MAX_PER_RUN <= 500);
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../gap-terminal.js'), 'utf8');
  assert.match(src, /honorClears && !GT\.standingMayWrite\(data\)/);
  assert.equal(GT.standingMayWrite({ textUnrecoverableClearReason: 'owner reversed it (2026-12-08)' }), false);
  assert.equal(GT.standingMayWrite({ url: null }), true);
  assert.match(src, /honorClears: true/);
});

test('BRO-9198: an inspected spike closes under a dated, bounded allowance; anything else over the cap still refuses', () => {
  const items = (n) => Array.from({ length: n }, (_, i) => ({ row: { reviewKey: `s/${i}.json` } }));
  const at = (iso) => (g) => GT.standingCapFor(g, { now: Date.parse(iso) });
  // 2026-12-24 to 12-28: 317 in group C against the 300 cap, refused whole every night.
  assert.deepEqual(GT.standingPlan({ NOT_FINDABLE: items(317) }, 300).apply, []);
  assert.deepEqual(GT.standingPlan({ NOT_FINDABLE: items(317) }, at('2026-12-30T07:00:00Z')).apply, ['NOT_FINDABLE']);
  // the allowance is for that group, up to its max, until its date
  assert.deepEqual(GT.standingPlan({ URL_DEAD_NO_ARCHIVE: items(301) }, at('2026-12-30T07:00:00Z')).refused, [{ group: 'URL_DEAD_NO_ARCHIVE', count: 301, cap: 300 }]);
  assert.equal(GT.standingPlan({ NOT_FINDABLE: items(451) }, at('2026-12-30T07:00:00Z')).refused.length, 1);
  assert.equal(GT.standingPlan({ NOT_FINDABLE: items(317) }, at('2027-02-01T07:00:00Z')).refused.length, 1);
  assert.equal(GT.standingPlan({ NOT_FINDABLE: items(1) }, 0).refused.length, 1, 'a cap of 0 closes nothing');
  assert.equal(GT.standingPlan({ NOT_FINDABLE: items(1) }, NaN).refused.length, 1, 'an unreadable cap refuses');
  for (const a of GT.STANDING_INSPECTED) {
    assert.ok(GT.STANDING_APPROVAL.groups.includes(a.group) && a.max <= 500 && /BRO-\d+/.test(a.why), JSON.stringify(a));
    const days = (Date.parse(a.until) - Date.parse((/20\d\d-\d\d-\d\d/.exec(a.why) || [])[0])) / 864e5;
    assert.ok(days > 0 && days <= 21, `allowance must name its inspection date and expire within 21 days: ${JSON.stringify(a)}`);
  }
});

test('BRO-9198: the refusal the CLI prints is the one the nightly parses onto its row', () => {
  const { refused } = GT.standingPlan({ NOT_FINDABLE: Array(317).fill({}) }, 300);
  const line = GT.standingRefusalLine('C', refused[0]);
  assert.deepEqual(GT.parseStandingRefusals(`noise\n${line}\n`), [{ group: 'C', count: 317, cap: 300 }]);
  assert.deepEqual(GT.parseStandingRefusals(null), []);
  const fs = require('fs');
  assert.match(fs.readFileSync(require.resolve('../gap-terminal.js'), 'utf8'), /console\.error\(GT\.standingRefusalLine\(/);
  assert.match(fs.readFileSync(require.resolve('../gap-recovery-nightly.js'), 'utf8'), /refused: require\('\.\/lib\/gap-terminal'\)\.parseStandingRefusals\(gt\.stderr\)/);
});
