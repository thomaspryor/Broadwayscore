// Tests for scripts/lib/account-metrics.js (BRO-4615). Requires the real module.
// Run: node --test scripts/lib/account-metrics.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const m = require('./account-metrics.js');
const here = path.dirname(fileURLToPath(import.meta.url));

const NOW = Date.parse('2026-12-10T12:00:00Z'); // a Thursday, after the accounts launch
const iso = (daysAgo) => new Date(NOW - daysAgo * 86400000).toISOString();

test('slimUsers drops CI test accounts and never keeps an email', () => {
  const out = m.slimUsers([
    { id: 'a', email: 'person@example.com', created_at: iso(1), last_sign_in_at: iso(0), app_metadata: { provider: 'google' } },
    { id: 't', email: `ugc-roundtrip+x-1${m.TEST_EMAIL_SUFFIX}`, created_at: iso(0), app_metadata: { provider: 'email' } },
    { id: 'b', email: null, created_at: iso(3), app_metadata: { provider: 'apple' } },
  ]);
  assert.deepEqual(out.map((u) => u.id), ['a', 'b']);
  assert.ok(!JSON.stringify(out).includes('@'), 'no email in the result');
  assert.equal(out[1].provider, 'apple');
});

test('summarizeAccounts counts totals, new per day/week and accounts that saved something', () => {
  const users = m.slimUsers([
    { id: 'a', created_at: iso(0), last_sign_in_at: iso(0), app_metadata: { provider: 'google' } },
    { id: 'b', created_at: iso(2), last_sign_in_at: iso(10), app_metadata: { provider: 'google' } },
    { id: 'c', created_at: iso(20), app_metadata: { provider: 'apple' } },
  ]);
  const s = m.summarizeAccounts(users, {
    ratings: [{ user_id: 'a', rating: 4 }, { user_id: 'a', rating: 5 }, { user_id: 'ghost-test-user', rating: 3 }],
    watchlist: [{ user_id: 'b' }],
    lists: [],
  }, NOW);
  assert.equal(s.total, 3);
  assert.equal(s.newToday, 1);
  assert.equal(s.newLast7, 2);
  assert.equal(s.newLast30, 3);
  assert.equal(s.signedInLast7, 1);
  assert.deepEqual(s.providers, { google: 2, apple: 1 });
  assert.equal(s.ratings, 2, "a removed test account's rows are not counted");
  assert.equal(s.withRating, 1);
  assert.equal(s.withWatchlist, 1);
  assert.equal(s.withAnything, 2);
  assert.equal(s.daily.length, 60);
  assert.equal(s.daily.at(-1).date, '2026-12-10');
  assert.equal(s.daily.at(-1).newAccounts, 1);
  assert.equal(s.weeks.length, 12);
  assert.equal(s.weeks.at(-1).week, '2026-12-07');
  assert.equal(s.weeks.at(-1).newAccounts, 2, 'Mon 10-05 .. Thu 10-08: a (today) + b (Tue)');
  assert.equal(s.weeks.at(-1).partial, true);
});

test('zero-star reviews are seen activity, never star ratings (BRO-9518 cousin)', () => {
  const users = m.slimUsers([{ id: 'unrated', created_at: iso(1) }, { id: 'rated', created_at: iso(1) }]);
  const out = m.summarizeAccounts(users, {
    ratings: [{ user_id: 'unrated', rating: 0 }, { user_id: 'rated', rating: 0.5 }],
    seen: [{ user_id: 'unrated' }],
  }, NOW);
  assert.equal(out.ratings, 1);
  assert.equal(out.withRating, 1);
  assert.equal(out.withSeen, 1, 'seen users are deduplicated across both tables');
  assert.equal(out.withAnything, 2, 'unrated diary users still count as activated');
});

test('summarizeFunnel keeps Google One Tap out of the computer totals (2026-11-23)', () => {
  const f = m.summarizeFunnel([
    { src: 'one_tap', dev: 'Desktop', shown: 114, started: 0, completed: 0, acted: 0 },
    { src: 'header', dev: 'Desktop', shown: 220, started: 73, completed: 62, acted: 0 },
  ]);
  assert.deepEqual(f.totals.desktop, { shown: 220, started: 73, completed: 62, acted: 0 });
  assert.equal(f.totals.all.shown, 220);
  assert.deepEqual(f.totals.oneTap, { shown: 114, started: 0, completed: 0, acted: 0 });
  assert.ok(f.sources.some((x) => x.source === 'one_tap'), 'still listed as its own source row');
});

