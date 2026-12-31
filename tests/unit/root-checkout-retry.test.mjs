// RULE21 BRO-10190: the converted workflows keep a bounded first checkout plus one
// retry, and the detector behind that check (and the advisory audit) works.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { scanRootCheckoutRetries, scheduledCheckoutAdvisory } = require('../../scripts/lib/root-checkout-retry.js');
const pin = 'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09';

function fixture() {
  const first = {
    uses: pin, id: 'checkout_first', 'timeout-minutes': 5, 'continue-on-error': true,
    with: { ref: 'main', 'fetch-depth': 0, filter: 'blob:none', 'sparse-checkout': 'scripts\nsrc\n' },
  };
  const retry = { uses: pin, 'timeout-minutes': 5,
    if: "steps.checkout_first.outcome != 'success'", with: structuredClone(first.with) };
  return { on: { schedule: [{ cron: '0 0 * * *' }] }, jobs: {
    build: { 'runs-on': 'ubuntu-latest', 'timeout-minutes': 30, steps: [first, retry, { run: 'echo ready' }] },
  } };
}

const scan = workflow => scanRootCheckoutRetries(yaml.dump(workflow));

test('bounded pinned checkout with the same inputs and an outcome retry passes', () => {
  const result = scan(fixture());
  assert.equal(result.roots.length, 1);
  assert.equal(result.scheduled, true);
  assert.deepEqual(result.findings, []);
});

test('removing a retry or either timeout is detected independently in each job', () => {
  for (const mutate of [
    steps => steps.splice(1, 1),
    steps => delete steps[0]['timeout-minutes'],
    steps => delete steps[1]['timeout-minutes'],
    steps => delete steps[0].id,
    steps => delete steps[0]['continue-on-error'],
    steps => { steps[1]['continue-on-error'] = true; },
  ]) {
    const workflow = fixture();
    workflow.jobs.other = structuredClone(workflow.jobs.build);
    mutate(workflow.jobs.build.steps);
    assert.deepEqual(scan(workflow).findings.map(row => row.job), ['build']);
  }
});

test('a job timeout or low-speed git settings do not bound the checkout step', () => {
  const workflow = fixture();
  workflow.jobs.build.steps.splice(1, 1);
  delete workflow.jobs.build.steps[0]['timeout-minutes'];
  workflow.jobs.build.steps.unshift({ run: 'git config --global http.lowSpeedTime 45' });
  const [finding] = scan(workflow).findings;
  assert.equal(finding.step, 2);
  assert.ok(finding.reasons.some(reason => reason.includes('first attempt needs a timeout')));
  assert.ok(finding.reasons.includes('missing adjacent root checkout retry'));
});

test('failure-only, conclusion, wrong-id and unconditional retries are rejected', () => {
  for (const condition of [undefined, 'failure()', "steps.checkout_first.outcome == 'failure'",
    "steps.checkout_first.conclusion != 'success'", "steps.other.outcome != 'success'",
    "steps.checkout_first.outcome != 'success' || true", "steps.checkout_first.outcome != 'success' && false"]) {
    const workflow = fixture();
    workflow.jobs.build.steps[1].if = condition;
    assert.ok(scan(workflow).findings[0].reasons.some(reason => reason.startsWith('retry must test')));
  }
  for (const condition of ["${{ steps.checkout_first.outcome != 'success' }}",
    "always() && steps.checkout_first.outcome != 'success'",
    "${{ !cancelled() && steps.checkout_first.outcome != 'success' }}"]) {
    const workflow = fixture();
    workflow.jobs.build.steps[1].if = condition;
    assert.deepEqual(scan(workflow).findings, []);
  }
});

test('the retry preserves pin, ref, fetch depth, sparse checkout and environment', () => {
  for (const mutate of [
    step => { step.uses = 'actions/checkout@' + 'a'.repeat(40); },
    step => { step.with.ref = 'other'; },
    step => { step.with['fetch-depth'] = 1; },
    step => { delete step.with['sparse-checkout']; },
    step => { step.env = { EXAMPLE: 'different' }; },
  ]) {
    const workflow = fixture();
    mutate(workflow.jobs.build.steps[1]);
    assert.ok(scan(workflow).findings[0].reasons.some(reason => reason.startsWith('retry must preserve')));
  }
  const workflow = fixture();
  workflow.jobs.build.steps[0].uses = workflow.jobs.build.steps[1].uses = 'actions/checkout@v5';
  assert.ok(scan(workflow).findings[0].reasons.includes('checkout must retain a fixed commit pin'));
});

