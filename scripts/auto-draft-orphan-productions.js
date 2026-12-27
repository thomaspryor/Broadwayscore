#!/usr/bin/env node
/**
 * BRO-9657: draft the missing production when the orphan-production gate fails.
 *
 * Runs the existing gate (scripts/cluster-orphan-productions.js --gate --json). For each new or grown cluster of
 * 3+ wrongProduction reviews of a production missing from shows.json that the ledger
 * (data/audit/orphan-production-parked-clusters.json) has not settled:
 *   1. draft a spec: a return engagement of the same-title host whose venue the reviews name, else the Playbill page
 *      validate-show-venue.js finds for a skeleton (rules: scripts/lib/orphan-auto-draft.js);
 *   2. validate the draft with validate-show-venue.js (validateOne, the Playbill cross-check);
 *   3. match -> write data/orphan-production-specs/auto-<id>.json, scripts/apply-orphan-production.js --add
 *      (provisional: true), validate-data.js, then --rehome; anything else -> held, settled by model vote
 *      (Claude/OpenAI/Gemini), never a person. Status c / parked-no-source absorbs the key in the gate baseline.
 *
 * Usage:
 *   node scripts/auto-draft-orphan-productions.js                # dry run: adds to a scratch copy of shows.json,
 *                                                                # rehome --dry-run, no ledger/baseline/vote writes
 *   node scripts/auto-draft-orphan-productions.js --vote         # dry run that also asks the models (costs cents)
 *   node scripts/auto-draft-orphan-productions.js --apply        # write shows.json (SHOWS_FILE), review-texts,
 *                                                                # ledger, baseline, spec; votes on held drafts
 *   --keys=TITLEKEY|MARKET[,..]  dry run only: draft these clusters as if failing, ledger ignored (trying past cases)
 *   --limit=N (clusters per run, default 3)  --max-usd=N (vote spend cap, default 0.3)
 *   --time-budget-sec=N (default 360): no new cluster or retry starts after N seconds
 *   --demote-unpushed: workflow fallback when review-texts failed to push (this run's adds -> held + specPath)
 * Kill switch: ORPHAN_AUTO_DRAFT_DISABLED=true. Exit 0 always except a crash (2): a monitor step, never a red job.
 * Wired into .github/workflows/check-corpus-drift.yml (daily cron), before the drift monitor runs the gate.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const D = require('./lib/orphan-auto-draft');
const L = require('./lib/orphan-production-clusters');
const { resolveReviewTextsDir } = require('./lib/review-texts-dir');
const { sanitizeVenueForWrite } = require('./lib/venue-classification');

const ARGV = process.argv.slice(2);
if (ARGV.includes('--help') || ARGV.includes('-h')) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); process.exit(0); }
const APPLY = ARGV.includes('--apply');
const VOTE = APPLY || ARGV.includes('--vote');
const num = (n, d) => { const a = ARGV.find((x) => x.startsWith(`${n}=`)); return a ? +a.split('=')[1] : d; };
const LIMIT = num('--limit', 3);
const MAX_USD = num('--max-usd', 0.3);
// Stop starting new work after this many seconds, so the step's hard timeout never kills a validate-data mid-run.
const TIME_BUDGET_MS = num('--time-budget-sec', 360) * 1000;
const overBudget = () => Date.now() - NOW > TIME_BUDGET_MS;
// --keys=k1,k2 (dry run only): treat these title|market keys as failing and ignore the ledger, to try past clusters.
const KEYS_ARG = ARGV.find((x) => x.startsWith('--keys='));
const KEYS = KEYS_ARG ? KEYS_ARG.slice(7).split(',').filter(Boolean) : null;
if (KEYS && APPLY) { console.error('--keys is for dry runs only'); process.exit(2); }
const ROOT = path.join(__dirname, '..');
const SHOWS_FILE = path.resolve(process.env.SHOWS_FILE || path.join(ROOT, 'data', 'shows.json'));
const LEDGER = path.join(ROOT, 'data', 'audit', 'orphan-production-parked-clusters.json');
const BASELINE = path.join(ROOT, 'data', 'audit', 'orphan-production-clusters-baseline.json');
const SPEC_DIR = path.join(ROOT, 'data', 'orphan-production-specs');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'orphan-auto-draft-'));
const NOW = Date.now();
const DISCOVERY = 'orphan-auto-draft-bro-9657';

const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const writeJson = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2) + '\n');
const node = (args, env = {}) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 64 << 20 });

function runGate(forced) {
  const out = path.join(SCRATCH, 'gate.json');
  const r = node([path.join(__dirname, 'cluster-orphan-productions.js'), '--gate', '--json', out], { SHOWS_FILE });
  process.stdout.write(r.stdout || '');
  if (r.status === 0 && !forced) return null;
  if ((r.status !== 1 && !(forced && r.status === 0)) || !fs.existsSync(out)) { console.log(`gate could not run (exit ${r.status}): ${(r.stderr || '').trim().slice(-300)}`); return null; }
  return readJson(out, null);
}

function loadEvidence(dir, p) {
  return p.reviews.map(({ hostId, file }) => {
    const j = readJson(path.join(dir, hostId, file), {});
    const ms = L.reviewDateMs(j);
    // text: headline + the first ~800 chars of the review's own words (venue evidence comes from here and the outlet,
    // never the URL; CLAUDE.md 3). url is kept only to show the voting models which review is which.
    const body = String(j.fullText || j.excerpt || '').slice(0, 800);
    return { hostId, url: j.url || null, outlet: j.outlet || j.outletId || null, date: ms ? new Date(ms).toISOString().slice(0, 10) : null, text: `${j.headline || j.title || ''} ${body}` };
  });
}

const SENTINEL = path.join(process.env.RUNNER_TEMP || os.tmpdir(), '.skip-push-core-data');

/**
 * validate-data.js on the data as it is now -> {errs, crashed}. Clears the push-refusal sentinel it leaves if this
 * check created it. BRO-9723: errors already present are not a draft's fault, so callers compare sets, not exit codes.
 */