test('summarizeFunnel splits phones from computers and keeps per-source rows', () => {
  const f = m.summarizeFunnel([
    { src: 'show_bookmark', dev: 'Mobile', shown: 5, started: 0, completed: 0, acted: 0 },
    { src: 'show_rating_save', dev: 'Desktop', shown: 2, started: 2, completed: 2, acted: 2 },
    { src: 'show_want_to_see', dev: 'Desktop', shown: 3, started: 1, completed: 0, acted: 0 },
    { src: 'header', dev: null, shown: 0, started: 1, completed: 1, acted: 0 },
  ]);
  assert.deepEqual(f.totals.mobile, { shown: 5, started: 0, completed: 0, acted: 0 });
  assert.deepEqual(f.totals.desktop, { shown: 5, started: 3, completed: 2, acted: 2 });
  assert.equal(f.totals.other.completed, 1, 'iOS app rows (no $device_type) are kept apart');
  assert.equal(f.totals.all.shown, 10);
  assert.equal(f.sources[0].label, 'Bookmark icon on a show');
});

test('evaluateAlerts: sign-ins that start but never finish fire the sign-in alert', () => {
  const stalled = m.evaluateAlerts({ started: 4, started_devices: 3, completed: 0 });
  assert.equal(stalled.find((a) => a.key === m.ALERT_KEYS.signInStalled).firing, true);

  const fine = m.evaluateAlerts({ started: 4, started_devices: 3, completed: 1 });
  assert.equal(fine.find((a) => a.key === m.ALERT_KEYS.signInStalled).firing, false);

  const oneRetrier = m.evaluateAlerts({ started: 5, started_devices: 1, completed: 0 });
  assert.equal(oneRetrier.find((a) => a.key === m.ALERT_KEYS.signInStalled).firing, false, 'one person retrying is not an outage');

  assert.deepEqual(m.evaluateAlerts(null), [], 'a failed PostHog query is not a broken sign-in');
});

test('evaluateAlerts: save failures and error spikes need several devices', () => {
  const get = (h, k) => m.evaluateAlerts(h).find((a) => a.key === k).firing;
  assert.equal(get({ save_failed: 3, save_failed_devices: 2 }, m.ALERT_KEYS.saveFailures), true);
  assert.equal(get({ save_failed: 9, save_failed_devices: 1 }, m.ALERT_KEYS.saveFailures), false);
  assert.equal(get({ errors: 10, error_devices: 3 }, m.ALERT_KEYS.errorSpike), true);
  assert.equal(get({ errors: 9, error_devices: 9 }, m.ALERT_KEYS.errorSpike), false);
});

test('health query leaves out the quiet error codes the site already treats as non-failures', () => {
  const q = m.buildQueries().health;
  for (const c of ['network', 'no_session', '23505', 'PGRST116']) assert.ok(q.includes(`'${c}'`), c);
  assert.ok(q.includes('INTERVAL 24 HOUR'));
});

test('buildDashboardData merges signed-in users into the daily series and lists failed queries', () => {
  const accounts = m.summarizeAccounts([], { ratings: [], watchlist: [], lists: [] }, NOW);
  const d = m.buildDashboardData({
    now: NOW,
    accounts,
    ph: {
      active: [{ dau: 1, wau: 2, mau: 3 }],
      daily: [{ day: '2026-12-10', signed_in_users: 2 }],
      actions: [{ event: 'rating_submitted', last7: 2, last30: 2, users30: 2 }],
      funnel: null,
      health: [{}],
    },
  });
  assert.deepEqual(d.active, { dau: 1, wau: 2, mau: 3 });
  assert.equal(d.daily.at(-1).signedInUsers, 2);
  assert.equal(d.actions[0].label, 'Rated a show');
  assert.equal(d.funnel, null);
  assert.deepEqual(d.failed, ['funnel']);
  assert.equal(d.accounts.daily, undefined, 'daily lives once, at the top level');
});

test('weeklySummaryLines reads as plain English', () => {
  const accounts = m.summarizeAccounts(m.slimUsers([{ id: 'a', created_at: iso(1) }]), { ratings: [{ user_id: 'a', rating: 4 }], watchlist: [], lists: [] }, NOW);
  const lines = m.weeklySummaryLines(m.buildDashboardData({ now: NOW, accounts, ph: { active: [{ dau: 1, wau: 1, mau: 1 }] } }));
  assert.equal(lines[0], '1 real account in total, 1 new this past week.');
  assert.match(lines[1], /^1 signed-in person used the site this week/);
});