test('nested checkouts and later refresh checkouts are not root attempts', () => {
  const workflow = fixture();
  workflow.jobs.build.steps.unshift({ uses: pin, with: { path: 'private-data' } });
  workflow.jobs.build.steps.push({ uses: pin });
  workflow.jobs.nested = { steps: [{ uses: pin, with: { path: 'other' } }] };
  workflow.jobs.reusable = { uses: './.github/workflows/other.yml' };
  assert.equal(scan(workflow).roots.length, 1);
  assert.deepEqual(scan(workflow).findings, []);
  for (const destination of ['.', './', '${{ github.workspace }}']) {
    for (const step of workflow.jobs.build.steps.slice(1, 3)) step.with.path = destination;
    assert.deepEqual(scan(workflow).findings, []);
  }
});

test('invalid limits, duplicate ids and insufficient job budget are reported', () => {
  for (const minutes of [0, -1, 6, '5', '${{ inputs.timeout }}']) {
    const workflow = fixture();
    workflow.jobs.build.steps[0]['timeout-minutes'] = minutes;
    assert.ok(scan(workflow).findings.length);
  }
  const slow = fixture();
  slow.jobs.build.steps[1]['timeout-minutes'] = 10;
  assert.deepEqual(scan(slow).findings, []);
  slow.jobs.build.steps[1]['timeout-minutes'] = 11;
  assert.ok(scan(slow).findings[0].reasons.includes('retry needs a timeout of at most 10 minutes'));
  const workflow = fixture();
  workflow.jobs.build['timeout-minutes'] = 10;
  workflow.jobs.build.steps[1].id = 'checkout_first';
  const reasons = scan(workflow).findings[0].reasons;
  assert.ok(reasons.includes('job timeout leaves no headroom after both checkout attempts'));
  assert.ok(reasons.includes('first attempt id must be unique'));
});

test('advisory lists scheduled offenders and ignores manual-only workflows', () => {
  const workflow = fixture();
  workflow.jobs.build.steps.splice(1, 1);
  const rows = scheduledCheckoutAdvisory('example.yml', yaml.dump(workflow));
  assert.equal(rows.length, 1);
  assert.match(rows[0], /example.yml: job build, step 1: missing adjacent root checkout retry/);
  workflow.on = { workflow_dispatch: {} };
  assert.deepEqual(scheduledCheckoutAdvisory('manual.yml', yaml.dump(workflow)), []);
  // YAML formatting and comments cannot disguise a real cron or invent one.
  const inline = "'on': {schedule: [{cron: '0 0 * * *'}]}\n" + yaml.dump({ jobs: workflow.jobs });
  assert.equal(scheduledCheckoutAdvisory('inline.yml', inline).length, 1);
  assert.deepEqual(scheduledCheckoutAdvisory('comment.yml', '# schedule:\n' + yaml.dump(workflow)), []);
});

test('existing hygiene caller invokes the advisory without adding it to blocking violations', () => {
  const source = readFileSync(new URL('../../scripts/audit-workflow-hygiene.js', import.meta.url), 'utf8');
  assert.match(source, /require\('\.\/lib\/root-checkout-retry\.js'\)/);
  assert.match(source, /rootCheckoutFindings\.push\(\.\.\.scheduledCheckoutAdvisory\(file, raw\)\)/);
  assert.doesNotMatch(source, /violations\.rootCheckout|total\s*\+=\s*rootCheckout/);
});

test('a conditional checkout needs its own retry that repeats the condition', () => {
  const alternatives = () => {
    const workflow = fixture();
    const [first, retry] = workflow.jobs.build.steps;
    const pair = (id, condition) => [
      { ...structuredClone(first), id, if: condition },
      { ...structuredClone(retry), if: `(${condition}) && steps.${id}.outcome != 'success'` },
    ];
    workflow.jobs.build.steps = [...pair('small', "inputs.x == 'a' || inputs.y"), ...pair('full', "inputs.x != 'a'")];
    return workflow;
  };
  assert.equal(scan(alternatives()).roots.length, 2);
  assert.deepEqual(scan(alternatives()).findings, []);
  // Without the condition the retry would also run when the first one was skipped.
  const loose = alternatives();
  loose.jobs.build.steps[1].if = "steps.small.outcome != 'success'";
  assert.match(scan(loose).findings[0].reasons.join(), /own condition in brackets/);
  for (const index of [1, 3]) {
    const workflow = alternatives();
    workflow.jobs.build.steps.splice(index, 1);
    assert.ok(scan(workflow).findings.some(row => row.reasons.includes('missing adjacent root checkout retry')));
  }
});

