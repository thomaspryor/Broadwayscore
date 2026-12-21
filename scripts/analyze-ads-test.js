#!/usr/bin/env node
/**
 * Readout for the AdSense show-page test (flag `ads`, BRO-5893; roster fix
 * BRO-9485). Plan and decision rules: docs/experiments/ads.md.
 *
 * Who is in which arm: scripts/lib/ads-test-roster.js (read its header: an
 * exposure-only count drops returning no-ads readers and biases the result).
 *
 * Usage:
 *   node scripts/analyze-ads-test.js                              # launch → now
 *   node scripts/analyze-ads-test.js --end "2027-01-11 13:11:00"  # the planned 4 weeks (UTC)
 *   node scripts/analyze-ads-test.js --adsense 41.20              # AdSense earnings ($) for the same window
 *   node scripts/analyze-ads-test.js --json
 *   --ignore-flag-change   read a window that ended before the flag was changed (set --end to that moment)
 *
 * Env: POSTHOG_PERSONAL_API_KEY; IMPACT_ACCOUNT_SID + IMPACT_AUTH_TOKEN
 * (optional: without them commission is skipped and ticket clicks stand in).
 *
 * Never change the flag from this output without the owner's go.
 */

require('./lib/refuse-under-bare-node-test.js'); // BRO-7984: exits 0 if the node --test runner picked this file up
require('./lib/cli-help').exitOnHelp(module);

const { phQuery } = require('./lib/posthog-query');
const {
  summarizeArms, sampleRatioP, clusteredRate, rateRatio, variantConfigProblems, ARMS, NO_AD_COUNTRIES,
} = require('./lib/ads-test-roster');

const LAUNCH = '2026-12-14 13:11:00'; // UTC: flag moved 0% → 50% ads
const FIRST_EXPOSURE = '2026-10-27 00:00:00'; // UTC: code shipped dark; exposures from here prove eligibility
const FLAG_ID = 983957;
const ROW_LIMIT = 200000;