test('weeklySummaryLines counts iPhone app sign-ins, which have no sign-in box step', () => {
  const accounts = m.summarizeAccounts(m.slimUsers([{ id: 'a', created_at: iso(1) }]), { ratings: [], watchlist: [], lists: [] }, NOW);
  const funnel = [
    { src: 'rate', dev: 'Desktop', shown: 1, started: 1, completed: 1, acted: 0 },
    { src: '', dev: '', shown: 0, started: 0, completed: 1, acted: 0 },
    { src: 'app', dev: 'App', shown: 0, started: 1, completed: 1, acted: 0 },
  ];
  const lines = m.weeklySummaryLines(m.buildDashboardData({ now: NOW, accounts, ph: { funnel } }));
  const line = lines.find((l) => l.startsWith('Sign-up funnel'));
  assert.ok(line, lines.join('\n'));
  assert.match(line, /Computers: 1 saw the sign-in box, 1 started, 1 finished/);
  assert.match(line, /iPhone app \/ other: 1 started, 2 finished/);
});

test('summarizeFunnel names app rows with no source and keeps finish-only devices', () => {
  const f = m.summarizeFunnel([{ src: '', dev: 'App', shown: 0, started: 2, completed: 3, acted: 0 }]);
  assert.equal(f.sources[0].label, 'iPhone app');
  assert.equal(f.totals.other.completed, 3);
});

test('device-only saves (watchlist_add local=true) count neither as an action nor as a sign-up that took', () => {
  const q = m.buildQueries();
  assert.match(q.actions, /coalesce\(toString\(properties\.local\), ''\) != 'true'/, 'actions table must leave out signed-out device saves');
  const acted = q.funnel.match(/countIf\(\(event IN \([^)]*\) AND coalesce\(toString\(properties\.local\), ''\) != 'true'\) OR/);
  assert.ok(acted, 'n_acted must leave out signed-out device saves');
});

test('funnel query keeps devices that only finished signing in', () => {
  const q = m.buildQueries().funnel;
  assert.match(q, /WHERE n_shown > 0 OR n_started > 0 OR n_completed > 0/);
  assert.match(q, /'sign_in_started', 'sign_in_completed'\)\) AS dev/);
  assert.match(q, /'sign_in_started', 'sign_in_completed'\)\) AS src/);
});

test('summarizeFunnel lists finish-only rows and drops rows with no sign-in step', () => {
  const f = m.summarizeFunnel([
    { src: 'app', dev: 'App', shown: 0, started: 0, completed: 3, acted: 0 },
    { src: 'menu', dev: 'Desktop', shown: 0, started: 0, completed: 0, acted: 1 },
  ]);
  assert.deepEqual(f.sources.map((x) => x.source), ['app']);
});

test('weeklySummaryLines keeps phone or computer sign-ins that skipped the sign-in box', () => {
  const accounts = m.summarizeAccounts(m.slimUsers([{ id: 'a', created_at: iso(1) }]), { ratings: [], watchlist: [], lists: [] }, NOW);
  const funnel = [{ src: 'menu', dev: 'Mobile', shown: 0, started: 1, completed: 1, acted: 0 }];
  const line = m.weeklySummaryLines(m.buildDashboardData({ now: NOW, accounts, ph: { funnel } })).find((l) => l.startsWith('Sign-up funnel'));
  assert.match(line || '', /Phones: 0 saw the sign-in box, 1 started, 1 finished/);
});

test('account-metrics.js --simulate=signin-stalled prints the alert and sends nothing', () => {
  const out = execFileSync(process.execPath, [path.join(here, '..', 'account-metrics.js'), '--simulate=signin-stalled', '--out=/tmp/account-metrics-test'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH },
  });
  assert.match(out, /SIMULATION/);
  assert.match(out, /WOULD ALERT \[ugc:signin-stalled\]/);
});

test('a stalled sign-in alert clears only on a real completion, not when old starts age out', () => {
  const stall = (h) => m.evaluateAlerts(h).find((a) => a.key === m.ALERT_KEYS.signInStalled);
  const agedOut = stall({ started: 2, started_devices: 2, completed: 0 });
  assert.equal(agedOut.firing, false);
  assert.equal(agedOut.resolvable, false, 'still nobody finished: keep the incident open');
  assert.equal(stall({ started: 2, started_devices: 2, completed: 1 }).resolvable, true);
  assert.equal(stall({ started: 0, started_devices: 0, completed: 0 }).resolvable, true);
});

