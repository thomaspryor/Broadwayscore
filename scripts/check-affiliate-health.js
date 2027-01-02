#!/usr/bin/env node
'use strict';

/**
 * check-affiliate-health.js — daily monitor for the affiliate revenue stream
 * (affiliate hardening plan, 2026-08-03).
 *
 * Until this existed, the weekly Monday email was the ONLY affiliate signal:
 * a total conversion breakage on a Tuesday stayed invisible for up to six
 * days, and even then read as "a bad week". This watches the four failure
 * layers daily, against each metric's own baseline:
 *
 *   site → click        PostHog ticket_click (real-users lens)
 *   click → Impact      Impact-recorded clicks (performance_by_day)
 *   Impact → conversion Impact actions
 *   conversion → payout payout economics (take-rate, $0 payouts)
 *
 * Baseline/silence/collapse judgments reuse scripts/lib/arm-yield.js (the
 * card-#647 primitive — adaptive per-metric thresholds learned from trailing
 * history, no hand-tuned constants to rot). Cross-source ratio checks and the
 * ungated dead-man's-switch live in scripts/lib/affiliate-anomaly.js. All
 * alerting routes through owner-alert-router (conditionKey cooldowns,
 * resolveCondition on recovery) — no bespoke cooldown state.
 *
 * SHADOW MODE: until SHADOW_UNTIL (or while AFFILIATE_MONITOR_SHADOW=1),
 * every check routes at digest tier while thresholds burn in against real
 * traffic — a first-week false positive must not train the owner to ignore
 * the channel (plan-review consensus finding). Kill switch:
 * AFFILIATE_MONITOR_DISABLED=true skips everything.
 *
 * Usage:
 *   node scripts/check-affiliate-health.js              # live run (routes alerts)
 *   node scripts/check-affiliate-health.js --dry-run    # judge + print only
 *   node scripts/check-affiliate-health.js --json       # machine-readable
 *   node scripts/check-affiliate-health.js --fixture=F  # replay from fixture JSON
 *   node scripts/check-affiliate-health.js --as-of=YYYY-MM-DD  # replay date (fixtures)
 *
 * Exit code is 0 whenever the monitor itself ran (alerts are the output
 * channel, per check-arm-yield.js's rationale); 1 only when the monitor
 * crashed — which data-health-check.yml surfaces via its own failure path.
 */

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
const { computeArmState, computeCollapseState, todayKey, toDayKey } = require('./lib/arm-yield');
const {
  checkHandoffBreak,
  checkBotDivergence,
  classifyReplay,
  checkPayoutAnomaly,
  checkDeadMan,
  checkZeroConversionCeiling,
  sumWindow,
} = require('./lib/affiliate-anomaly');

const REPO_ROOT = path.join(__dirname, '..');
const SNAPSHOT_PATH = path.join(REPO_ROOT, 'data', 'audit', 'affiliate-health.json');
const LOOKBACK_DAYS = 28;
const sharedLog = Boolean(process.env.GITHUB_ACTIONS || process.env.CI);

// affiliate-stats.js's default provider timeout (8s) is sized for Vercel's
// 10s serverless route cap — this monitor runs as a GitHub Actions cron step
// with a 5-minute budget instead, so borrowing that ceiling turns an ordinary
// slow query into a false "provider down" page (2026-08-22 incident: PostHog's
// 28-day HogQL aggregation took >8s once while every other check passed).
const MONITOR_FETCH_TIMEOUT_MS = 25000;
// Transient-vs-auth classification and the single retry live in a shared
// module so the weekly report (affiliate-stats.js) retries the same way
// (BRO-8220). Re-exported below for existing callers and tests.
const {
  statusOf,
  isTransientFetchError,
  isAuthFetchError,
  fetchWithOneRetry,
} = require('./lib/provider-fetch-retry');

// Shadow burn-in ends 2026-08-17 (14 days from ship). Extend by setting
// AFFILIATE_MONITOR_SHADOW=1; force-live earlier with AFFILIATE_MONITOR_SHADOW=0.
const SHADOW_UNTIL = '2026-08-17';

