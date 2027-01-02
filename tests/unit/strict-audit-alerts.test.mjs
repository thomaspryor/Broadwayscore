// BRO-7181: advisory --strict audits in data-health-check.yml route findings to a
// worker card (scripts/lib/audit-alert.js) instead of only turning a
// continue-on-error step red, and workflow-hygiene rule (ad) keeps that class
// from coming back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

const { buildAuditAlert, routeAuditDecisions, clampCardValue } = require('../../scripts/lib/audit-alert.js');
const { decideStarBandAlerts, splitByRebuild, publishedCarriesRating, nextRebuildSettles, rowKey, NO_JOIN_KEY, OUT_OF_BAND_KEY } = require('../../scripts/lib/star-band-drift-alert.js');
const { decideSyndicatedPairAlert, PAIR_ALERT_KEY } = require('../../scripts/audit-syndicated-critic-pairs.js');
const { decideDefaultCriticAlert, DIVERSITY_ALERT_KEY } = require('../../scripts/lib/default-critic-diversity.js');
const { findStrictAdvisoryWithoutAlert } = require('../../scripts/lib/audit-workflow-hygiene-rules.js');

const base = { conditionKey: 'k:x', title: (n) => `t ${n}`, intro: 'intro.', hint: 'hint' };

test('buildAuditAlert: empty rows resolve; rows route an auto warning with a 20h cooldown', () => {
  assert.deepEqual(buildAuditAlert({ ...base, rows: [], resolveReason: 'clean' }), { action: 'resolve', conditionKey: 'k:x', reason: 'clean' });
  const d = buildAuditAlert({ ...base, rows: ['a'] });
  assert.equal(d.action, 'route');
  assert.equal(d.alert.severity, 'warning');
  assert.equal(d.alert.disposition, 'auto');
  assert.equal(d.alert.cooldownHours, 20);
  assert.equal(d.alert.title, 't 1');
  assert.equal(d.alert.verify, undefined, 'router fallback verify keeps the card dispatchable');
});

test('buildAuditAlert: caps at 25 rows, states the overflow, clamps long or multi-line rows', () => {
  const rows = Array.from({ length: 30 }, (_, i) => `row ${i}`);
  const d = buildAuditAlert({ ...base, rows });
  assert.match(d.alert.description, /row 24\n- \.\.\.and 5 more/);
  assert.doesNotMatch(d.alert.description, /row 25/);
  const long = buildAuditAlert({ ...base, rows: ['x'.repeat(1000) + '\nSECOND LINE'] });
  const line = long.alert.description.split('\n').find((l) => l.startsWith('- x'));
  assert.ok(line.length <= 245, `row clamped (${line.length})`);
  assert.equal(clampCardValue({ text: 'BODY' }), '<object, not shown>');
});

test('routeAuditDecisions: routes and resolves through the router, never throws', async () => {
  const calls = [];
  const router = {
    routeAlert: async (a) => { calls.push(['route', a.conditionKey]); return { action: 'filed', linearIdentifier: 'BRO-1' }; },
    resolveCondition: (k) => { calls.push(['resolve', k]); },
  };
  const logs = [];
  await routeAuditDecisions([{ action: 'resolve', conditionKey: 'a', reason: 'r' }, buildAuditAlert({ ...base, rows: ['x'] })], 't', { router, log: (m) => logs.push(m), error: (m) => logs.push(m) });
  assert.deepEqual(calls, [['resolve', 'a'], ['route', 'k:x']]);
  assert.ok(logs.some((l) => /BRO-1/.test(l)));
  const boom = { routeAlert: async () => { throw new Error('linear down'); }, resolveCondition: () => {} };
  const errs = [];
  await routeAuditDecisions(buildAuditAlert({ ...base, rows: ['x'] }), 't', { router: boom, log: () => {}, error: (m) => errs.push(m) });
  assert.match(errs[0], /alert failed: linear down/);
});