// Lost runs to hung checkouts Dec 26 to 28, 2026, plus the two press-night workflows of the same shape.
const CONVERTED = [
  'enrich-off-broadway-dates', 'ingest-urls', 'land', 'lane-rehearsal', 'lane-rehearsal-recorded',
  'opening-night-completeness-check', 'opening-night-express', 'opening-night-poller', 'owner-decision-emails',
  'process-feedback', 'rebuild-fast', 'rebuild-reviews', 'scraper-cost-report', 'test',
  'update-critic-consensus', 'vercel-deploy', 'visual-identical-ci',
  'account-metrics',
  'adjudicate-review-queue',
  'aeo-visibility-weekly',
  'affiliate-link-integrity',
  'aggregator-url-watcher',
  'analyze-traffic-sources',
  'app-health-watch',
  'audit-aggregator-coverage',
  'audit-aggregator-gap',
  'audit-bww-rr-attributions',
  'audit-census-recall',
  'audit-closing-dates',
  'audit-critic-coverage',
  'audit-cross-production-weekly',
  'audit-cross-production',
  'audit-dependencies',
  'audit-imageless-scored-shows',
  'audit-live-show-art',
  'audit-opening-dates',
  'audit-provisional-venues',
  'audit-reverse-discovery',
  'audit-review-quality',
  'audit-time-bomb-tests',
  'audit-tour-pages',
  'audit-touring-contamination',
  'audit-we-closing-dates',
  'automation-freeze',
  'backfill-cast-web',
  'backfill-cast',
  'backfill-historical-metadata',
  'backfill-meta-evidence',
  'backfill-review-dates',
  'backup-restore-drill',
  'board-hygiene-report',
  'brand-mention-monitor',
  'card-verifiability-audit',
  'ceo-dashboard',
  'check-404-watch',
  'check-arm-yield',
  'check-cookie-health',
  'check-corpus-drift',
  'check-cron-health',
  'check-cutoff-freshness',
  'check-cwv-health',
  'check-flag-parity',
  'check-linear-drain-health',
  'check-morning-digest-sent',
  'check-opening-night-drift',
  'check-push-ledger',
  'check-review-count-drift',
  'check-secrets-health',
  'check-seo-health',
  'check-show-freshness',
  'check-show-metadata-consensus',
  'check-url-health',
  'city-finder-daily',
  'clear-stale-duplicate-of',
  'clear-stale-roundup-flags',
  'clear-stale-suspected-misattribution-flags',
  'clear-stale-wrong-production-flags',
  'clear-stale-wrong-show-flags',
  'clear-wrong-show-blockers',
  'cloud-memory-reconcile',
  'codex-lane-health',
  'codex-runner',
  'collect-outlet-reviews',
  'collect-review-texts',
  'collect-talkinbroadway-index',
  'collect-we-ob-reviews',
  'collection-coverage-report',
  'commercial-broadway-journal-sweep',
  'commercial-friday',
  'commercial-pending-daily',
  'commercial-rss-poll',
  'commercial-stale-closures',
  'commercial-weekly',
  'coverage-adversarial-probe',
  'critic-reach',
  'cron-redispatch',
  'daily-digest',
  'data-health-check',
  'dedupe-same-url-bylines',
  'deep-research-commercial',
  'demo-alias-watchdog',
  'dependabot-auto-merge',
  'detect-ob-closings',
  'detect-revivals-ibdb',
  'detect-show-events',
  'detect-star-band-regressions',
  'discover-collection-lists',
  'discover-opera-shows',
  'discover-regional-serp-reviews',
  'discover-tour-stop-reviews',
  'drain-not-attempted',
  'drain-self-contradictory-clears',
  'enrich-ibdb-dates',
  'enrich-reviews',
  'enrich-runtimes',
  'enrich-west-end-dates',
  'evidence-review-catchup',
  'fantasy-weekly',
  'fetch-all-image-formats',
  'fetch-guardian-reviews',
  'fetch-todaytix-showtimes',
  'fetch-tour-schedules',
  'finance-ingest',
  'fix-circular-duplicate-pairs',
  'fix-platform-ticket-links',
  'fix-todaytix-links',
  'generate-guide-editorials',
  'generate-related-shows',
  'generate-theater-tips',
  'gitleaks',
  'historical-backfill',
  'inbox-review',
  'land-ref-prune',
  'land-retry-cancelled',
  'landed-change-proof',
  'lane-recording-import',
  'lighthouse-post-deploy',
  'linear-decision-reply-drain',
  'linear-unpark-drain',
  'live-site-watch',
  'llm-ensemble-score',
  'main-infra-rerun',
  'mirror-data-to-gitlab',
  'mirror-review-texts-to-gitlab',
  'mirror-to-gitlab',
  'money-monthly-draft',
  'money-signup-notify',
  'money-welcome',
  'monitor-gate-ab',
  'monitor-scheduled-email-count',
  'morning-digest-action',
  'newsletter-draft-refresh',
  'newsletter-draft',
  'newsletter-state-reconcile',
  'opening-digest',
  'opening-night-broadcast',
  'opening-night-checklist',
  'opening-night-express-retry-check',
  'opening-night-orchestrator',
  'opening-night-reviews',
  'opening-night-stage-alert',
  'ops-status-snapshot',
  'outlet-listing-poller-window',
  'outlet-listing-poller',
  'outlet-registry-baseline-maintenance',
  'poll-loureviews',
  'posthog-monday',
  'process-review-formspree',
  'promote-owe-venue-candidates',
  'promote-we-aggregator',
  'publish-show-refresh',
  'purge-archives-history',
  'r2-cold-backup',
  'recollect-for-scores',
  'reconcile-broadcast-state',
  'recover-explicit-ratings',
  'rediscover-urls',
  'refresh-show-score-opening-night',
  'regenerate-tier-configs',
  'replay-push-rescue',
  'reverify-cv-promoted-weekly',
  'review-refresh',
  'rotate-gitlab-token',
  'scoring-audit',
  'scrape-alltime-grosses',
  'scrape-bww-reviews',
  'scrape-dtli-show-score',
  'scrape-new-aggregators',
  'scrape-nysr',
  'scrape-theatre-reviews',
  'scrape-thestage-roundups',
  'scrape-waltz-costs',
  'scrape-westendtheatre',
  'scrape-wp-blogs',
  'self-heal-orphan-show-files',
  'send-follow-notifications',
  'send-welcome-emails',
  'sentry-triage',
  'snapshot-audience-grades',
  'snapshot-audience-history',
  'snapshot-award-scores',
  'social-autopost',
  'social-video',
  'stage-latency-rotation',
  'submit-indexnow',
  'supabase-backup',
  'supabase-functions',
  'sweep-image-variants',
  'sweep-we-aggregators',
  'sync-followers',
  'test-ugc-roundtrip',
  'update-broadway-com',
  'update-cast-changes',
  'update-lbo',
  'update-lottery-rush',
  'update-ltd',
  'update-mezzanine',
  'update-precursor-awards',
  'update-seatplan',
  'update-show-score',
  'update-show-status',
  'update-theatr',
  'update-tony-awards',
  'update-tony-odds',
  'ux-walkthrough',
  'vercel-build-guard',
  'vercel-demo',
  'verify-schema',
  'visual-approval-land',
  'we-newsletter-draft',
  'weekly-affiliate-report',
  'weekly-geo-audit',
  'weekly-grosses',
  'weekly-integrity',
  'weekly-nyt-critics-picks',
  'weekly-show-origins',
  'weekly-stubhub-validate',
  'weekly-video-reviews',
];
const isCheckout = step => /^actions\/checkout@/.test(step?.uses || '');