const args = process.argv.slice(2);
const arg = (name) => {
  const eq = args.find((x) => x.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const JSON_OUT = args.includes('--json');
const endArg = arg('--end');
const END = endArg
  ? (/^\d{4}-\d{2}-\d{2}$/.test(endArg) ? `${endArg} 13:11:00` : endArg.replace('T', ' ').replace(/Z$/, ''))
  : new Date().toISOString().slice(0, 19).replace('T', ' ');
if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(END)) { console.error(`--end must be "YYYY-MM-DD HH:MM:SS" UTC, got ${endArg}`); process.exit(1); }
const adsenseRaw = arg('--adsense');
const ADSENSE = adsenseRaw !== undefined ? Number(String(adsenseRaw).replace(/^\$/, '')) : null;
if (ADSENSE !== null && !(Number.isFinite(ADSENSE) && ADSENSE >= 0)) { console.error(`--adsense must be a dollar amount, got ${adsenseRaw}`); process.exit(1); }
const IGNORE_FLAG_CHANGE = args.includes('--ignore-flag-change');

const utc = (s) => `toDateTime('${s}', 'UTC')`;

function rosterQuery() {
  const post = `timestamp >= ${utc(LAUNCH)}`;
  const isExp = `event = '$feature_flag_called' AND properties.$feature_flag = 'ads'`;
  const isShowPv = `event = '$pageview' AND properties.$pathname LIKE '/show/%'`;
  const signedOut = `(properties.user_id IS NULL OR toString(properties.user_id) = '')`;
  const adCountry = `properties.$geoip_country_code NOT IN (${NO_AD_COUNTRIES.map((c) => `'${c}'`).join(',')})`;
  return `
    SELECT
      person_id,
      countIf(${isExp}) > 0 AS ever_exposed,
      groupUniqArrayIf(toString(properties.$feature_flag_response), ${isExp} AND ${post}) AS post_exposures,
      groupUniqArrayIf(distinct_id, ${isShowPv} AND ${post} AND ${signedOut} AND ${adCountry}) AS eligible_ids,
      countIf(${isShowPv} AND ${post}) AS show_pv,
      countIf(event = 'ticket_click' AND ${post}) AS ticket_clicks,
      countIf(event = 'sign_in_completed' AND ${post}) AS sign_ins,
      countIf(event = 'email_captured' AND ${post}) AS emails,
      uniqIf(toDate(toTimeZone(timestamp, 'UTC')), ${isShowPv} AND ${post}) AS show_days,
      countIf(event = 'ad_slot_rendered' AND ${post}) AS ad_fills,
      groupUniqArray(distinct_id) AS distinct_ids
    FROM events
    WHERE timestamp >= ${utc(FIRST_EXPOSURE)} AND timestamp <= ${utc(END)}
      AND ((${isExp}) OR (${post} AND event IN ('$pageview','ticket_click','sign_in_completed','email_captured','ad_slot_rendered')))
    GROUP BY person_id
    HAVING ever_exposed AND show_pv > 0
    LIMIT ${ROW_LIMIT}`;
}

async function flagProblems() {
  const key = process.env.POSTHOG_PERSONAL_API_KEY;
  const res = await fetch(`https://us.posthog.com/api/projects/332742/feature_flags/${FLAG_ID}/`, {
    headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) return [`could not read the flag (HTTP ${res.status}); variant split unverified`];
  const flag = await res.json();
  const problems = variantConfigProblems(flag.filters?.multivariate?.variants);
  if (!flag.active) problems.push('flag is not active');
  const groups = flag.filters?.groups || [];
  const rollout = groups.map((g) => g.rollout_percentage ?? 100);
  if (!groups.length || rollout.some((r) => r !== 100) || groups.some((g) => (g.properties || []).length)) {
    problems.push(`flag release conditions changed (rollout ${rollout.join(',')}): the local hash no longer matches who saw what`);
  }
  return problems;
}

async function impactByDistinctId() {
  const sid = process.env.IMPACT_ACCOUNT_SID;
  const token = process.env.IMPACT_AUTH_TOKEN;
  if (!sid || !token) return null;
  const auth = Buffer.from(`${sid}:${token}`).toString('base64');
  const iso = (s) => s.replace(' ', 'T') + 'Z';
  const fmt = (d) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const MAX = 45 * 86400000;
  const out = new Map();
  let start = new Date(iso(LAUNCH));
  const end = new Date(iso(END));
  while (start < end) {
    const chunkEnd = new Date(Math.min(start.getTime() + MAX, end.getTime()));
    let next = `/Mediapartners/${sid}/Actions.json?StartDate=${fmt(start)}&EndDate=${fmt(chunkEnd)}&PageSize=1000`;
    let pages = 0;
    while (next) {
      if (++pages > 50) throw new Error('Impact: more than 50 pages in one window; refusing a partial revenue total');
      const res = await fetch(`https://api.impact.com${next}`, { headers: { Authorization: `Basic ${auth}`, Accept: 'application/json' }, signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`Impact API ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const data = await res.json();
      if (data.Status === 'ERROR') throw new Error(`Impact Actions error: ${data.Message || 'Status ERROR'}`);
      for (const a of data.Actions || []) {
        const id = a.SubId1 || a.subId1 || '';
        // Reversed/rejected actions earn nothing; pending and approved count.
        if (!id || /^(REVERSED|REJECTED)$/i.test(String(a.State || ''))) continue;
        const cur = out.get(id) || { commission: 0, conversions: 0 };
        cur.commission += parseFloat(a.Payout) || 0;
        cur.conversions += 1;
        out.set(id, cur);
      }
      next = data['@nextpageuri'] || '';
    }
    start = new Date(chunkEnd.getTime() + 1000);
  }
  return out;
}

async function main() {
  const [raw, impact, flagIssues] = await Promise.all([phQuery(rosterQuery()), impactByDistinctId(), flagProblems()]);
  if (flagIssues.length && !IGNORE_FLAG_CHANGE) {
    for (const p of flagIssues) console.error(`⚠ ${p}`);
    console.error('The flag no longer matches the test setup, so arms cannot be rebuilt from the hash. Re-run with --end at the moment it changed plus --ignore-flag-change.');
    process.exit(2);
  }
  if (raw.length >= ROW_LIMIT) throw new Error(`PostHog returned ${raw.length} rows (the limit): result would be truncated`);
  const rows = raw.map(([, everExposed, postExposures, eligibleIds, showPageviews, ticketClicks, signIns, emailsCaptured, activeDays, adFills, distinctIds]) => {
    let commission = 0;
    let conversions = 0;
    if (impact) for (const id of distinctIds || []) {
      const hit = impact.get(id);
      if (hit) { commission += hit.commission; conversions += hit.conversions; }
    }
    return { everExposed: !!everExposed, postExposures, eligibleIds, showPageviews, ticketClicks, signIns, emailsCaptured, activeDays, adFills, commission, conversions };
  });

  const { arms, excluded } = summarizeArms(rows);
  const a = arms.ads;
  const b = arms['no-ads'];
  const srm = sampleRatioP(a.people, b.people);
  const per1k = (n, d) => (d ? (1000 * n) / d : 0);
  const ticketRR = rateRatio(clusteredRate(a.perPerson), clusteredRate(b.perPerson));
  const revenue = {
    ads: per1k(a.commission + (ADSENSE || 0), a.showPageviews),
    'no-ads': per1k(b.commission, b.showPageviews),
  };
  for (const arm of ARMS) delete arms[arm].perPerson;

  const result = {
    window: { start: LAUNCH, end: END, tz: 'UTC' }, flagIssues, arms, excluded, sampleRatioP: srm,
    ticketClicksPer1kPageviewsRatio: ticketRR, revenuePer1kPageviews: impact || ADSENSE !== null ? revenue : null,
    impactJoined: !!impact, adsenseEntered: ADSENSE,
  };
  if (JSON_OUT) { console.log(JSON.stringify(result, null, 2)); return; }

  const f = (n, d = 1) => Number(n).toFixed(d);
  console.log(`\nAdSense test readout  ${LAUNCH} → ${END} UTC\n`);
  for (const p of flagIssues) console.log(`⚠ ${p}`);
  console.log('arm      people (exposed/returning/stale)  show pv  pv/person  tickets/1k pv  sign-ins/1k ppl  emails/1k ppl  show pages on 2+ days  ad fills');
  for (const arm of ARMS) {
    const x = arms[arm];
    console.log(`${arm.padEnd(8)} ${String(x.people).padStart(6)} (${x.viaExposure}/${x.viaReturning}/${x.staleExposure})`.padEnd(42) +
      `${String(x.showPageviews).padStart(7)}  ${f(x.showPageviews / (x.people || 1), 2).padStart(9)}  ${f(per1k(x.ticketClicks, x.showPageviews)).padStart(13)}  ` +
      `${f(per1k(x.signIns, x.people)).padStart(15)}  ${f(per1k(x.emailsCaptured, x.people)).padStart(13)}  ${f((100 * x.returnedPeople) / (x.people || 1)).padStart(20)}%  ${String(x.adFills).padStart(8)}`);
  }
  console.log(`\nExcluded: ${JSON.stringify(excluded)}`);
  console.log(`Split check: p=${f(srm, 3)} ${srm < 0.01 ? '⚠ arms are uneven: find the cause before reading results' : '(fine)'}`);
  if (ticketRR) console.log(`Ticket clicks per pageview, ads vs no-ads: ${f(ticketRR.ratio, 3)} (95% CI ${f(ticketRR.low, 3)}–${f(ticketRR.high, 3)}, per-person)`);
  if (b.adFills) console.log(`⚠ ${b.adFills} ad fills in the no-ads arm: the gate is leaking`);
  if (result.revenuePer1kPageviews) {
    console.log(`Revenue per 1,000 show pageviews: ads $${f(revenue.ads, 2)} vs no-ads $${f(revenue['no-ads'], 2)} ` +
      `(${a.conversions} vs ${b.conversions} Impact conversions)` +
      `${impact ? '' : ' (no Impact keys: commission missing)'}${ADSENSE === null ? ' (pass --adsense to add AdSense earnings)' : ''}`);
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