const USAGE = `check-affiliate-health.js — daily affiliate revenue-stream monitor

Options:
  --dry-run            Judge and print; route no alerts, write no snapshot
  --json               Emit results as JSON. Detailed reasons are local only.
  --as-of=YYYY-MM-DD   Judge as of this date (fixture replays)
  --fixture=PATH       Replay from a fixture JSON instead of live APIs
                       ({impactDaily:[{date,clicks,conversions,payout,sales}],
                         posthogDaily:[{date,clicks,ttClicks}], actions:[...]})
  --help               This message

Env:
  AFFILIATE_MONITOR_DISABLED=true  Kill switch — skip everything
  AFFILIATE_MONITOR_SHADOW=1|0     Force shadow (digest-only) mode on/off`;

function parseArgs(argv) {
  const get = (name) => {
    const hit = argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : null;
  };
  // Judge as of TWO days back (UTC) by default. The cron fires 02:15 UTC:
  // "today" is a sliver, and "yesterday UTC" is still an OPEN day on Impact's
  // US-anchored reporting calendar (their date_display labels are relabeled,
  // not converted — Codex ship-check finding 2026-08-03). Two days back is
  // complete on BOTH providers' calendars regardless of timezone, at the cost
  // of ~1 extra day of detection latency the thresholds already tolerate.
  const asOfDefault = toDayKey(Date.parse(`${todayKey()}T00:00:00Z`) - 2 * 24 * 60 * 60 * 1000);
  const asOfArg = get('as-of');
  if (asOfArg && !/^\d{4}-\d{2}-\d{2}$/.test(asOfArg)) {
    // Malformed asOf would silently flip shadow mode (string compare) and
    // make every date function read the series as empty.
    throw new Error(`--as-of must be YYYY-MM-DD, got "${asOfArg}"`);
  }
  return {
    dryRun: argv.includes('--dry-run'),
    json: argv.includes('--json'),
    asOf: asOfArg || asOfDefault,
    fixture: get('fixture'),
  };
}

function isShadow(asOf) {
  const env = process.env.AFFILIATE_MONITOR_SHADOW;
  if (env === '1' || env === 'true') return true;
  if (env === '0' || env === 'false') return false;
  return asOf < SHADOW_UNTIL;
}

/** What classifyReplay needs, read only once clicks have diverged. Null (the warning stands) when any read fails. */
async function loadReplayEvidence(asOf) {
  const { fetchImpactClicksByVisitorId } = require('./lib/affiliate-stats');
  const { probeTrackingExposure } = require('./verify-affiliate-links');
  const windowStart = toDayKey(Date.parse(`${asOf}T00:00:00Z`) - 2 * 24 * 60 * 60 * 1000);
  try {
    const [clicksByVisitorId, pages] = await Promise.all([
      fetchImpactClicksByVisitorId(windowStart, asOf, { timeoutMs: MONITOR_FETCH_TIMEOUT_MS }),
      probeTrackingExposure(),
    ]);
    return { clicksByVisitorId, pages, windowStart };
  } catch (err) {
    console.error(`[affiliate-health] replay check skipped: ${sharedLog ? 'a read failed' : err.message}`);
    return null;
  }
}

function seriesToMap(rows, field) {
  const map = new Map();
  for (const r of rows || []) map.set(r.date, Number(r[field]) || 0);
  return map;
}

// Preserve the status used by the retry decision for alert routing too.
// Do not retain a response object, request headers, or nested error.
function providerFailure(provider, err) {
  return {
    provider,
    message: typeof err?.message === 'string' ? err.message : 'Provider read failed',
    status: statusOf(err),
    name: err?.name,
    code: err?.code || err?.cause?.code,
  };
}

async function loadData(args) {
  if (args.fixture) {
    const fx = JSON.parse(fs.readFileSync(args.fixture, 'utf8'));
    return { impactDaily: fx.impactDaily || [], posthogDaily: fx.posthogDaily || [], actions: fx.actions || [], errors: [] };
  }
  const { fetchImpactDaily, fetchImpactActionsWindow, fetchPosthogDailyClicks } = require('./lib/affiliate-stats');
  const fetchOpts = { timeoutMs: MONITOR_FETCH_TIMEOUT_MS };
  const errors = [];
  const [impactDaily, posthogDaily, actions] = await Promise.all([
    fetchWithOneRetry(() => fetchImpactDaily(LOOKBACK_DAYS, fetchOpts), 'impact').catch((err) => { errors.push(providerFailure('impact', err)); return null; }),
    fetchWithOneRetry(() => fetchPosthogDailyClicks(LOOKBACK_DAYS, fetchOpts), 'posthog').catch((err) => { errors.push(providerFailure('posthog', err)); return null; }),
    fetchWithOneRetry(() => fetchImpactActionsWindow(14, fetchOpts), 'impact-actions').catch((err) => { errors.push(providerFailure('impact-actions', err)); return null; }),
  ]);
  return { impactDaily: impactDaily || [], posthogDaily: posthogDaily || [], actions: actions || [], errors };
}