function validateDataRun() {
  const before = fs.existsSync(SENTINEL);
  const v = node([path.join(__dirname, 'validate-data.js')]);
  const run = D.validateRun(v.status, `${v.stdout || ''}\n${v.stderr || ''}`);
  if (v.status !== 0) D.clearOwnSentinel(SENTINEL, before);
  return run;
}

/** Errors validate-data already reported before this run's first add (refreshed after each clean add). */
let knownErrs = null;

/** Review files already moved onto the new show by an earlier try (reroutedFrom set): a retry that moves 0 is done. */
function alreadyHomed(dir, id) {
  try {
    return fs.readdirSync(path.join(dir, id)).filter((f) => f.endsWith('.json') && readJson(path.join(dir, id, f), {}).reroutedFrom).length;
  } catch { return 0; }
}

/** Spec file path for a draft (repo dir on --apply, scratch in a dry run). */
const specPathFor = (id) => (APPLY ? path.join(SPEC_DIR, `auto-${id}.json`) : path.join(SCRATCH, `auto-${id}.json`));

/**
 * Add the spec to SHOWS_FILE (or a scratch copy in a dry run), check it, then rehome. Returns {ok, note}.
 * Idempotent: apply --add skips an id that already exists, so a retry after a crash or a failed rehome finishes it.
 */