test('star-band: no join files the input card and leaves the findings card alone', () => {
  const ds = decideStarBandAlerts({ publishedJoined: 0, publishedOutOfBand: [] });
  assert.equal(ds.length, 1);
  assert.equal(ds[0].action, 'route');
  assert.equal(ds[0].alert.conditionKey, NO_JOIN_KEY);
  assert.ok(!ds.some((d) => d.conditionKey === OUT_OF_BAND_KEY), 'missing input never resolves the out-of-band card');
});

test('star-band: clean run clears both keys; out-of-band rows carry numbers only', () => {
  const clean = decideStarBandAlerts({ publishedJoined: 100, publishedOutOfBand: [] });
  assert.deepEqual(clean.map((d) => [d.action, d.conditionKey]), [['resolve', NO_JOIN_KEY], ['resolve', OUT_OF_BAND_KEY]]);
  const hit = decideStarBandAlerts({ publishedJoined: 100, publishedOutOfBand: [{ file: 'show/outlet--critic.json', score: 40, source: 'llm', kind: 'star-band', detail: 'star 4/5 band 71-90', fullText: 'SECRET' }] });
  assert.equal(hit[1].action, 'route');
  assert.equal(hit[1].alert.conditionKey, OUT_OF_BAND_KEY);
  assert.match(hit[1].alert.description, /show\/outlet--critic\.json: published 40 \(llm\), star-band: star 4\/5 band 71-90/);
  assert.doesNotMatch(JSON.stringify(hit), /SECRET/);
});

test('syndicated pairs: either finding kind keeps the card open; both kinds listed', () => {
  const pair = { showId: 's', criticName: 'A Critic', secondary: 'observer', primary: 'guardian' };
  const un = { showId: 't', criticName: 'B Critic', outlets: ['deadline', 'thewrap'] };
  assert.equal(decideSyndicatedPairAlert([pair], []).action, 'route', 'a syndicated pair alone must not resolve');
  assert.equal(decideSyndicatedPairAlert([], [un]).action, 'route');
  const both = decideSyndicatedPairAlert([pair], [un]);
  assert.equal(both.alert.conditionKey, PAIR_ALERT_KEY);
  assert.match(both.alert.description, /observer and its syndication primary guardian/);
  assert.match(both.alert.description, /deadline and thewrap/);
  assert.deepEqual(decideSyndicatedPairAlert([], []).action, 'resolve');
});

test('default-critic diversity: rows name outlet, default critic and counts only', () => {
  const d = decideDefaultCriticAlert([{ outletId: 'nysr', defaultCritic: 'X Y', defaultCount: 10, unnamedCount: 3, others: [{ name: 'P Q', count: 4 }] }]);
  assert.equal(d.alert.conditionKey, DIVERSITY_ALERT_KEY);
  assert.match(d.alert.description, /nysr: defaultCritic X Y x10, unnamed 3, 1 other named critics/);
  assert.equal(decideDefaultCriticAlert([]).action, 'resolve');
});

// ── Rule (ad) class guard ───────────────────────────────────────────────
const step = (body) => `jobs:\n  a:\n    runs-on: x\n    steps:\n      - name: S\n${body}\n`;

test('rule (ad): advisory --strict without --alert is flagged', () => {
  const hits = findStrictAdvisoryWithoutAlert(step('        continue-on-error: true\n        run: node scripts/audit-x.js --strict'));
  assert.equal(hits.length, 1);
  assert.equal(hits[0].name, 'S');
  assert.match(hits[0].text, /--strict/);
});

test('rule (ad): --alert, an exemption comment, no continue-on-error, or --strict only in a comment pass', () => {
  assert.equal(findStrictAdvisoryWithoutAlert(step('        continue-on-error: true\n        run: node scripts/audit-x.js --strict --alert')).length, 0);
  assert.equal(findStrictAdvisoryWithoutAlert(step('        # strict-alert-exempt: PR check\n        continue-on-error: true\n        run: node scripts/audit-x.js --strict')).length, 0);
  assert.equal(findStrictAdvisoryWithoutAlert(step('        run: node scripts/audit-x.js --strict')).length, 0);
  assert.equal(findStrictAdvisoryWithoutAlert(step('        # exits 1 with --strict\n        continue-on-error: true  # the script exits 0 unless --strict\n        run: node scripts/audit-x.js')).length, 0);
  assert.equal(findStrictAdvisoryWithoutAlert(step('        # strict-alert-exempt:\n        continue-on-error: true\n        run: node scripts/audit-x.js --strict')).length, 1, 'an exemption needs a reason');
});