/**
 * Run every check against the loaded series. Pure given its inputs — this is
 * what the fixture replay and the unit tests exercise.
 * @returns {Array<{key, label, verdict:'pass'|'warn'|'critical', reason, wantsPage:boolean}>}
 */
function runChecks({ impactDaily, posthogDaily, actions, errors, asOf, replayEvidence = null }) {
  const checks = [];
  const convByDay = seriesToMap(impactDaily, 'conversions');
  const impactClicksByDay = seriesToMap(impactDaily, 'clicks');
  const ttClicksByDay = seriesToMap(posthogDaily, 'ttClicks');
  const allClicksByDay = seriesToMap(posthogDaily, 'clicks');

  // 1. Provider auth/API liveness — a revoked key surfaces TODAY, not as
  //    healthy-looking zeroes next Monday. (Partnerize deliberately excluded:
  //    dormant integration, hidden since 2026-04-11.)
  //    Two checks per provider, on SEPARATE condition keys (BRO-8220):
  //    - provider-auth pages: only a real credentials fault (HTTP 401/403,
  //      an auth message in the body, or missing credentials). Its owner
  //      action is "re-authorize". Emitted only when we have evidence either
  //      way: if every endpoint for the provider failed for non-auth reasons
  //      the login state is unknown, so the check is omitted (neither routed
  //      nor resolved) rather than claiming "credentials accepted".
  //    - provider-fetch never pages: a transient failure that survived the
  //      retry (5xx/429/408, timeout, network) is a provider outage -> warn;
  //      any other error (404, 400, broken body) is critical-but-digest
  //      because it needs a code/config fix, not the owner.
  //    Separate keys matter: the router mutes repeats by key alone, so an
  //    outage warn under the auth key would silence a real revocation page
  //    for the whole cooldown. (2026-11-22: an Impact 503 emailed
  //    "Re-authorize the Impact API credentials" while the same login worked
  //    on the Actions endpoint in the same run.)
  const PROVIDER_ENDPOINTS = { impact: ['impact', 'impact-actions'], posthog: ['posthog'] };
  for (const [provider, endpoints] of Object.entries(PROVIDER_ENDPOINTS)) {
    const provErrors = errors.filter((e) => endpoints.includes(e.provider));
    const authErrs = provErrors.filter((e) => isAuthFetchError(e));
    const fetchErrs = provErrors.filter((e) => !isAuthFetchError(e));
    const anyEndpointSucceeded = endpoints.some((ep) => !provErrors.some((e) => e.provider === ep));
    const describe = (errs) => errs.map((e) => `${e.provider}: ${e.message}`).join('; ');
    if (authErrs.length || anyEndpointSucceeded) {
      checks.push({
        key: `affiliate:provider-auth:${provider}`,
        label: `${provider} API login`,
        verdict: authErrs.length ? 'critical' : 'pass',
        reason: authErrs.length ? `${provider} credentials rejected (${describe(authErrs)})` : 'credentials accepted',
        wantsPage: true,
      });
    }
    const allTransient = fetchErrs.every((e) => isTransientFetchError(e));
    let verdict = 'pass';
    let reason = 'reachable';
    if (fetchErrs.length && allTransient) {
      verdict = 'warn';
      reason = `${provider} unavailable after retry (${describe(fetchErrs)}); provider-side outage, not a credentials fault. Checks needing that data were skipped today.`;
    } else if (fetchErrs.length) {
      verdict = 'critical';
      reason = `${provider} fetch failed with a non-outage, non-auth error (${describe(fetchErrs)}); likely a config or API change needing a code fix. Checks needing that data were skipped today.`;
    }
    checks.push({
      key: `affiliate:provider-fetch:${provider}`,
      label: `${provider} API reachable`,
      verdict,
      reason,
      wantsPage: false,
    });
  }
  const impactDead = errors.some((e) => e.provider === 'impact');
  const posthogDead = errors.some((e) => e.provider === 'posthog');

  // 2. Dead-man's-switch — ungated, catches shared-fate breakage of both
  //    click signals at once. Skipped only if we couldn't fetch either side.
  if (!impactDead && !posthogDead) {
    const dm = checkDeadMan({ impactClicksByDay, posthogClicksByDay: allClicksByDay, asOf });
    checks.push({
      key: 'affiliate:dead-man',
      label: 'Dead-man (both click signals)',
      verdict: dm.verdict === 'dead' ? 'critical' : 'pass',
      reason: dm.reason,
      wantsPage: true,
    });
  }

  // 3. Conversion flatline — silence judged against the metric's own history
  //    (arm-yield), conditioned on real clicks still flowing so a traffic
  //    outage reads as what it is (dead-man / click-flow) instead.
  if (!impactDead) {
    const state = computeArmState(convByDay, { asOf });
    if (state.verdict === 'dead') {
      const quietDays = Math.max(1, state.daysSinceLastYield || 1);
      const clicksDuringSilence = posthogDead ? null : sumWindow(ttClicksByDay, asOf, quietDays);
      const clicksCorroborate = clicksDuringSilence === null || clicksDuringSilence >= 10 * quietDays;
      checks.push({
        key: 'affiliate:conversions-flatline',
        label: 'Conversions flatline',
        verdict: clicksCorroborate ? 'critical' : 'warn',
        reason:
          `${state.reason}` +
          (clicksDuringSilence !== null
            ? ` — while ${clicksDuringSilence} real TodayTix clicks flowed over the same ${quietDays}d${clicksCorroborate ? '' : ' (below corroboration floor; may be a traffic dip, not attribution breakage)'}`
            : ''),
        wantsPage: clicksCorroborate,
      });
    } else {
      checks.push({
        key: 'affiliate:conversions-flatline',
        label: 'Conversions flatline',
        verdict: 'pass',
        reason: state.reason || state.verdict,
        wantsPage: true,
      });
    }

    // 4. Absolute zero-conversion ceiling — independent of click evidence.
    const ceiling = checkZeroConversionCeiling({ conversionsByDay: convByDay, asOf });
    checks.push({
      key: 'affiliate:zero-conversions',
      label: '7-day zero-conversion ceiling',
      verdict: ceiling.verdict === 'dead' ? 'critical' : 'pass',
      reason: ceiling.reason,
      wantsPage: true,
    });
  }

  // 5. Site-side click-flow collapse (PostHog TodayTix clicks vs own peak).
  if (!posthogDead) {
    const collapse = computeCollapseState(ttClicksByDay, { asOf });
    checks.push({
      key: 'affiliate:click-flow-collapse',
      label: 'Site ticket-click flow',
      verdict: collapse.verdict === 'collapsed' ? 'critical' : 'pass',
      reason: collapse.reason,
      wantsPage: false,
    });
  }

  // 6. Impact-side click collapse (redirect chain, judged on Impact's own numbers).
  //    The peak can be crawler traffic, so a fall is only an outage when Impact
  //    is not keeping up with real site clicks either (BRO-9845: ending the
  //    crawler clicks must not read as a broken redirect for the next 60 days).
  const handoff = !impactDead && !posthogDead
    ? checkHandoffBreak({ impactClicksByDay, posthogTTClicksByDay: ttClicksByDay, asOf })
    : null;
  if (!impactDead) {
    const collapse = computeCollapseState(impactClicksByDay, { asOf });
    // Stricter than the handoff alarm's own 30% floor, so losing the tracking on
    // some links still shows. With crawlers gone the ratio sits near 100%.
    const keepsUp = handoff?.verdict === 'healthy' && handoff.ratio >= 0.6;
    const collapsed = collapse.verdict === 'collapsed' && !keepsUp;
    checks.push({
      key: 'affiliate:impact-click-collapse',
      label: 'Impact click ingestion',
      verdict: collapsed ? 'critical' : 'pass',
      reason: collapse.verdict === 'collapsed' && !collapsed
        ? `${collapse.reason}; but Impact still matches real site clicks, so the drop is non-human traffic ending`
        : collapse.reason,
      wantsPage: false,
    });
  }

  // 7-8. Cross-source ratios (need both providers).
  if (handoff) {
    checks.push({
      key: 'affiliate:handoff-break',
      label: 'Click → Impact handoff',
      verdict: handoff.verdict === 'broken' ? 'critical' : 'pass',
      reason: handoff.reason,
      wantsPage: true,
    });
    const bots = checkBotDivergence({ impactClicksByDay, posthogTTClicksByDay: ttClicksByDay, asOf });
    const replay = bots.verdict === 'diverged' && replayEvidence
      ? classifyReplay({ ...replayEvidence, realClicks: bots.posthog, impactClicks: bots.impact }) : null;
    checks.push({
      key: 'affiliate:bot-divergence',
      label: 'Bot click divergence',
      verdict: bots.verdict === 'diverged' && !replay?.replay ? 'warn' : 'pass',
      reason: replay ? `${bots.reason} [${replay.reason}]` : bots.reason,
      wantsPage: false,
    });
  }

  // 9. Payout economics. Skipped when the actions fetch failed: judging an
  //    empty list would read as a healthy "0 zero-payout" pass.
  if (!errors.some((e) => e.provider === 'impact-actions')) {
    const payout = checkPayoutAnomaly({ actions, asOf });
    checks.push({
      key: 'affiliate:payout-anomaly',
      label: 'Payout economics',
      verdict: payout.verdict === 'anomalous' ? 'warn' : 'pass',
      reason: payout.reason,
      wantsPage: false,
    });
  }

  return checks;
}