function addAndRehome(spec) {
  const specPath = specPathFor(spec.id);
  writeJson(specPath, [spec]);
  const target = APPLY ? SHOWS_FILE : path.join(SCRATCH, 'shows.json');
  if (!APPLY && !fs.existsSync(target)) fs.copyFileSync(SHOWS_FILE, target);
  const backup = path.join(SCRATCH, `shows.before-${spec.id}.json`);
  fs.copyFileSync(target, backup);
  const apply = path.join(__dirname, 'apply-orphan-production.js');
  const add = node([apply, specPath, '--add'], { SHOWS_FILE: target });
  process.stdout.write(add.stdout || ''); process.stderr.write(add.stderr || '');
  // A refused or undone add leaves no spec behind, so a rejected spec is never committed.
  const dropSpec = () => { try { fs.unlinkSync(specPath); } catch { /* already gone */ } };
  if (add.status !== 0) { dropSpec(); return { ok: false, note: `apply --add refused (exit ${add.status})` }; }
  if (APPLY) {
    // Same check every bot runs before push-core-data, but only errors the add introduces count (BRO-9723: an
    // unrelated pre-existing error must not block a clean draft): undo the add if it brought a NEW error.
    const run = validateDataRun();
    const verdict = D.draftVerdict(run, knownErrs, spec.id);
    if (verdict.undo) {
      fs.copyFileSync(backup, target); dropSpec();
      const errs = verdict.errors.slice(0, 3).join(' | ').slice(0, 300);
      console.log(`::warning::orphan auto-draft: draft added new validate-data error(s); add undone: ${errs}`);
      return { ok: false, note: `validate-data failed after add, add undone: ${errs}` };
    }
    knownErrs = run.errs; // clean add: whatever is still reported is pre-existing
  }
  const re = node([apply, specPath, '--rehome', ...(APPLY ? [] : ['--dry-run'])], { SHOWS_FILE: target });
  process.stdout.write(re.stdout || ''); process.stderr.write(re.stderr || '');
  return D.rehomeOutcome(re.status, re.stdout, { alreadyHomed: APPLY ? alreadyHomed(resolveReviewTextsDir(), spec.id) : 0 });
}

async function vote(cluster, draft, evidence, host) {
  if (!VOTE) return null;
  const { buildVoters, castVote } = require('./lib/model-vote');
  const { voters } = buildVoters({ maxUsd: MAX_USD });
  if (voters.length < 2) { console.log('  vote skipped: fewer than 2 model keys'); return null; }
  const votes = await castVote(voters, D.buildVotePrompt(cluster, draft, evidence, host), D.parseVote);
  console.log(`  votes: ${votes.map((v) => `${v.model}=${v.verdict || `err(${v.error || '?'})`}`).join(' ')}`);
  return votes;
}

/**
 * --demote-unpushed (workflow, after shows.json pushed but review-texts did not): demote this run's a-auto-drafted
 * rows (vs the committed ledger at HEAD) to held + specPath so the next run finishes the rehome.
 */