test('rule (ad): every workflow in the repo is clean (the class cannot come back)', () => {
  const dir = path.join(ROOT, '.github', 'workflows');
  const offenders = [];
  for (const f of fs.readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    for (const h of findStrictAdvisoryWithoutAlert(fs.readFileSync(path.join(dir, f), 'utf8'))) offenders.push(`${f}:${h.lineNum} ${h.name}`);
  }
  assert.deepEqual(offenders, []);
  const dh = fs.readFileSync(path.join(dir, 'data-health-check.yml'), 'utf8');
  for (const s of ['audit-star-band-drift.js', 'audit-syndicated-critic-pairs.js', 'audit-default-critic-diversity.js', 'audit-approved-fix-drift.js']) {
    assert.match(dh, new RegExp(`${s.replace('.', '\\.')} --strict --alert`), `${s} runs with --alert`);
  }
});

test('rule (ad): flag-name boundaries, per-command --alert, quoted true, accurate line number', () => {
  assert.equal(findStrictAdvisoryWithoutAlert(step('        continue-on-error: true\n        run: node scripts/audit-x.js --strict-ids')).length, 0, '--strict-ids is not --strict');
  assert.equal(findStrictAdvisoryWithoutAlert(step('        continue-on-error: true\n        run: node scripts/audit-x.js --strict --alert-only')).length, 1, '--alert-only is not --alert');
  assert.equal(findStrictAdvisoryWithoutAlert(step('        continue-on-error: true\n        run: |\n          node a.js --strict --alert\n          node b.js --strict')).length, 1, 'one --alert does not cover a sibling command');
  assert.equal(findStrictAdvisoryWithoutAlert(step('        continue-on-error: "true"\n        run: node a.js --strict')).length, 1);
  const [h] = findStrictAdvisoryWithoutAlert(step('        continue-on-error: true\n        # note\n        run: node a.js --strict  # trailing'));
  assert.equal(h.lineNum, 8);
});

// ── BRO-7182: the six audits rule (ad) had exempted ─────────────────────
const A = require('../../scripts/lib/strict-audit-alerts.js');

function assertRoute(decisions, key, n) {
  assert.equal(decisions.length, 1);
  const [d] = decisions;
  assert.equal(d.action, 'route');
  assert.equal(d.alert.conditionKey, key);
  assert.equal(d.alert.disposition, 'auto');
  assert.equal(d.alert.severity, 'warning');
  assert.equal(d.alert.cooldownHours, 20);
  assert.equal((d.alert.description.match(/^- /gm) || []).length, n);
  return d.alert;
}
function assertResolve(decisions, key) {
  assert.deepEqual(decisions.map((d) => [d.action, d.conditionKey]), [['resolve', key]]);
}

test('every condition key is distinct', () => {
  const keys = Object.values(A.KEYS);
  assert.equal(new Set(keys).size, keys.length);
});

test('sibling cast: routes scored hits only, resolves when clean, no decision on 0 scanned', () => {
  const hits = [
    { showId: 'sea-wall-2026', file: 'nyt--a-b.json', assignedScore: 88, siblingId: 'sea-wall-2019' },
    { showId: 'sea-wall-2026', file: 'blog--c.json', assignedScore: null, siblingId: 'sea-wall-2019' },
  ];
  const alert = assertRoute(A.decideSiblingCastAlert({ scanned: 40, hits }), A.KEYS.siblingCast, 1);
  assert.match(alert.description, /sea-wall-2026\/nyt--a-b\.json: score 88/);
  assert.match(alert.title, /^Wrong production: 1 scored review names/);
  // An unscored hit alone does not fail --strict, so it resolves.
  assertResolve(A.decideSiblingCastAlert({ scanned: 40, hits: [hits[1]] }), A.KEYS.siblingCast);
  assert.deepEqual(A.decideSiblingCastAlert({ scanned: 0, hits: [] }), []);
  assert.deepEqual(A.decideSiblingCastAlert(null), []);
});