test('only the synthetic Google/Apple check pages; the PostHog signals go to the digest', () => {
  const { isPageWorthy } = require('./page-worthy-alerts.js');
  assert.equal(isPageWorthy(m.ALERT_KEYS.signInRedirect + 'google'), true);
  assert.equal(isPageWorthy(m.ALERT_KEYS.signInRedirect + 'apple'), true);
  for (const k of [m.ALERT_KEYS.signInStalled, m.ALERT_KEYS.saveFailures, m.ALERT_KEYS.errorSpike]) {
    assert.equal(isPageWorthy(k), false, k);
  }
});

test('offline save failures are not counted', () => {
  assert.match(m.buildQueries().health, /rating_save_failed' AND NOT match\(lower\(toString\(properties\.error_message\)\), 'failed to fetch/);
});

test('classifyAccount sorts owner aliases, fake addresses and real people', () => {
  const owner = 'Jane.Doe@gmail.com';
  assert.equal(m.classifyAccount('janedoe+bsc@gmail.com', owner), 'owner');
  assert.equal(m.classifyAccount('jane.doe@googlemail.com', owner), 'owner');
  assert.equal(m.classifyAccount('claude-e2e-1759000000@example.com', owner), 'test');
  assert.equal(m.classifyAccount('someone@mysite.test', owner), 'test');
  assert.equal(m.classifyAccount('qa1@realdomain.org', owner), 'test');
  assert.equal(m.classifyAccount('walk-1@broadwayscorecard-test.invalid', owner), 'ci-test');
  assert.equal(m.classifyAccount('theatrefan@yahoo.com', owner), 'person');
  assert.equal(m.classifyAccount('testarossa@gmail.com', owner), 'person');
  assert.equal(m.classifyAccount(undefined, owner), 'person');
  assert.equal(m.classifyAccount('janedoe@gmail.com', ''), 'person');
});

test('summarizeAccounts counts real people only and reports what it left out', () => {
  const users = m.slimUsers([
    { id: 'o', email: 'jane.doe+x@gmail.com', created_at: iso(1), app_metadata: { provider: 'email' } },
    { id: 't', email: 'claude-e2e-1@example.com', created_at: iso(2) },
    { id: 'p', email: 'fan@yahoo.com', created_at: iso(3), last_sign_in_at: iso(1), app_metadata: { provider: 'google' } },
  ], { ownerEmail: 'janedoe@gmail.com' });
  const a = m.summarizeAccounts(users, { ratings: [{ user_id: 'p', rating: 4 }, { user_id: 'o', rating: 5 }], watchlist: [], lists: [] }, NOW);
  assert.equal(a.total, 1);
  assert.deepEqual(a.excluded, { unfinishedEmailCode: 0, yours: 1, test: 1, prelaunch: 0 });
  assert.equal(a.withRating, 1);
  assert.equal(a.people.length, 1);
  assert.deepEqual(Object.keys(a.people[0]).sort(), ['joined', 'lastSignIn', 'provider', 'saved']);
  assert.equal(a.people[0].saved, true);
  assert.ok(!JSON.stringify(a).includes('@'), 'no email leaves the summary');
  const line = m.weeklySummaryLines(m.buildDashboardData({ now: NOW, accounts: a, ph: {} }))[0];
  assert.match(line, /1 real account in total, 1 new this past week \(not counting 1 of yours, 1 test\)/);
});

// BRO-4619 welcome screen.
test('summarizeAccounts counts a "seen it, no stars" pick as saving something', () => {
  const users = m.slimUsers([{ id: 'a', created_at: iso(1) }, { id: 'b', created_at: iso(1) }]);
  const s = m.summarizeAccounts(users, { ratings: [], watchlist: [], lists: [], seen: [{ user_id: 'b' }, { user_id: 'b' }] }, NOW);
  assert.equal(s.withSeen, 1);
  assert.equal(s.withAnything, 1);
  assert.deepEqual(s.people.map((p) => p.saved).sort(), [false, true]);
  // An older caller with no seen rows still works.
  assert.equal(m.summarizeAccounts(users, { ratings: [], watchlist: [], lists: [] }, NOW).withSeen, 0);
});