// CI logs, the snapshot and the digest queue all live in the public project.
// Numeric reasons from overlapping windows can disclose daily business totals.
// Use only fixed text, even for provider errors. Keep decision logic in runChecks.
function sharedReason({ key = '', verdict }) {
  if (verdict === 'pass') return 'No alert triggered.';
  if (typeof key !== 'string') return 'Review this check privately with --dry-run.';
  if (key.startsWith('affiliate:provider-auth:')) return 'Check credentials and reauthorize the provider if necessary.';
  if (key.startsWith('affiliate:provider-fetch:')) {
    return verdict === 'warn'
      ? 'Provider unavailable after retry. Check service status. Dependent checks were skipped.'
      : 'Provider request failed. Check API configuration and response format. Dependent checks were skipped.';
  }
  switch (key) {
    case 'affiliate:dead-man': return 'Both click signals are unusually low. Check ingestion and site availability.';
    case 'affiliate:conversions-flatline': return verdict === 'warn'
      ? 'Conversions paused during weak traffic. Check the traffic trend first.'
      : 'Conversions paused unexpectedly. Compare recent orders with click activity.';
    case 'affiliate:zero-conversions': return 'Check recent orders and the affiliate program status.';
    case 'affiliate:click-flow-collapse': return 'Check site ticket links and click tracking against their normal range.';
    case 'affiliate:impact-click-collapse': return 'Check network click reporting against its normal range.';
    case 'affiliate:handoff-break': return 'Network clicks are low relative to site activity. Check link configuration offline.';
    case 'affiliate:bot-divergence': return 'Network clicks are high relative to site activity. Compare partner and site reports.';
    case 'affiliate:payout-anomaly': return 'Compare private payout details with current contract terms.';
    default: return 'Review this check privately with --dry-run.';
  }
}