test('UTC shift: routes found rows, resolves when clean, none on 0 scanned', () => {
  const found = [{ file: 'x/y.json', publishDate: '2026-10-02', corrected: '2026-10-01', source: 'rss-discovery' }];
  const alert = assertRoute(A.decideUtcShiftAlert({ scanned: 5, found }), A.KEYS.utcShift, 1);
  assert.match(alert.description, /x\/y\.json: publishDate 2026-10-02 should be 2026-10-01/);
  assertResolve(A.decideUtcShiftAlert({ scanned: 5, found: [] }), A.KEYS.utcShift);
  assert.deepEqual(A.decideUtcShiftAlert({ scanned: 0, found: [] }), []);
});

test('UK Show Score: never resolves without shows, buzz rows and archive files', () => {
  const ok = { showsCount: 10, buzzCount: 10, archiveFiles: 3 };
  assertRoute(A.decideUkShowScoreAlert({ ...ok, plan: [{ id: 'midnight', score: 92, rc: 351 }] }), A.KEYS.ukShowScore, 1);
  assertResolve(A.decideUkShowScoreAlert({ ...ok, plan: [] }), A.KEYS.ukShowScore);
  for (const missing of ['showsCount', 'buzzCount', 'archiveFiles']) {
    assert.deepEqual(A.decideUkShowScoreAlert({ ...ok, [missing]: 0, plan: [] }), [], missing);
  }
});

test('commercial contamination: fail and warn rows route; unreadable inputs make no decision', () => {
  const issues = [
    { severity: 'fail', key: 'hamilton', resolvedId: 'hamilton-2015', flags: ['WEEKLY_GT_CAP'] },
    { severity: 'warn', key: 'some-west-end-show', resolvedId: 'some-west-end-show', flags: ['OUT_OF_MARKET_SCOPE'] },
  ];
  const alert = assertRoute(A.decideCommercialContaminationAlert({ issues, recordsCount: 180, showsLoaded: true }), A.KEYS.commercialContamination, 2);
  assert.match(alert.description, /\[fail\] hamilton \(hamilton-2015\): WEEKLY_GT_CAP/);
  assert.match(alert.description, /\[warn\] some-west-end-show: OUT_OF_MARKET_SCOPE/);
  assertResolve(A.decideCommercialContaminationAlert({ issues: [], recordsCount: 180, showsLoaded: true }), A.KEYS.commercialContamination);
  assert.deepEqual(A.decideCommercialContaminationAlert({ issues: [], recordsCount: 180, showsLoaded: false }), []);
  assert.deepEqual(A.decideCommercialContaminationAlert({ issues: [], recordsCount: 0, showsLoaded: true }), []);
});

test('image source rejected: empty shows or source map makes no decision', () => {
  const rows = [{ id: 'fish', format: 'poster', path: '/images/shows/fish/poster.webp', source: 'https://example.com/a.jpg' }];
  assertRoute(A.decideImageSourceRejectedAlert({ rows, showsCount: 900, sourcesCount: 500 }), A.KEYS.imageSourceRejected, 1);
  assertResolve(A.decideImageSourceRejectedAlert({ rows: [], showsCount: 900, sourcesCount: 500 }), A.KEYS.imageSourceRejected);
  assert.deepEqual(A.decideImageSourceRejectedAlert({ rows: [], showsCount: 0, sourcesCount: 500 }), []);
  assert.deepEqual(A.decideImageSourceRejectedAlert({ rows: [], showsCount: 900, sourcesCount: 0 }), []);
});