for (const name of CONVERTED) {
  const load = () => yaml.load(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8'));

  test(`${name}.yml: every root checkout is bounded and retried, and losing any retry is caught`, () => {
    const roots = scan(load()).roots;
    assert.ok(roots.length > 0);
    assert.deepEqual(roots.filter(root => root.reasons.length), []);
    for (const root of roots) {
      const workflow = load();
      workflow.jobs[root.job].steps.splice(root.step, 1);
      assert.ok(scan(workflow).findings.some(row => row.job === root.job), `${root.job}: retry removed unnoticed`);
    }
  });

  test(`${name}.yml: a checkout into a subfolder is bounded and retried too`, () => {
    for (const [job, { steps = [] }] of Object.entries(load().jobs)) {
      steps.forEach((step, i) => {
        if (!isCheckout(step) || !step.with?.path || / \(retry\)$/.test(step.name)) return;
        assert.ok(step['timeout-minutes'] <= 5 && step['continue-on-error'] === true, `${job}: ${step.name} is not bounded`);
        const retry = steps[i + 1];
        assert.equal(retry.if, `steps.${step.id}.outcome != 'success'`, `${job}: ${step.name} has no retry`);
        assert.equal(retry.uses, step.uses);
        assert.deepEqual(retry.with, step.with);
        assert.ok(retry['timeout-minutes'] <= 10);
      });
    }
  });
}
