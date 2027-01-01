/**
 * check-corpus-drift — exit policy + verdict assembly.
 *
 * This monitor's whole reason to exist is that DRIFT MUST NOT FAIL THE JOB
 * (drift surfaces in the digest; a failing job would reintroduce the exact
 * trunk-reddening this split removes). Only a crashed audit, or drift under
 * --strict, may escalate. These tests lock that policy so a future edit can't
 * silently turn the monitor back into a blocking gate.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildVerdict, decideExit, AUDITS, routePerAuditAlerts } = require('../../scripts/check-corpus-drift.js');

test('BRO-5266: backfill world-state probes run as corpus audits, outside blocking unit collection', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { collectNodeUnitTests } = require('../../scripts/lib/unit-test-collection.js');
  const root = path.resolve(import.meta.dirname, '../..');
  const collected = new Set(collectNodeUnitTests(root));
  const probes = AUDITS.filter(audit => audit.name.startsWith('backfill-'));
  assert.equal(probes.length, 8);
  for (const probe of probes) {
    assert.ok(fs.existsSync(path.join(root, 'scripts', probe.script)), probe.script);
    assert.equal(collected.has(`scripts/${probe.script}`), false);
    const oldTest = `tests/unit/${path.basename(probe.script, '.mjs')}.test.mjs`;
    assert.equal(collected.has(oldTest), false, oldTest);
    assert.equal(probe.crashCodes.includes(1), false, 'data drift must remain advisory');
  }
});

const ok = (name) => ({ name, ok: true, crashed: false, exitCode: 0 });
const drift = (name) => ({ name, ok: false, crashed: false, exitCode: 1 });
const crashed = (name) => ({ name, ok: false, crashed: true, exitCode: 2 });

describe('check-corpus-drift exit policy', () => {
  test('all audits ok → exit 0', () => {
    const v = buildVerdict([ok('a'), ok('b')], 'T');
    assert.equal(decideExit({ ...v.summary, strict: false }), 0);
  });

  test('drift WITHOUT --strict → exit 0 (passive monitor, surfaces in digest)', () => {
    const v = buildVerdict([ok('a'), drift('b')], 'T');
    assert.equal(v.summary.anyDrift, true);
    assert.equal(decideExit({ ...v.summary, strict: false }), 0);
  });

  test('drift WITH --strict → exit 2', () => {
    const v = buildVerdict([drift('b')], 'T');
    assert.equal(decideExit({ ...v.summary, strict: true }), 2);
  });

  test('a crashed audit → exit 3 even without --strict (real error, not drift)', () => {
    const v = buildVerdict([ok('a'), crashed('b')], 'T');
    assert.equal(v.summary.anyCrashed, true);
    assert.equal(decideExit({ ...v.summary, strict: false }), 3);
  });

  test('crash takes precedence over drift+strict (3 not 2)', () => {
    const v = buildVerdict([drift('a'), crashed('b')], 'T');
    assert.equal(decideExit({ ...v.summary, strict: true }), 3);
  });
});

describe('check-corpus-drift verdict shape', () => {
  test('summary counts drift and crash separately', () => {
    const v = buildVerdict([ok('a'), drift('b'), crashed('c')], '2026-06-22T00:00:00Z');
    assert.equal(v.summary.auditsRun, 3);
    assert.equal(v.summary.driftCount, 1);
    assert.equal(v.summary.crashCount, 1);
    assert.equal(v._meta.generatedAt, '2026-06-22T00:00:00Z');
    assert.equal(v.audits.length, 3);
  });
});

describe('BRO-3535: gates moved from test.yml', () => {
  // NOTE: audit-broadway-category-predicate.js was moved here in an earlier
  // draft and reverted (ship-check catch, Codex): it scans only scripts/**
  // source + its own committed baseline, zero corpus dependency, so a NEW
  // hit can only come from a code push — it belongs in test.yml's blocking
  // gate, not here. Kept out of this list on purpose.
  const MOVED_NAMES = [
    'sibling-title-misroute', 'duplicate-shows', 'show-score-urls',
    'cv-flag-contradiction', 'self-contradictory-clears',
    'aggregator-archive-integrity', 'critic-outlets', 'autoclear-vs-ensemble',
    'contradicted-flag-basis', 'duplicate-of-cleared-contradiction',
    'url-downgrade', 'orphan-show-ids', 'aggregator-url-latent',
    // BRO-4434: moved from test.yml's awards-data-freshness job (main = code only).
    'awards-freshness',
    // BRO-4419: not moved from test.yml; a NEW digest-routed audit that shares the
    // same healPathRequired/healExempt contract, so it rides this list.
    'outlet-identity-hygiene',
    // BRO-2740: NEW digest-routed corpus audit (orphaned wrongProduction provenance).
    'orphaned-wrongprod-provenance',
    // BRO-10106: NEW digest-routed audit (award categories we neither collect nor score).
    'award-category-coverage',
    // BRO-4317: NEW digest-routed corpus audit (review-text folders with no shows.json id).
    'orphan-review-folders',
    // BRO-7929: digest-routed baseline-diff audit (wrongProduction reviews of a production missing from shows.json).
    'orphan-production-clusters',
    // BRO-10035: digest-routed audit (held reviews of an earlier or London run with no page, any year).
    'missing-earlier-runs',
    // BRO-10035: digest-routed audit (cleared or moved reviews whose text is still set aside).
    'parked-review-text',
  ];

  test('every moved audit is present, marked healPathRequired, and either has healExempt or is baseline-diff/scheduled-fix', () => {
    const { hasBaselineDiffPath, hasScheduledFixWorkflow } = require('../../scripts/lib/data-gate-heal-paths.js');
    const fs = require('node:fs');
    const path = require('node:path');
    const dirname = path.dirname(new URL(import.meta.url).pathname);
    const workflowsDir = path.join(dirname, '../../.github/workflows');
    const workflowFiles = fs
      .readdirSync(workflowsDir)
      .filter((f) => f.endsWith('.yml'))
      .map((filename) => ({ filename, content: fs.readFileSync(path.join(workflowsDir, filename), 'utf8') }));

    for (const name of MOVED_NAMES) {
      const audit = AUDITS.find((a) => a.name === name);
      assert.ok(audit, `expected AUDITS to contain a moved gate named "${name}"`);
      assert.equal(audit.healPathRequired, true, `${name} must be marked healPathRequired (BRO-3535 ratchet scope)`);
      const scriptName = audit.script.replace(/\.js$/, '');
      const scriptSource = fs.readFileSync(path.join(dirname, '../../scripts', audit.script), 'utf8');
      const healed = Boolean(
        audit.healExempt || hasBaselineDiffPath(scriptSource) || hasScheduledFixWorkflow(scriptName, workflowFiles)
      );
      assert.ok(healed, `${name} (scripts/${audit.script}) has no heal path and no healExempt reason`);
    }
  });

  test('routePerAuditAlerts resolves without throwing for an empty audit list', async () => {
    await assert.doesNotReject(() => routePerAuditAlerts([]));
  });

  test('routePerAuditAlerts skips crashed audits (never calls the router for them)', async () => {
    // crashed:true audits are handled by the separate audit-crash guard above
    // main()'s per-audit loop — routePerAuditAlerts must not double-handle them.
    // A crashed-only list resolving cleanly (no router call attempted) proves
    // the `if (a.crashed) continue;` guard, without needing to mock the router.
    await assert.doesNotReject(() => routePerAuditAlerts([crashed('only-crashed')]));
  });

  test('routePerAuditAlerts is scoped to exactly the healPathRequired: true entries', () => {
    // Codebase-review catch: an earlier draft looped over ALL of AUDITS
    // (~34 entries), which would have started routing digest alerts for the
    // ~20 pre-existing MONITOR-only audits too — an unreviewed behavior
    // change this ticket never asked for. Pinning the scoped set to exactly
    // MOVED_NAMES (already verified above to be the healPathRequired:true
    // entries) locks that the fix landed and stays landed.
    const scopedNames = new Set(AUDITS.filter((a) => a.healPathRequired).map((a) => a.name));
    assert.deepEqual([...scopedNames].sort(), [...MOVED_NAMES].sort());
  });
});

// BRO-3549: healPathRequired is the opt-in that puts an entry under the
// heal-path ratchet (scripts/lib/data-gate-heal-paths.js filters on it). Left
// undefined it behaves exactly like false, so a new entry could silently skip
// the ratchet by omission. Every entry must decide, explicitly.
test('BRO-3549: every AUDITS entry sets healPathRequired explicitly to true or false', () => {
  const undecided = AUDITS
    .filter((a) => a.healPathRequired !== true && a.healPathRequired !== false)
    .map((a) => `${a.name} (healPathRequired: ${String(a.healPathRequired)})`);
  assert.deepEqual(undecided, [],
    'add `healPathRequired: true` (gate-like: needs a heal path or healExempt) or `healPathRequired: false` to: ' +
    undecided.join(', '));
});

// BRO-3549: a crash code that is also an audit's drift code would make the
// monitor report real drift as "could not run" (and red the job). 1 is the
// drift code for every audit in this table.
test('BRO-3549: no AUDITS entry lists exit 1 (drift) as a crash code', () => {
  const bad = AUDITS.filter((a) => !Array.isArray(a.crashCodes) || a.crashCodes.includes(1)).map((a) => a.name);
  assert.deepEqual(bad, []);
});

// BRO-3549: derived from each script's source, so a NEW AUDITS entry is covered
// without anyone remembering to add it to a hand-kept list. A script that pulls
// in scripts/lib/corpus-scan-guard.js can refuse a missing/empty corpus; unless
// its entry lists 2 (CORPUS_NOT_SCANNED_EXIT_CODE) as a crash code, that refusal
// is read as ordinary drift and can escalate an infra failure into a card.
// An entry that keeps crashCodes without 2 must be named here with the reason.
const ACCEPTED_CORPUS_MISSING_AS_DRIFT = {
  // Documented on the entry: corpus-missing exits 1, shown as drift (same as aggregator-truth).
  'review-contamination': 'monitor-only; tradeoff documented on its AUDITS entry',
  // --check reads the committed census summary and never scans the corpus; the
  // guard only runs in its scan mode. A missing/stale summary is real drift (1).
  'exclusion-mirror': '--check mode does not scan the corpus',
};

test('BRO-3549: every AUDITS script using corpus-scan-guard lists exit 2 as a crash code (or is an accepted tradeoff)', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { CORPUS_NOT_SCANNED_EXIT_CODE } = require('../../scripts/lib/corpus-scan-guard.js');
  const scriptsDir = path.resolve(import.meta.dirname, '../../scripts');
  const missing = [];
  const sharedCodeMissing = [];
  for (const a of AUDITS) {
    const src = fs.readFileSync(path.join(scriptsDir, a.script), 'utf8');
    if (!/corpus-scan-guard/.test(src)) continue;
    const listsCode = a.crashCodes.includes(CORPUS_NOT_SCANNED_EXIT_CODE);
    // Using the shared exit code means the script DOES exit 2 on a missing corpus:
    // no tradeoff is possible, the entry must list it.
    if (/exitIfCorpusNotScanned|CORPUS_NOT_SCANNED_EXIT_CODE/.test(src) && !listsCode) sharedCodeMissing.push(a.name);
    if (!listsCode && !ACCEPTED_CORPUS_MISSING_AS_DRIFT[a.name]) missing.push(a.name);
  }
  assert.deepEqual(sharedCodeMissing, [], 'these scripts exit 2 on a missing corpus but their AUDITS entry does not list 2 in crashCodes');
  assert.deepEqual(missing, [],
    'make the script exit CORPUS_NOT_SCANNED_EXIT_CODE (exitIfCorpusNotScanned) and add 2 to crashCodes, ' +
    'or add the entry to ACCEPTED_CORPUS_MISSING_AS_DRIFT with the reason');
  // Allowlist hygiene: a stale exemption must not linger after an entry is fixed or removed.
  for (const name of Object.keys(ACCEPTED_CORPUS_MISSING_AS_DRIFT)) {
    const a = AUDITS.find((x) => x.name === name);
    assert.ok(a, `ACCEPTED_CORPUS_MISSING_AS_DRIFT names ${name}, which is no longer in AUDITS`);
    assert.equal(a.crashCodes.includes(CORPUS_NOT_SCANNED_EXIT_CODE), false, `${name} now lists 2; drop its exemption`);
  }
});

// BRO-7193: deriving coverage only from existing guard imports misses the audits
// that never adopted it. Every review-texts reader must now make that decision.
const ACCEPTED_CUSTOM_CORPUS_GUARDS = {
  'backfill-amaze-review-flags': 'Optional historical probe skips absent review texts; reviews.json assertions still run.',
  'regex-fp': '--full catches corpus-load errors and exits 2.',
  'run-contamination': 'loadCorpus errors exit 3, registered in crashCodes.',
  'cast-vs-reviews': 'Missing corpus exits 2 before the scan.',
  'body-date-mismatch': 'Missing corpus or zero files exits 3.',
  'phantom-text-stars': 'Missing corpus exits 3.',
  'shared-url-quote': 'Missing corpus exits 2 before the scan.',
  'review-pair-anomalies': 'Missing corpus exits 2 before the scan.',
  'unknown-outlets': 'Missing corpus or registry exits 2.',
  'review-key-duplicates': 'Missing corpus exits 2 before the scan.',
  'stuck-rescore-flags': 'Missing corpus exits 2 in the CLI catch.',
  'stale-score-input': 'Missing corpus exits 2 in the CLI catch.',
  'orphaned-wrongprod-provenance': 'Missing corpus exits 2 before the scan.',
  'counted-review-integrity': 'Missing corpus exits 2 before the scan.',
  'flagged-in-window': 'Same counted-review-integrity CLI with --flagged.',
  'parked-review-text': 'Missing or empty corpus exits 2 before the scan.',
  'orphan-review-folders': 'Missing corpus exits 2 in the CLI catch.',
};

test('BRO-7193: every AUDITS review-texts reader uses the corpus guard or has an explicit exemption', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const sources = new Map(AUDITS.map(a => [a.name,
    fs.readFileSync(path.resolve(import.meta.dirname, '../../scripts', a.script), 'utf8')]));
  const readers = AUDITS.filter(a => /review-texts|reviewTextsDir|REVIEW_TEXTS_DIR/.test(sources.get(a.name)));
  const unguarded = readers.filter(a => !/corpus-scan-guard/.test(sources.get(a.name)) &&
    !ACCEPTED_CUSTOM_CORPUS_GUARDS[a.name]).map(a => a.name);
  assert.deepEqual(unguarded, [], 'Adopt corpus-scan-guard and register its crash code, or document an exemption.');
  for (const [name, reason] of Object.entries(ACCEPTED_CUSTOM_CORPUS_GUARDS)) {
    const audit = readers.find(a => a.name === name);
    assert.ok(audit, `${name}: stale corpus-guard exemption`);
    assert.ok(reason.length > 20, `${name}: explain the custom policy`);
    assert.doesNotMatch(sources.get(name), /corpus-scan-guard/, `${name}: remove the exemption after adopting the guard`);
    if (!name.startsWith('backfill-')) assert.ok(audit.crashCodes.length > 0, `${name}: register the custom crash code`);
  }
});

describe('BRO-10343: live-data tests never run newer code against older data', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const yaml = require('js-yaml');
  const root = path.resolve(import.meta.dirname, '../..');
  const { steps } = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/check-corpus-drift.yml'), 'utf8')).jobs.drift;
  const live = steps.findIndex((s) => s.id === 'livedata');
  const CHECKOUTS = ['checkout-aggregator-archive', 'checkout-core-data', 'checkout-review-texts'];
  const actionName = (s) => (/^\.\/\.github\/actions\/([\w-]+)/.exec(s.uses || '') || [])[1];
  // A local composite action can push (and so rebase) too: read its shell as well.
  const shellOf = (s) => {
    const name = actionName(s);
    if (!name) return s.run || '';
    const action = yaml.load(fs.readFileSync(path.join(root, '.github/actions', name, 'action.yml'), 'utf8'));
    return (action.runs.steps || []).map((a) => a.run || '').join('\n');
  };
  const pullsCode = (s) => /push-with-retry\.sh|git (pull|rebase|merge|reset)\b/.test(shellOf(s).replace(/^\s*#.*$/gm, '')) || /^actions\/checkout@/.test(s.uses || '');
  const prune = steps.findIndex((s) => /^Prune stale audit baselines/.test(s.name || ''));
  const refresh = steps.slice(prune - 3, prune);

  test('the three private checkouts run directly before the baseline prune, which precedes the tests', () => {
    assert.ok(prune > 3 && live > prune, 'prune or live-data step not found');
    for (const s of refresh) assert.ok(steps[prune].if.includes(`steps.${s.id}.outcome == 'success'`), s.name);
    assert.deepEqual(refresh.map((s) => actionName(s) || s.name).sort(), CHECKOUTS);
  });

  test('code is pulled earlier in the job, and only the prune between the refresh and the live-data step', () => {
    assert.ok(steps.slice(1, prune - 3).some(pullsCode), 'the detector no longer sees the heal pushes');
    const between = [...refresh, ...steps.slice(prune + 1, live + 1)];
    assert.deepEqual(between.filter(pullsCode).map((s) => s.name), []);
  });

  test('the old archive copy is cleared first, so a page deleted upstream does not survive', () => {
    assert.match(steps[prune - 4].run || '', /^rm -rf data\/aggregator-archive$/m);
  });

  test('a failed refresh skips the live-data step, and a skip fails the job', () => {
    for (const s of refresh) {
      assert.ok(s.id && steps[live].if.includes(`steps.${s.id}.outcome == 'success'`), s.name);
      assert.ok(!s['continue-on-error'], s.name);
      assert.match(s.if || '', /!cancelled\(\)/, 'an earlier audit failure must not skip the refresh');
    }
    const verdict = steps.find((s) => /^Fail on NEW live-data failures/.test(s.name || ''));
    assert.match(verdict.run, /if \[ "\$OUTCOME" != failure \]; then[\s\S]*?exit 1/);
  });

  test('no private-data push runs after the refresh (it reset the push snapshots)', () => {
    const late = steps.slice(prune).map(actionName).filter((n) => /^push-(core-data|review-texts|aggregator-archive)$/.test(n || ''));
    assert.deepEqual(late, []);
  });
});