test('applied fix plans: no rebuild lists means nothing was checked, so no decision', () => {
  const reported = [{ planFile: 'bro-1.json', file: 'show/x.json', field: 'wrongProduction', reason: 'includable-but-absent' }];
  const alert = assertRoute(A.decideAppliedFixPlansAlert({ reported, plansRead: 30, sawRebuild: true }), A.KEYS.appliedFixPlans, 1);
  assert.match(alert.description, /bro-1\.json: cleared wrongProduction on show\/x\.json, includable-but-absent/);
  assertResolve(A.decideAppliedFixPlansAlert({ reported: [], plansRead: 30, sawRebuild: true }), A.KEYS.appliedFixPlans);
  assert.deepEqual(A.decideAppliedFixPlansAlert({ reported: [], plansRead: 30, sawRebuild: false }), []);
  assert.deepEqual(A.decideAppliedFixPlansAlert({ reported: [], plansRead: 0, sawRebuild: true }), []);
});

test('cross-show URL flags (BRO-7815, BRO-9281): rows the vote is stuck on route, none resolve, empty scan decides nothing', () => {
  const items = [{ file: 'les-liaisons-dangereuses-2016/wnyc--x.json', otherShowId: 'les-liaisons-dangereuses-west-end-2026', reasons: ['own-date-fits-own-run'], settlerFailures: 3 }];
  const alert = assertRoute(A.decideCrossShowUrlFlagAlert({ scanned: 30000, items }), A.KEYS.crossShowUrlFlags, 1);
  assert.match(alert.description, /wnyc--x\.json: flagged as belonging to les-liaisons-dangereuses-west-end-2026; the model vote failed 3 times running/);
  // BRO-9281: the card fixes the settler; it never sends anyone to read texts.
  assert.doesNotMatch(alert.description, /Read each text/);
  assert.match(alert.description, /settle-held-out-reviews\.js/);
  assertResolve(A.decideCrossShowUrlFlagAlert({ scanned: 30000, items: [] }), A.KEYS.crossShowUrlFlags);
  assert.deepEqual(A.decideCrossShowUrlFlagAlert({ scanned: 0, items: [] }), []);
});

test('rows never carry multi-line free text', () => {
  const alert = assertRoute(A.decideUtcShiftAlert({ scanned: 1, found: [{ file: 'a\nb', publishDate: 'x', corrected: 'y', source: 's' }] }), A.KEYS.utcShift, 1);
  assert.doesNotMatch(alert.description.split('\n\n')[1], /a\nb/);
});

test('decisions go through routeAuditDecisions: route calls routeAlert, resolve calls resolveCondition, [] calls nothing', async () => {
  const calls = [];
  const router = { routeAlert: async (a) => { calls.push(['route', a.conditionKey]); return { action: 'created' }; }, resolveCondition: (k) => calls.push(['resolve', k]) };
  const quiet = { router, log: () => {}, error: () => {} };
  await routeAuditDecisions(A.decideImageSourceRejectedAlert({ rows: [{ id: 'a', format: 'poster', path: 'p', source: 's' }], showsCount: 1, sourcesCount: 1 }), 't', quiet);
  await routeAuditDecisions(A.decideImageSourceRejectedAlert({ rows: [], showsCount: 1, sourcesCount: 1 }), 't', quiet);
  await routeAuditDecisions(A.decideImageSourceRejectedAlert({ rows: [], showsCount: 0, sourcesCount: 1 }), 't', quiet);
  assert.deepEqual(calls, [['route', A.KEYS.imageSourceRejected], ['resolve', A.KEYS.imageSourceRejected]]);
});