test('the sign-up funnel counts welcome-screen picks as saving something', () => {
  const q = m.buildQueries().funnel;
  assert.match(q, /onboarding_step_completed' AND toString\(properties\.step\) = 'shows' AND toFloat\(properties\.shows_added\) > 0/);
  assert.match(q, /event IN \('sign_in_prompt_shown', 'sign_in_started', 'sign_in_completed', 'onboarding_step_completed'/);
});

test('welcome query keeps only devices that saw the welcome screen', () => {
  const q = m.buildQueries().welcome;
  assert.match(q, /WHERE n_shown > 0/);
  for (const k of m.WELCOME_STEPS) assert.match(q, new RegExp(`AS ${k}\\b`), `query returns ${k}`);  // BRO-8203 start screen: "Explore the site first" is counted, not lumped in with closes.
  assert.match(q, /onboarding_start_choice' AND toString\(properties\.choice\) = 'explore'/);
});

test('summarizeWelcome splits phones from computers and feeds the dashboard and Monday email', () => {
  const rows = [
    { dev: 'Mobile', shown: 5, picked: 3, skipped_shows: 1, import_tapped: 2, imported: 1, completed: 3, closed_early: 2, searched: 1, switched_market: 0 },
    { dev: 'Desktop', shown: 2, picked: 1, imported: 0, completed: 1, closed_early: 1 },
  ];
  const w = m.summarizeWelcome(rows);
  assert.equal(w.mobile.shown, 5);
  assert.equal(w.desktop.picked, 1);
  assert.equal(w.desktop.searched, 0, 'missing columns read as 0');
  assert.equal(w.all.shown, 7);
  assert.equal(w.all.closed_early, 3);
  const accounts = m.summarizeAccounts([], { ratings: [], watchlist: [], lists: [] }, NOW);
  const d = m.buildDashboardData({ now: NOW, accounts, ph: { welcome: rows } });
  assert.equal(d.welcome.all.completed, 4);
  assert.ok(m.weeklySummaryLines(d).includes(
    'Welcome screen, last 30 days: 7 saw it, 4 saved shows from it, 1 finished an import from another app, 4 reached the last step, 3 closed it early.'));
  const failed = m.buildDashboardData({ now: NOW, accounts, ph: { welcome: null } });
  assert.equal(failed.welcome, null);
  assert.deepEqual(failed.failed, ['welcome']);
  assert.ok(!m.weeklySummaryLines(failed).some((l) => l.startsWith('Welcome screen')));
});

test('every onboarding_* event the site sends has a plain-English label', () => {
  const root = path.resolve(here, '../..');
  const out = execFileSync('grep', ['-rhoE', "(track|trackUgc)\\('onboarding_[a-z_]+'", path.join(root, 'src')], { encoding: 'utf8' });
  const sent = [...new Set(out.trim().split('\n').map((l) => l.match(/'(onboarding_[a-z_]+)'/)[1]))];
  assert.ok(sent.length >= 6, `found ${sent.length} onboarding events`); // onboarding_import_source no longer fires (import step dropped, BRO-6917 Part 4)
  for (const e of sent) assert.ok(m.ACTION_LABELS[e], `${e} needs a label in ACTION_LABELS`);
});

test('weeklySummaryLines leaves welcome-screen events out of "most common this week"', () => {
  const accounts = m.summarizeAccounts([], { ratings: [], watchlist: [], lists: [] }, NOW);
  const d = m.buildDashboardData({ now: NOW, accounts, ph: { actions: [
    { event: 'onboarding_shown', last7: 9, last30: 9, users30: 9 },
    { event: 'watchlist_add', last7: 4, last30: 4, users30: 2 },
  ] } });
  assert.ok(m.weeklySummaryLines(d).includes('Most common this week: added to watchlist (4).'));
});

test('classifyAccount and slimUsers treat every listed owner address as the owner', () => {
  assert.equal(m.classifyAccount('pat@work.example.org', ['jane.doe@gmail.com', 'Pat@Work.example.org']), 'owner');
  assert.equal(m.classifyAccount('pat@company.com', ['jane.doe@gmail.com']), 'person');
  assert.equal(m.classifyAccount('pat+x@company.com', ['pat@company.com']), 'owner');
  const users = m.slimUsers([
    { id: 'a', email: 'janedoe@gmail.com', created_at: iso(1) },
    { id: 'b', email: 'pat@company.com', created_at: iso(1) },
    { id: 'c', email: 'fan@yahoo.com', created_at: iso(1) },
  ], { ownerEmail: 'jane.doe@gmail.com', ownerEmails: ['pat@company.com'] });
  assert.deepEqual(users.map((u) => u.kind), ['owner', 'owner', 'person']);
});

test('accounts made before the public launch are counted as pre-launch, not people', () => {
  const users = m.slimUsers([
    { id: 'old', email: 'friend@yahoo.com', created_at: '2026-07-27T12:00:00Z' },
    { id: 'eve', email: 'eve@yahoo.com', created_at: `${m.ACCOUNTS_LAUNCH_DAY}T00:00:01Z` },
    { id: 'oldtest', email: 'claude-e2e-1@example.com', created_at: '2026-07-01T00:00:00Z' },
  ], {});
  assert.deepEqual(users.map((u) => u.kind), ['prelaunch', 'person', 'test']);
  const a = m.summarizeAccounts(users, { ratings: [{ user_id: 'old', rating: 4 }], watchlist: [], lists: [] }, Date.parse('2026-10-08T00:00:00Z'));
  assert.equal(a.total, 1);
  assert.deepEqual(a.excluded, { unfinishedEmailCode: 0, yours: 0, test: 1, prelaunch: 1 });
  assert.equal(a.withRating, 0, "a pre-launch account's rating is not a real person's");
});

// BRO-6644: email sign-in codes requested and never used (bot flood signal).
// GoTrue stamps last_sign_in_at milliseconds after creating a code-request user
// (prod probe 2026-10-30: 27 ms); typing the code moves it minutes later.
const CODES_NOW = Date.parse('2026-11-05T23:00:00Z');
const at = (h, ms = 0) => new Date(CODES_NOW - h * 3600000 + ms).toISOString();
const unused = (id, h) => ({ id, kind: 'person', provider: 'email', createdAt: at(h), lastSignInAt: at(h, 27) });

test('isUnusedEmailCode: stamped at creation = unused; signed in later = real; pre-launch password accounts never count', () => {
  assert.equal(m.isUnusedEmailCode(unused('a', 1)), true);
  assert.equal(m.isUnusedEmailCode({ provider: 'email', createdAt: at(2), lastSignInAt: at(2, 180000) }), false, 'typed the code 3 minutes later');
  assert.equal(m.isUnusedEmailCode({ provider: 'email', createdAt: at(2), lastSignInAt: null }), true);
  assert.equal(m.isUnusedEmailCode({ provider: 'email', createdAt: '2026-10-20T10:00:00Z', lastSignInAt: null }), false, 'before email codes launched');
  assert.equal(m.isUnusedEmailCode({ provider: 'email', createdAt: '2026-10-30T01:00:00+05:00', lastSignInAt: null }), false, 'Oct 29 UTC written with an offset');
  assert.equal(m.isUnusedEmailCode({ provider: 'google', createdAt: at(1), lastSignInAt: at(1, 27) }), false);
});

test('summarizeEmailCodes counts unused codes by window, disposable inboxes included, owner left out', () => {
  const users = [
    unused('a', 1),
    unused('b', 5),
    { id: 'c', kind: 'person', provider: 'email', createdAt: at(2), lastSignInAt: at(2, 120000) },
    unused('d', 50),
    { id: 'e', kind: 'person', provider: 'google', createdAt: at(1), lastSignInAt: at(1, 27) },
    { ...unused('f', 1), kind: 'test' }, // disposable inbox (mailinator): bots use these, so it counts
    { ...unused('g', 1), kind: 'owner' },
  ];
  assert.deepEqual(m.summarizeEmailCodes(users, CODES_NOW), { requested24h: 4, unfinished24h: 3, unfinished3h: 2, requested7d: 5, unfinished7d: 4, unfinishedTotal: 4 });
});

test('unused email codes are not counted as accounts', () => {
  const users = [unused('a', 1), { id: 'c', kind: 'person', provider: 'email', createdAt: at(2), lastSignInAt: at(2, 90000) }];
  const s = m.summarizeAccounts(users, { ratings: [], watchlist: [], lists: [] }, CODES_NOW);
  assert.equal(s.total, 1);
  assert.equal(s.excluded.unfinishedEmailCode, 1);
  assert.equal(s.emailCodes.unfinished24h, 1);
});

test('evaluateEmailCodeAlert fires at the threshold, clears well below it, and needs the account list', () => {
  const with_ = (n) => m.evaluateEmailCodeAlert({ requested24h: n, unfinished24h: n, unfinished3h: 0, unfinishedTotal: n });
  assert.equal(with_(m.THRESHOLDS.unfinishedEmailCodes - 1).firing, false);
  assert.equal(with_(m.THRESHOLDS.unfinishedEmailCodes).firing, true);
  assert.equal(with_(m.THRESHOLDS.unfinishedEmailCodes).key, 'ugc:email-code-flood');
  assert.equal(with_(m.THRESHOLDS.unfinishedEmailCodes - 1).resolvable, false, 'no flapping just under the trigger');
  assert.equal(with_(m.THRESHOLDS.unfinishedEmailCodesClear - 1).resolvable, true);
  assert.doesNotMatch(with_(30).description, /BRO-\d/, 'no card ids in owner copy');
  assert.equal(m.evaluateEmailCodeAlert(null), null, 'no account list, no verdict either way');
});

test('One Tap skips are reported and origin alerts fire at real desktop traffic volume', () => {
  const q = m.buildQueries();
  assert.match(q.oneTapSkips, /one_tap_not_displayed/);
  assert.match(q.oneTapSkips, /INTERVAL 30 DAY/);
  assert.match(q.health, /INTERVAL 24 HOUR/);
  assert.match(q.health, /properties\.\$device_type = 'Desktop'/);
  assert.match(q.health, /count\(DISTINCT if\(event = 'one_tap_not_displayed'/);
  assert.match(q.health, /'unregistered_origin'/);
  const rows = [{ reason: 'unregistered_origin', n: '21', devices: '20' }, { reason: 'suppressed_by_user', n: 4, devices: 3 }];
  assert.deepEqual(m.summarizeOneTapSkips(rows), [{ reason: 'unregistered_origin', count: 21, devices: 20 }, { reason: 'suppressed_by_user', count: 4, devices: 3 }]);
  const d = m.buildDashboardData({ now: NOW, accounts: m.summarizeAccounts([], {}, NOW), ph: { oneTapSkips: rows } });
  assert.deepEqual(d.oneTapSkips, m.summarizeOneTapSkips(rows));
  assert.match(m.weeklySummaryLines(d).join('\n'), /unregistered_origin.*21.*20/);
  const alert = (health) => m.evaluateAlerts(health).find((a) => a.key === m.ALERT_KEYS.oneTapOrigin);
  assert.equal(alert({ one_tap_skips: 40, one_tap_origin: 21, one_tap_devices: 20 }).firing, true);
  assert.equal(alert({ one_tap_skips: 40, one_tap_origin: 20, one_tap_devices: 20 }).firing, false);
  assert.equal(alert({ one_tap_skips: 40, one_tap_origin: 21, one_tap_devices: 19 }).firing, true, 'well above the 3-device floor');
  // The real 2026-11-21 outage (PostHog, last 24 h): the old 20-device floor stayed silent on it.
  assert.equal(alert({ one_tap_skips: 14, one_tap_origin: 14, one_tap_devices: 13 }).firing, true, 'real outage volume must fire');
  assert.equal(alert({ one_tap_skips: 3, one_tap_origin: 3, one_tap_devices: 3 }).firing, true);
  assert.equal(alert({ one_tap_skips: 2, one_tap_origin: 2, one_tap_devices: 2 }).firing, false, 'two devices is noise');
  assert.equal(alert({ one_tap_skips: 0, one_tap_origin: 0, one_tap_devices: 0 }).resolvable, true, 'clears once One Tap stops skipping');
  assert.equal(alert({ one_tap_skips: 2, one_tap_origin: 2, one_tap_devices: 2 }).resolvable, false, 'still erroring, below floor: stay open');
  assert.match(alert({ one_tap_skips: 14, one_tap_origin: 14, one_tap_devices: 13 }).description, /Authorized JavaScript origins/);
  assert.equal(m.buildDashboardData({ accounts: null, ph: { oneTapSkips: null } }).oneTapSkips, null);
});

// BRO-9174: the Nov 4 watchlist change cut that source from ~8 sign-ups a week to
// 1-3 and nothing alerted, because One Tap kept the total up. Rows are the real
// PostHog sourceTrend numbers as of 2026-11-14 (watchlist) and a quiet source.
test('evaluateSourceDropAlerts fires when one source falls below half its own weekly average', () => {
  const rows = [
    { src: 'watchlist_saved', last7: 3, prior28: 32 }, // real, 2026-11-14
    { src: 'show_rating_save', last7: 12, prior28: 40 },
    { src: 'header', last7: 2, prior28: 8 },           // 2 a week: too small to alert
  ];
  const alerts = m.evaluateSourceDropAlerts(rows);
  const byKey = (src) => alerts.find((a) => a.key === m.ALERT_KEYS.signupSourceDrop + src);
  assert.equal(byKey('watchlist_saved').firing, true);
  assert.match(byKey('watchlist_saved').title, /Saving to the watchlist/);
  assert.match(byKey('watchlist_saved').description, /^3 people .* 8\.0 a week/);
  assert.equal(byKey('show_rating_save').firing, false);
  assert.equal(byKey('header').firing, false, 'a source under the weekly floor never alerts');
  assert.equal(byKey('header').resolvable, true, 'back at its usual level');
  assert.equal(byKey('watchlist_saved').cooldownHours, 168, 'a lasting drop reminds weekly');
});

test('evaluateSourceDropAlerts: a removed prompt (last7 = 0) fires; it clears only well above the trigger', () => {
  const gone = m.evaluateSourceDropAlerts([{ src: 'money_scorecard_email', last7: 0, prior28: 40 }])[0];
  assert.equal(gone.firing, true);
  assert.equal(gone.resolvable, false);
  const agedOut = m.evaluateSourceDropAlerts([{ src: 'watchlist_saved', last7: 0, prior28: 8 }])[0];
  assert.equal(agedOut.firing, false, 'baseline now under the floor');
  assert.equal(agedOut.resolvable, false, 'still at zero: an aged-out baseline is not a recovery');
  assert.match(gone.title, /Profitability Scorecard sign-ups/);
  const half = m.evaluateSourceDropAlerts([{ src: 'menu', last7: 24, prior28: 160 }])[0];
  assert.equal(half.firing, false);
  assert.equal(half.resolvable, false, 'between half and three quarters: neither fires nor clears');
  const back = m.evaluateSourceDropAlerts([{ src: 'menu', last7: 8, prior28: 40 }])[0];
  assert.equal(back.resolvable, true);
  assert.deepEqual(m.evaluateSourceDropAlerts(null), [], 'a failed query is not a drop');
  assert.deepEqual(m.evaluateSourceDropAlerts([{ src: null, last7: 0, prior28: 99 }]), [], 'rows with no source are skipped');
});

// BRO-10364: Christmas week 2026. Every source fell together after a Dec 7 spike, and four of these alarms were open at
// once although the menu sign-in worked for everyone who used it. Rows are the real PostHog numbers for Dec 24 to 30.
test('evaluateSourceDropAlerts: a quiet week everywhere, or ordinary chance on small counts, is not a drop', () => {
  const rows = [
    { src: 'menu', last7: 2, prior28: 23 }, { src: 'header', last7: 4, prior28: 26 }, { src: 'show_rating_save', last7: 7, prior28: 53 },
    { src: 'one_tap', last7: 10, prior28: 66 }, { src: 'biz_gate', last7: 9, prior28: 26 }, { src: 'watchlist_saved', last7: 2, prior28: 7 },
    { src: 'other', last7: 14, prior28: 27 },
  ];
  const alerts = m.evaluateSourceDropAlerts(rows);
  assert.deepEqual(alerts.filter((a) => a.firing).map((a) => a.key), []);
  const stillOpen = alerts.filter((a) => !a.resolvable).map((a) => a.key.slice(m.ALERT_KEYS.signupSourceDrop.length));
  assert.deepEqual(stillOpen, ['show_rating_save', 'one_tap'], 'menu and header clear; the two biggest sources wait for a better week');
  // The same small source really switched off still fires, and so does a big one that falls alone.
  const off = m.evaluateSourceDropAlerts(rows.map((r) => (r.src === 'menu' ? { ...r, last7: 0 } : r)));
  assert.deepEqual(off.filter((a) => a.firing).map((a) => a.key), [m.ALERT_KEYS.signupSourceDrop + 'menu']);
  const outage = (last7) => m.evaluateSourceDropAlerts(['menu', 'header', 'one_tap', 'biz_gate'].map((src) => ({ src, last7, prior28: 80 })));
  for (const n of [0, 4]) assert.ok(outage(n).every((a) => a.firing && !a.resolvable), `all sources down to ${n} of 20 is an outage, not a quiet week`);
  const alone = m.evaluateSourceDropAlerts(rows.map((r) => (r.src === 'one_tap' ? { ...r, last7: 3 } : r)));
  assert.deepEqual(alone.filter((a) => a.firing).map((a) => a.key), [m.ALERT_KEYS.signupSourceDrop + 'one_tap']);
});

test('sourceTrend query keys on the path that finished, not the first prompt seen', () => {
  const q = m.buildQueries().sourceTrend;
  assert.match(q, /event = 'sign_in_completed'/);
  assert.match(q, /properties\.context/);
  assert.match(q, /is_new_user\) = 'true'/, 'new accounts only: returning sign-ins must not mask a broken sign-up');
  assert.doesNotMatch(q, /sign_in_prompt_shown/);
  assert.match(q, /LIMIT \d+/);
});