// Also covers legacy snapshots from before shared reasons were introduced.
function sharedIncident(checks, shadow) {
  for (const verdict of ['critical', 'warn']) {
    const group = checks.filter(c => c.verdict === verdict);
    if (!group.length) continue;
    const critical = verdict === 'critical';
    return {
      status: critical ? 'error' : 'warn',
      message: `${group.length} ${critical ? 'critical' : 'anomaly'}: ${group.map(c => c.label).join(', ')}${shadow ? ' [shadow burn-in]' : ''}`,
      hint: sharedReason(group[0]),
    };
  }
  return null;
}

async function routeResults(checks, { asOf, shadow }) {
  const { routeAlert, resolveCondition } = require('./lib/owner-alert-router');
  for (const check of checks) {
    if (check.verdict === 'pass') {
      // Re-arm so the NEXT incident alerts immediately instead of waiting
      // out the previous incident's cooldown (check-arm-yield pattern).
      resolveCondition(check.key);
      continue;
    }
    const critical = check.verdict === 'critical';
    // Shadow mode: everything digest-tier while thresholds burn in.
    const disposition = shadow ? 'digest' : critical && check.wantsPage ? 'human' : 'digest';
    const result = await routeAlert({
      conditionKey: check.key,
      title: `Affiliate revenue: ${check.label} — ${critical ? 'BROKEN' : 'anomaly'}${shadow ? ' [shadow]' : ''}`,
      description:
        `${sharedReason(check)} Affiliate check as of ${asOf}.\n\n` +
        (shadow ? `(Shadow burn-in until ${SHADOW_UNTIL}: digest-only while thresholds calibrate — verify before reacting.)\n\n` : '') +
        `Recheck privately using currently available reports: node scripts/check-affiliate-health.js --dry-run --as-of=${asOf}`,
      hint:
        'Layer map — site→click: check show pages render TodayTix buttons (verify-affiliate-links.js); ' +
        'click→Impact: verify the destination offline without visiting tracking links; ' +
        'Impact→conversion: Impact dashboard Actions list; payout: contract terms on the Impact program.',
      severity: critical ? 'error' : 'warning',
      disposition,
      cooldownHours: critical ? 48 : 168,
    });
    console.log(`[affiliate-health] ${check.key}: ${result.action}`);
  }
}

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    return 0;
  }
  if (String(process.env.AFFILIATE_MONITOR_DISABLED).toLowerCase() === 'true') {
    console.log('AFFILIATE_MONITOR_DISABLED=true — skipping affiliate health monitor');
    return 0;
  }
  const args = parseArgs(process.argv.slice(2));
  const shadow = isShadow(args.asOf);
  const data = await loadData(args);
  let checks = runChecks({ ...data, asOf: args.asOf });
  if (!args.fixture && checks.some((c) => c.key === 'affiliate:bot-divergence' && c.verdict !== 'pass')) {
    const replayEvidence = await loadReplayEvidence(args.asOf);
    if (replayEvidence) checks = runChecks({ ...data, asOf: args.asOf, replayEvidence });
  }
  const summary = checks.map((c) => ({
    key: c.key, label: c.label, verdict: c.verdict, reason: sharedReason(c),
  }));
  const visible = sharedLog ? summary.map((row, i) => ({ ...row, wantsPage: checks[i].wantsPage })) : checks;

  const failing = checks.filter((c) => c.verdict !== 'pass');
  if (args.json) {
    console.log(JSON.stringify({ asOf: args.asOf, shadow, checks: visible }, null, 2));
  } else {
    console.log(`Affiliate health as of ${args.asOf}${shadow ? ' [SHADOW MODE]' : ''}`);
    for (const c of visible) {
      const icon = c.verdict === 'pass' ? '✅' : c.verdict === 'warn' ? '⚠️' : '🔴';
      console.log(`${icon} ${c.label.padEnd(34)} ${c.reason}`);
    }
  }

  if (args.dryRun) {
    console.log(`\n[dry-run] ${failing.length} failing check(s) — no alerts routed, no snapshot written`);
    return 0;
  }

  await routeResults(checks, { asOf: args.asOf, shadow });

  // Snapshot for health-check.js's digest line + its own staleness dead-man.
  fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
  fs.writeFileSync(
    SNAPSHOT_PATH,
    JSON.stringify(
      {
        asOf: args.asOf,
        shadow,
        checks: summary,
        failingCount: failing.length,
        updatedAt: new Date().toISOString(),
      },
      null,
      2
    ) + '\n'
  );
  console.log(`\n${failing.length} failing / ${checks.length} checks. Snapshot: ${path.relative(REPO_ROOT, SNAPSHOT_PATH)}`);
  return 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error('check-affiliate-health failed:', sharedLog ? 'Run the private diagnostic with --dry-run.' : err.stack || err.message);
      process.exit(1);
    }
  );
}

module.exports = {
  runChecks,
  providerFailure,
  sharedReason,
  sharedIncident,
  routeResults,
  isShadow,
  SHADOW_UNTIL,
  LOOKBACK_DAYS,
  isTransientFetchError,
  isAuthFetchError,
  fetchWithOneRetry,
  MONITOR_FETCH_TIMEOUT_MS,
};