test('audit-alert callers are visible to the alert-ledger lint (BRO-7182)', () => {
  // routeAuditDecisions() used to reach the router through `router = router || require(...)`, which the
  // require-graph AST walk cannot see, so no audit-alert caller was checked for staging the ledger.
  const { findRouterCallerScripts } = require('../../scripts/lib/alert-ledger-commit-check.js');
  const callers = findRouterCallerScripts(path.join(ROOT, 'scripts'));
  for (const s of ['audit-star-band-drift.js', 'audit-syndicated-critic-pairs.js', 'audit-sibling-production-cast.js',
    'fix-utc-shifted-publish-dates.js', 'purge-uk-show-score-audience.js', 'audit-commercial-contamination.js',
    'audit-image-source-rejected.js', 'audit-applied-fix-plans.js']) {
    assert.ok(callers.has(s), `${s} reaches routeAlert through audit-alert.js`);
  }
});

test('alert-ledger lint: an audit-alert-only script routes only with --alert or a variable in its own args', () => {
  const { invocationCanRoute, findMissingLedgerCommits } = require('../../scripts/lib/alert-ledger-commit-check.js');
  const callers = new Set(['gated.js', 'direct.js']);
  callers.alertGated = new Set(['gated.js']);
  assert.equal(invocationCanRoute('gated.js', 'node scripts/gated.js --strict', callers), false);
  assert.equal(invocationCanRoute('gated.js', 'node scripts/gated.js --gate | tee -a "$GITHUB_STEP_SUMMARY"', callers), false);
  assert.equal(invocationCanRoute('gated.js', 'node scripts/gated.js --strict --alert', callers), true);
  assert.equal(invocationCanRoute('gated.js', 'node scripts/gated.js $FLAGS', callers), true);
  assert.equal(invocationCanRoute('gated.js', 'node scripts/gated.js --alert-only', callers), false);
  assert.equal(invocationCanRoute('direct.js', 'node scripts/direct.js', callers), true, 'a direct router caller always counts');
  assert.equal(invocationCanRoute('other.js', 'node scripts/other.js --alert', callers), false);
  const wf = (cmd) => `jobs:\n  a:\n    runs-on: x\n    steps:\n      - run: ${cmd}\n`;
  assert.equal(findMissingLedgerCommits(wf('node scripts/gated.js --strict'), callers).length, 0);
  assert.equal(findMissingLedgerCommits(wf('node scripts/gated.js --strict --alert'), callers).length, 3);
});

test('BRO-7182 workflows run each audit with --alert and stage the router state in the same job', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, '.github', 'workflows', f), 'utf8');
  const { findMissingLedgerCommits, findRouterCallerScripts } = require('../../scripts/lib/alert-ledger-commit-check.js');
  const callers = findRouterCallerScripts(path.join(ROOT, 'scripts'));
  const want = {
    'check-corpus-drift.yml': ['audit-sibling-production-cast.js', 'fix-utc-shifted-publish-dates.js', 'purge-uk-show-score-audience.js'],
    'commercial-friday.yml': ['audit-commercial-contamination.js'],
    'commercial-weekly.yml': ['audit-commercial-contamination.js'],
    'fetch-all-image-formats.yml': ['audit-image-source-rejected.js'],
    'rebuild-reviews.yml': ['audit-applied-fix-plans.js'],
  };
  for (const [f, scripts] of Object.entries(want)) {
    const text = read(f);
    for (const s of scripts) assert.match(text, new RegExp(`${s.replace('.', '\\.')} --strict --alert`), `${f}: ${s}`);
    assert.deepEqual(findMissingLedgerCommits(text, callers), [], f);
    assert.doesNotMatch(text, /strict-alert-exempt: BRO-/, f);
  }
});

// BRO-8245 (supersedes BRO-8973's "two runs in a row"): the review file is read now, the published score is from the last rebuild.
const drift = { file: 'show/outlet--critic.json', score: 40, source: 'llm', kind: 'star-band', detail: 'star 4/5 band 71-90' };
const at = (iso) => Date.parse(iso);

