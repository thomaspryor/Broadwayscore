'use strict';
const fs = require('fs');
const path = require('path');

// Existing exceptions need a family-by-family recovery audit. Some delegate
// recovery elsewhere or use resolveQuietConditions; others record events for
// which a later green check is not available. New callers must not join them.
const LEGACY = [
  'analyze-rebuild-drops', 'audit-alert-senders', 'audit-digest-clip-safety',
  'audit-geo-bots', 'audit-live-show-art', 'audit-outlet-ground-truth',
  'audit-show-review-gap', 'audit-tier-skip-drift', 'bsc-next', 'bsc-prune',
  'bsc-reconcile', 'check-byline-fixture-drift', 'check-direct-push-to-main',
  'cloud-worker-pick', 'codex-trust-ladder', 'dispatch-drift-watch',
  'dispatch-watchdog', 'disposition-misroute', 'health-check',
  'ingest-dmarc-reports', 'lane-stood-down-page', 'lane-watchdog',
  'lint-resend-calls', 'notify-feedback-outcomes', 'opening-night-monitor-launch',
  'promote-ob-venue-candidates', 'promote-we-aggregator-candidates',
  'read-theater-newsletters', 'renew-cookies', 'send-opening-night-broadcast',
  'verify-affiliate-links', 'verify-feedback-requests-live', 'verify-merge-landed',
].map(name => `scripts/${name}.js`);
const LIB_LEGACY = [
  'audit-route-alert-core', 'auto-fix-first', 'broadcast-gate-alert', 'bsc-runner',
  'cmux-launch', 'core-data-merge-registry', 'opening-night-lane/driver',
  'opening-night-lane/real-ports', 'opening-night-remediation', 'push-content-survival',
  'red-first-dispatch', 'serp-burst-tripwire',
].map(name => `scripts/lib/${name}.js`);
const ALLOWLIST = Object.fromEntries([...LEGACY, ...LIB_LEGACY].map(file => [file,
  'Existing caller: recovery is delegated, uses another mechanism, or needs a family-specific audit.',
]));

function findUnresolvedCallers(root) {
  const missing = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && file.endsWith('.js')) {
        const source = fs.readFileSync(path.join(root, file), 'utf8')
          .split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
        if (/\brouteAlert\s*\(/.test(source) && !/\bresolveCondition\s*\(/.test(source) && !ALLOWLIST[file]) missing.push(file);
      }
    }
  }
  walk('scripts');
  return missing.sort();
}
module.exports = { findUnresolvedCallers, ALLOWLIST };