function demoteUnpushed() {
  const ledger = readJson(LEDGER, { clusters: [] });
  const g = spawnSync('git', ['show', `HEAD:${path.relative(ROOT, LEDGER)}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
  let before = [];
  try { before = JSON.parse(g.stdout).clusters || []; } catch { before = []; }
  const ids = D.demoteUnpushedAdds(ledger.clusters || [], before, (id) => path.relative(ROOT, path.join(SPEC_DIR, `auto-${id}.json`)));
  writeJson(LEDGER, ledger);
  console.log(`demoted ${ids.length} unpushed add(s) to held: ${ids.join(', ') || 'none'}`);
}

async function main() {
  if (ARGV.includes('--demote-unpushed')) { demoteUnpushed(); return; }
  if (process.env.ORPHAN_AUTO_DRAFT_DISABLED === 'true') { console.log('ORPHAN_AUTO_DRAFT_DISABLED=true: skipped'); return; }
  const ledger = readJson(LEDGER, { clusters: [] });
  const rows = ledger.clusters || [];
  let baseline = readJson(BASELINE, null);
  // Written after every cluster, so a crash or the step timeout never loses a decision (or repeats a paid add).
  const save = () => { if (APPLY) { writeJson(LEDGER, { ...ledger, clusters: rows }); if (baseline) writeJson(BASELINE, baseline); } };
  const gate = runGate(!!KEYS);
  if (gate && KEYS) gate.failures = KEYS;
  const unfinished = D.unfinishedAdds(rows);
  const pending = gate && gate.failures && gate.failures.length ? D.pendingClusters(gate.proposals, gate.failures, KEYS ? [] : rows, NOW).slice(0, LIMIT) : [];
  console.log(`auto-draft: ${gate && gate.failures ? gate.failures.length : 0} failing key(s), ${pending.length} to draft, ${unfinished.length} unfinished add(s) to retry`);
  if (!pending.length && !unfinished.length) return;
  // Snapshot validate-data's existing errors (BRO-9723): the run proceeds with them, and an add is undone only if it
  // introduces an error outside this set.
  if (APPLY) {
    const snap = validateDataRun();
    if (snap.crashed) { console.log(`::warning::orphan auto-draft: validate-data crashed (exit ${snap.status}) before any add; skipping this run`); return; }
    knownErrs = snap.errs;
    if (knownErrs.length) console.log(`::warning::orphan auto-draft: ${knownErrs.length} pre-existing validate-data error(s), not blocking: ${knownErrs[0].slice(0, 200)}`);
  }
  // An add that started but whose rehome never finished: the gate no longer fails on it (the entry covers its dates),
  // so finish it from the saved spec first.
  for (const r of unfinished) {
    if (overBudget()) { console.log('time budget reached: remaining retries wait for the next run'); return; }
    const spec = readJson(path.join(ROOT, r.specPath), [])[0];
    if (!spec) { console.log(`retry ${r.proposedId}: spec ${r.specPath} missing (crash before the add wrote it, so shows.json was never touched): dropping specPath so the cluster can be re-drafted`); delete r.specPath; save(); continue; }
    const res = addAndRehome(spec);
    console.log(`retry ${spec.id}: ${res.ok ? 'finished' : 'still unfinished'}; ${res.note}`);
    if (res.ok) { r.status = 'a-auto-drafted'; delete r.specPath; r.reason += `; finished on retry: ${res.note}`; save(); }
  }
  if (!pending.length) return;
  const { validateOne } = require('./validate-show-venue');
  const { cleanup } = require('./lib/scraper');
  const rawShows = readJson(SHOWS_FILE, []);
  const shows = Array.isArray(rawShows) ? rawShows : rawShows.shows;
  const byId = new Map(shows.map((s) => [s.id, s]));
  const existingIds = new Set(shows.map((s) => s.id));
  const dir = resolveReviewTextsDir();
  const log = (m) => console.log(m);
  try {
    for (const p of pending) {
      if (overBudget()) { console.log('time budget reached: remaining clusters wait for the next run'); break; }
      const cluster = { title: p.title, market: p.market, firstMs: p.firstMs, lastMs: p.lastMs };
      const evidence = loadEvidence(dir, p);
      const hosts = Object.keys(p.hosts).map((id) => byId.get(id)).filter(Boolean);
      console.log(`\n== ${p.key} (${p.reviewCount} reviews ${p.estimatedOpeningNoLaterThan}..${p.lastReviewDate}, hosts ${Object.keys(p.hosts).join(',')})`);
      let draft = D.returnEngagementDraft(cluster, hosts, evidence, existingIds, NOW);
      let refuse = null;
      if (!draft) {
        // No host venue named: let validate-show-venue.js find the Playbill page for a skeleton of the proposal.
        const cat = p.market === 'west-end' ? 'off-west-end' : 'off-broadway';
        const skeleton = { id: p.proposedId, title: p.title, venue: sanitizeVenueForWrite(''), category: cat, market: p.market, openingDate: p.estimatedOpeningNoLaterThan, provisional: true, discoverySource: DISCOVERY };
        const sk = await validateOne(skeleton, log);
        const pd = D.playbillDraft(cluster, sk, existingIds, NOW);
        if (pd.refuse) refuse = pd.refuse; else draft = pd;
      }
      let validation = null;
      if (draft) {
        draft.spec.discoverySource = DISCOVERY;
        console.log(`  draft (${draft.kind}): ${draft.spec.id} at ${draft.spec.venue}, ${draft.spec.openingDate}..${draft.spec.closingDate || 'open'}; ${draft.why}`);
        validation = await validateOne({ ...draft.spec, provisional: true }, log);
        console.log(`  validate-show-venue: ${validation.result}`);
      } else console.log(`  no draft: ${refuse}`);
      const prior = D.rowsFor(p, rows).find((r) => r.status === D.HELD_STATUS) || {};
      let decision = draft && D.validationDecision(validation) === 'add' ? { outcome: 'add', tries: prior.tries || 0, by: 'validate-show-venue match' } : null;
      if (!decision) {
        const votes = await vote(cluster, draft, evidence, hosts[0]);
        decision = votes ? { ...D.settleHeld(prior, votes, { canAdd: D.voteCanAdd(draft, validation), now: NOW }), by: 'model vote', votes: votes.map((v) => ({ model: v.model, verdict: v.verdict })) }
          : { outcome: 'held', tries: prior.tries || 0, by: 'no vote this run' };
      }
      let note = '';
      let addUnfinished = false;
      if (decision.outcome === 'add') {
        // Record the add as started BEFORE writing shows.json: a crash after the add is then finished by the retry
        // pass from the saved spec instead of minting a second (-2) entry on the next run.
        const specRel = path.relative(ROOT, specPathFor(draft.spec.id));
        D.upsertHeldRow(rows, D.addStartedRow(p, draft.spec.id, specRel, NOW));
        save();
        const r = addAndRehome(draft.spec);
        note = r.note;
        if (r.ok) existingIds.add(draft.spec.id);
        else if (r.added) { addUnfinished = true; existingIds.add(draft.spec.id); decision = { ...decision, outcome: 'held' }; }
        else decision = { ...decision, outcome: 'held', nextTryAfter: new Date(NOW + D.VOTE_RETRY_DAYS * 864e5).toISOString() };
      }
      console.log(`  outcome: ${decision.outcome} (${decision.by})${note ? `; ${note}` : ''}`);
      const status = { add: 'a-auto-drafted', c: 'c', 'parked-no-source': 'parked-no-source', held: D.HELD_STATUS }[decision.outcome];
      const row = {
        proposedId: draft ? draft.spec.id : p.proposedId, clusterId: p.id, clusterKey: p.key, market: p.market, reviews: p.reviewCount,
        hosts: Object.keys(p.hosts), status,
        reason: `BRO-9657 auto-draft: ${draft ? `${draft.kind} draft (${draft.why}); validate-show-venue ${validation && validation.result}` : `no draft (${refuse})`}; decided by ${decision.by}${note ? `; ${note}` : ''}`,
        tries: decision.tries, ...(addUnfinished ? { specPath: path.relative(ROOT, specPathFor(draft.spec.id)) } : {}), ...(decision.nextTryAfter ? { nextTryAfter: decision.nextTryAfter } : {}),
        ...(decision.votes ? { votes: decision.votes } : {}), decidedAt: new Date(NOW).toISOString(),
      };
      D.upsertHeldRow(rows, row); // the finished row replaces the held (or add-started) row
      // Absorb the key only once every gated cluster under it is settled, at the total the gate will still count.
      const keyTotal = D.baselineTotalForKey(gate.proposals, p.key, rows);
      if (baseline && keyTotal) baseline = { ...baseline, clusters: D.absorbBaselineKey(baseline.clusters || {}, p.key, keyTotal) };
      save();
    }
  } finally {
    try { await cleanup(); } catch { /* best-effort */ }
  }
  if (!APPLY) console.log('\nDRY RUN: no ledger, baseline, spec or data written (add ran on a scratch copy of shows.json)');
}

main().then(() => process.exit(0)).catch((e) => { console.error('auto-draft crashed:', e.stack || e.message); process.exit(2); });