test('BRO-8245: a rating newer than the last rebuild is awaiting, and neither files nor resolves', () => {
  const s = splitByRebuild([drift], { scannedAt: '2026-12-31T18:40:00Z', previous: { generatedAt: '2026-12-31T15:26:00Z', seen: {} }, now: at('2026-12-31T18:54:00Z') });
  assert.deepEqual([s.confirmed.length, s.awaiting.length], [0, 1]);
  assert.deepEqual(decideStarBandAlerts({ publishedJoined: 100, publishedOutOfBand: s.confirmed, publishedAwaitingRebuild: s.awaiting }).map((d) => d.conditionKey), [NO_JOIN_KEY]);
});

test('BRO-8245: seen by two runs with no rebuild between is still awaiting; once a rebuild has had the file it files', () => {
  const first = splitByRebuild([drift], { scannedAt: '2026-12-31T08:50:00Z', previous: { seen: {} }, now: at('2026-12-31T09:00:00Z') });
  const run = (scannedAt, now, row = drift) => splitByRebuild([row], { scannedAt, previous: { seen: first.seen }, now: at(now) });
  assert.equal(run('2026-12-31T08:50:00Z', '2026-12-31T10:00:00Z').awaiting.length, 1, 'no rebuild since');
  assert.equal(run('2026-12-31T09:10:00Z', '2026-12-31T10:00:00Z').awaiting.length, 1, 'that rebuild may have checked the files out before the change');
  const real = run('2026-12-31T09:45:00Z', '2026-12-31T10:00:00Z');
  assert.equal(real.confirmed.length, 1);
  assert.equal(decideStarBandAlerts({ publishedJoined: 100, publishedOutOfBand: real.confirmed })[1].alert.conditionKey, OUT_OF_BAND_KEY);
  assert.equal(run('2026-12-31T09:45:00Z', '2026-12-31T10:00:00Z', { ...drift, detail: 'star 4/5 stars band 71-90' }).confirmed.length, 1, 'a reworded rating keeps the clock');
  assert.equal(run('2026-12-31T08:50:00Z', '2027-01-01T09:30:00Z').confirmed.length, 1, 'a stalled rebuild does not hide it');
});

test('BRO-8245: anything unknown is reported: no history, no scan stamp; an old-format history dates its rows', () => {
  const now = at('2026-12-31T10:00:00Z');
  const scannedAt = '2026-12-31T09:45:00Z';
  assert.equal(splitByRebuild([drift], { scannedAt, previous: null, now }).confirmed.length, 1);
  assert.equal(splitByRebuild([drift], { scannedAt: null, previous: { seen: {} }, now }).confirmed.length, 1);
  assert.equal(splitByRebuild([drift], { scannedAt, previous: { generatedAt: '2026-12-31T07:00:00Z', rowKeys: [rowKey(drift)] }, now }).confirmed.length, 1);
  assert.equal(splitByRebuild([drift], { scannedAt, previous: { generatedAt: '2026-12-31T07:00:00Z', rowKeys: [] }, now }).awaiting.length, 1);
});

test('BRO-8245: a wrong score cannot restart its clock, and proof the rebuild had the rating needs no clock', () => {
  const now = at('2026-12-31T10:00:00Z');
  const seen = { [rowKey(drift)]: '2026-12-31T07:00:00.000Z' };
  // file unreadable this run (no row, not judged clean): the date survives; judged clean: forgotten
  assert.deepEqual(splitByRebuild([], { scannedAt: '2026-12-31T09:45:00Z', previous: { seen }, now }).seen, seen);
  assert.deepEqual(splitByRebuild([], { scannedAt: '2026-12-31T09:45:00Z', previous: { seen }, now, cleanKeys: new Set([rowKey(drift)]) }).seen, {});
  const ctx = { scannedAt: '2026-12-31T09:45:00Z', previous: { seen: {} }, now };
  assert.equal(splitByRebuild([{ ...drift, rebuildHadRating: true }], ctx).confirmed.length, 1, 'confirmed on the first sighting');
  assert.equal(publishedCarriesRating({ originalScore: '4/5 stars' }, '4/5'), true);
  assert.equal(publishedCarriesRating({ originalScore: '4/5 stars' }, '5/5 stars'), false);
  assert.equal(publishedCarriesRating({}, null), false, 'two missing ratings are not a match');
  // a rebuild skips a show the opening-night lane holds
  assert.equal(splitByRebuild([drift], { ...ctx, previous: { seen }, unscannedShows: ['show'] }).awaiting.length, 1);
});

test('BRO-10065: a rule newer than the last rebuild waits for it; a score today\'s code would still publish wrong does not', () => {
  const grade = { originalScore: 'C+', originalScoreSource: 'page-rating-vote', outletId: 'bobs-theater-blog', fullText: 'A full review.' };
  assert.equal(nextRebuildSettles(grade, 2, () => ({ score: 64 })), true, 'in band 59-64 on the next rebuild');
  assert.equal(nextRebuildSettles(grade, 2, () => ({ score: 67 })), false, 'still outside: the published score is a real defect');
  assert.equal(nextRebuildSettles(grade, 2, () => null), false, 'unknown is reported');
  const { getBestScore } = require('../../scripts/lib/rebuild-helpers.js');
  assert.equal(nextRebuildSettles(grade, 2, getBestScore), true, 'the real scorer puts a stored C+ inside its band');
  const src = fs.readFileSync(new URL('../../scripts/audit-star-band-drift.js', import.meta.url), 'utf8');
  assert.match(src, /publishedCarriesRating\(d, pub\.originalRating\) && !nextRebuildSettles\(\{ \.\.\.d, _showCategory: show\.category \}, TOL, getBestScore\) \? \{ rebuildHadRating: true \}/, 'the audit asks before calling it proof');
});

// The audit's real runs of 2026-12-30/31 (data/audit/star-band-drift.json history). `scan`: the newest rebuild pushed to
// broadway-scorecard-data before that run (its push time, so the latest the scan can have been).
test('BRO-8245: replay of the runs that raised this alarm: only the real one files', () => {
  const row = (file, detail) => ({ file, score: 1, source: 'x', kind: 'star-band', detail });
  const paranormal = row('paranormal-activity-chicago-regional-2025/chicago-sun-times--steven-oxman.json', 'star 4/4 stars band 91-100');
  const saigon = row('miss-saigon-tour-2018/chicago-sun-times--catey-sullivan.json', 'all models Positive (70-82); published bucket Rave');
  const weir = row('the-weir-west-end-2014/observer--emma-john.json', 'star 4/5 stars band 71-90');
  const gatsby = row('the-great-gatsby-west-end-2025/theupcoming--antonia-georgiou.json', 'star 5/5 stars band 91-100');
  const lesMis = row('les-miserables-tour-2022/arts-knoxville--alan-sherrod.json', 'star 5/5 stars band 91-100');
  const runs = [
    ['2026-12-30T06:57:14Z', '2026-12-30T06:45:29Z', [paranormal]],
    ['2026-12-30T09:23:01Z', '2026-12-30T09:20:28Z', [paranormal]],
    ['2026-12-30T10:20:45Z', '2026-12-30T10:13:37Z', []],
    ['2026-12-31T04:24:36Z', '2026-12-31T04:02:56Z', [saigon]],
    ['2026-12-31T09:33:53Z', '2026-12-31T09:33:17Z', []],
    ['2026-12-31T15:26:08Z', '2026-12-31T15:13:27Z', [weir]],
    ['2026-12-31T18:54:43Z', '2026-12-31T18:49:49Z', [gatsby, lesMis]],
  ];
  let previous = { generatedAt: '2026-12-29T09:44:18Z', seen: {} };
  const filed = [];
  for (const [now, scannedAt, rows] of runs) {
    const s = splitByRebuild(rows, { scannedAt, previous, now: at(now) });
    filed.push(...s.confirmed.map((r) => `${now} ${r.file.split('/')[0]}`));
    previous = { generatedAt: now, seen: s.seen };
  }
  assert.deepEqual(filed, ['2026-12-30T09:23:01Z paranormal-activity-chicago-regional-2025']);
});
