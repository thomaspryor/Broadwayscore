#!/usr/bin/env node
/**
 * Show Takes generator (BRO-9266): "What critics loved / Common gripes / Where
 * critics split" for the Critic Scorecard card, and "What audiences loved /
 * Common gripes" for the Audience Scorecard card.
 *
 * Owner scope (2026-12-13): open shows only, to see if readers use them.
 * A list is regenerated only when its input moved (critic: 3+ reviews added or
 * removed, any change after 14 days, or a credited review was hidden; audience: written reviews grew 15%+, or 28+ days old with
 * new ones), so a weekly run costs little after the first pass.
 *
 * Named batches normally force an update. Only the automatic poller can keep
 * exact matches less than a day old in CI. --reuse-identical is for explicit
 * offline trials. --force always wins.
 *
 * Reads review texts (broadway-review-texts checkout) and audience text
 * (core-data checkout audience-text/). Writes show-takes.json to the core-data
 * checkout in CI (push-core-data commits it; checkout-core-data copies it into
 * data/ for the build), or data/show-takes.json locally.
 *
 * Usage: node scripts/generate-show-takes.js [--shows=a,b] [--max=80] [--budget-min=16] [--force] [--observe-identical | --reuse-identical] [--dry-run]
 */
'use strict';
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter: keep it first (BRO-5043)
const fs = require('fs');
const path = require('path');
const { createHash } = require('node:crypto');
const T = require('./lib/show-takes');
const store = require('./lib/audience-text-store');
const { SHOW_TAKES_MODEL } = require('./lib/models');
const { oneShotCacheOptions } = require('./lib/research-cost');
const { hasHelpFlag } = require('./lib/cli-help');

const ROOT = path.join(__dirname, '..');
const CI_CHECKOUT = '/tmp/core-data-checkout';
const reviewRoots = [path.join(ROOT, 'data', 'review-texts'), '/tmp/review-texts-checkout', path.join(ROOT, '..', 'broadway-review-texts')]
  .filter(d => fs.existsSync(d));
const REVIEW_TEXTS = reviewRoots[0];
const GIT_DIR = path.join(CI_CHECKOUT, '.git');
const LOCAL_OUT = path.join(ROOT, 'data', 'show-takes.json');
const OUT = fs.existsSync(GIT_DIR) ? path.join(CI_CHECKOUT, 'show-takes.json') : LOCAL_OUT;
const CRITIC_MIN_REVIEWS = 8;
const sha256 = value => createHash('sha256').update(value).digest('hex');

// BRO-9968: classify one known invocation. This does not grant access.
// A renamed workflow, retry, extra flag or stale checkout regenerates as usual.
function automaticBatch(o, argv) {
  const e = process.env;
  const repo = 'thomaspryor/Broadwayscore', ref = 'refs/heads/main';
  return privateRun(o) && !o.force && !o.observe && !o.reuse &&
    argv.length === 3 && argv[0] === '--max=40' && argv[2] === '--reuse-automatic' &&
    o.shows?.length > 0 && argv[1] === '--shows=' + o.shows.join(',') &&
    o.shows.every(id => /^[a-z0-9][a-z0-9-]*$/.test(id)) &&
    e.AUTO_TAKES === 'true' && e.FORCE === 'false' && e.TAKES_AUTO_POLICY === 'fresh-v1' &&
    e.GITHUB_ACTIONS === 'true' && e.GITHUB_EVENT_NAME === 'workflow_dispatch' &&
    e.GITHUB_REPOSITORY === repo && e.GITHUB_REF === ref &&
    e.GITHUB_WORKFLOW_REF === repo + '/.github/workflows/update-critic-consensus.yml@' + ref &&
    e.GITHUB_ACTOR === 'github-actions[bot]' && e.GITHUB_TRIGGERING_ACTOR === e.GITHUB_ACTOR &&
    e.GITHUB_RUN_ATTEMPT === '1' && /^[1-9][0-9]*$/.test(e.GITHUB_RUN_ID);
}

function parseArgs(argv) {
  const o = { shows: null, max: 80, force: false, observe: false, reuse: false, dryRun: false, budgetMin: 16 };
  let automatic = false;
  for (const a of argv) {
    // Naming shows means "redo these now": a hand dispatch for one show should not be skipped as not due.
    if (a.startsWith('--shows=')) o.shows = a.slice(8).split(',').filter(Boolean);
    else if (a === '--reuse-identical') o.reuse = true;
    else if (a === '--reuse-automatic') automatic = true; // internal poller option only
    else if (a === '--observe-identical') o.observe = true;
    else if (a.startsWith('--max=')) o.max = parseInt(a.slice(6), 10);
    else if (a === '--force') o.force = true;
    else if (a.startsWith('--budget-min=')) o.budgetMin = Number(a.slice(13)) || o.budgetMin;
    else if (a === '--dry-run') o.dryRun = true;
  }
  // A named hand run and --force always regenerate. Never change scheduled due checks.
  o.automatic = automatic && automaticBatch(o, argv);
  o.measure = Boolean(o.shows?.length && !o.force && (o.observe || o.reuse || o.automatic));
  o.reuse = o.automatic || (o.measure && !automatic && o.reuse && !o.observe && process.env.GITHUB_ACTIONS !== 'true');
  o.policy = o.measure ? policyFingerprint() : null;
  return o;
}

// Hash the bytes of all executable list, policy and normalization inputs once
// per batch. A rule edit invalidates reuse even without a RULES_VERSION bump.
function policyFingerprint() {
  try {
    const files = [__filename, ...['show-takes', 'audience-text-store', 'title-match', 'url-slug', 'models']
      .map(name => require.resolve('./lib/' + name))];
    const versions = [process.versions.node, process.versions.icu,
      ...files.map(file => sha256(fs.readFileSync(file)))];
    return sha256(JSON.stringify(versions));
  } catch {
    console.warn('::warning::Show Takes comparison unavailable. Regenerating as usual.');
    return null;
  }
}

function readJson(p, fallback) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } }

function outputPath() {
  if (OUT !== LOCAL_OUT && (!fs.lstatSync(CI_CHECKOUT).isDirectory() || !fs.lstatSync(GIT_DIR).isDirectory())) {
    throw new Error('Invalid private checkout');
  }
  // A local symlink may point to another checkout's generated list,
  // never to a source review or a different data file.
  const dest = OUT === LOCAL_OUT && fs.lstatSync(OUT, { throwIfNoEntry: false })?.isSymbolicLink()
    ? fs.realpathSync(OUT) : OUT;
  if (path.basename(dest) !== 'show-takes.json') throw new Error('Unexpected list destination');
  checkOutputDir(path.dirname(dest));
  return dest;
}

function checkOutputDir(folder) {
  const canonical = fs.realpathSync(folder);
  for (const root of reviewRoots) {
    const rel = path.relative(fs.realpathSync(root), canonical);
    if (rel !== '..' && !rel.startsWith('..' + path.sep)) throw new Error('Refusing to write in review storage');
  }
  return canonical;
}

function requireRegular(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('Unexpected Show Takes file type');
  return stat;
}

// A killed process must not leave a half-written file for push-core-data's
// git add -A. Stage inside .git on the same device, then rename in one step.
function saveFile(file, contents) {
  if (file !== outputPath() && !(privateRun() && file === reportFile())) {
    throw new Error('Unexpected Show Takes destination');
  }
  const parent = checkOutputDir(path.dirname(file));
  const stage = OUT === LOCAL_OUT ? parent : checkOutputDir(GIT_DIR);
  if (fs.statSync(parent).dev !== fs.statSync(stage).dev) throw new Error('Unsafe Show Takes staging path');
  const stagingDir = fs.mkdtempSync(path.join(stage, '.takes-'));
  try {
    const tmp = path.join(stagingDir, 'new');
    fs.writeFileSync(tmp, contents, { flag: 'wx', mode: 0o600, flush: true });
    if (checkOutputDir(path.dirname(file)) !== parent) throw new Error('Show Takes parent changed');
    requireRegular(file);
    fs.renameSync(tmp, file);
    if (requireRegular(file)?.size !== Buffer.byteLength(contents)) throw new Error('Show Takes replacement failed');
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

function loadLists(file) {
  if (!requireRegular(file)) return null;
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!T.validLists(saved)) throw new Error('Refusing to overwrite malformed Show Takes');
  return saved;
}

function outletName(r, registry) {
  return [r.outlet, registry[r.outletId]?.displayName, r.outletId]
    .find(v => typeof v === 'string' && v.trim()) || 'Unknown';
}

function criticItems(showId, registry, audit) {
  if (!REVIEW_TEXTS) return [];
  const criticSourceDir = path.join(REVIEW_TEXTS, showId);
  if (!fs.existsSync(criticSourceDir)) return [];
  return fs.readdirSync(criticSourceDir).filter(f => f.endsWith('.json')).sort()
    .map(f => {
      const r = readJson(path.join(criticSourceDir, f), null);
      if (audit && (!r || Array.isArray(r) || typeof r !== 'object')) audit.valid = false;
      return { f, r };
    })
    .filter(({ r }) => r && r.fullText && !r.wrongProduction && !r.wrongShow && !r.isRoundupArticle)
    .map(({ f, r }) => {
      if (audit && r.showId !== showId) audit.valid = false;
      const outlet = outletName(r, registry);
      if (audit && (outlet === 'Unknown' || typeof r.fullText !== 'string')) audit.valid = false;
      return { key: f, outlet, head: `(${outlet})`, text: String(r.fullText).replace(/\s+/g, ' ').slice(0, 1500),
        ...(audit ? { sourceRecord: sha256(JSON.stringify(r)) } : {}) };
    })
    // One review per outlet, so a duplicate file can't count twice toward a point.
    .filter((x, i, all) => all.findIndex(y => y.outlet === x.outlet) === i);
}

function audienceItems(showId, dir, audit) {
  const by = {}, refs = {};
  for (const s of T.AUDIENCE_SOURCES) {
    const doc = store.readShowText(dir, s, showId);
    if (audit && (doc ? (doc.showId !== showId || doc.source !== s || !Array.isArray(doc.reviews))
      : fs.existsSync(store.textFilePath(dir, s, showId)))) audit.valid = false;
    by[s] = Array.isArray(doc?.reviews) ? doc.reviews : [];
    refs[s] = doc?.sourceRef;
  }
  const total = Object.values(by).reduce((n, l) => n + l.filter(r => r && r.text).length, 0);
  const items = T.pickAudienceReviews(by).map(r => ({
    source: r.source, head: r.rating != null ? '(' + r.rating + ')' : '',
    text: r.text.replace(/\s+/g, ' ').slice(0, 400),
    ...(audit ? { id: r.id, sourceRef: refs[r.source],
      sourceRecord: sha256(JSON.stringify([r.date, r.rating, r.text])) } : {}),
  }));
  return { items, total };
}

const showNames = show => [...(show.cast || []), ...(show.creativeTeam || [])].map(p => p && p.name).filter(Boolean);

const usage = { calls: 0, completed: 0, failed: 0, retries: 0, metered: 0, inTok: 0, outTok: 0 };
const decisions = { critic: { matched: 0, skipped: 0, saved: 0 }, audience: { matched: 0, skipped: 0, saved: 0 } };
const pending = { critic: 0, audience: 0 };

// A private per-attempt checkpoint survives a job cancellation. Never use
// estimates of avoided work as paid requests. The workflow has a 20m limit.
const invokedAt = Date.now();
let requestDeadline = Infinity;
function remainingRequestMs() {
  const remaining = Math.min(180000, requestDeadline - Date.now());
  if (remaining <= 0) throw new Error('Show Takes budget spent');
  return remaining;
}

function privateRun(opts = {}) {
  return !opts.dryRun && path.dirname(OUT) === CI_CHECKOUT &&
    /^\d+$/.test(process.env.GITHUB_RUN_ID) && /^\d+$/.test(process.env.GITHUB_RUN_ATTEMPT);
}

// Re-derive the path from this attempt. Also covers an older dispatch
// checking out newer code on main. Never fall back to the public ledger.
function meterFile() {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  let dir = CI_CHECKOUT;
  for (const part of ['analytics', 'show-takes', new Date(invokedAt).toISOString().slice(0, 7)]) {
    dir = path.join(dir, part);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe meter directory');
  }
  const file = path.join(dir, run + '-' + attempt + '.jsonl');
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('Unsafe meter file');
  return file;
}

function reportFile() {
  return meterFile().replace(/\.jsonl$/, '.json');
}

function checkpoint(opts, made, failed, stop) {
  if (!privateRun(opts)) return;
  // The meter has its own natural-exit hook. Flush completed reads at
  // checkpoints as well so a hard timeout doesn't erase the whole run.
  try { require('./lib/gemini-usage-ledger').flush(); }
  catch { console.warn('::warning::Show Takes meter unavailable.'); }
  try { report(opts, made, failed, stop); }
  catch { console.warn('::warning::Show Takes usage checkpoint unavailable.'); }
}

async function callModel(model, prompt, effort = 'low', retry = false) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('OPENAI_API_KEY not set');
  const timeout = remainingRequestMs();
  if (retry) usage.retries++;
  usage.calls++;
  try {
    const result = await requestModel(key, model, prompt, effort, timeout);
    usage.completed++;
    return result;
  } catch (error) {
    usage.failed++;
    throw error;
  }
}

async function requestModel(key, model, prompt, effort, timeout) {
  const r = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, input: T.wellFormed(prompt), text: { format: { type: 'json_object' } }, reasoning: { effort }, ...oneShotCacheOptions(model) }),
    signal: AbortSignal.timeout(timeout),
  });
  const j = await r.json();
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (count(j?.usage?.input_tokens) && count(j?.usage?.output_tokens)) {
    usage.metered++;
    usage.inTok += j.usage.input_tokens;
    usage.outTok += j.usage.output_tokens;
  }
  const messages = Array.isArray(j?.output) ? j.output.filter(o => o?.type === 'message') : [];
  const content = messages[0]?.content;
  if (!r.ok || j?.error || j?.status !== 'completed' || messages.length !== 1 ||
      messages[0].status !== 'completed' || !Array.isArray(content) || !content.length ||
      content.some(c => c?.type !== 'output_text' || typeof c.text !== 'string' || !c.text.trim())) {
    throw new Error('No complete provider response');
  }
  const answer = JSON.parse(content.map(c => c.text).join(''));
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) throw new Error('Malformed Show Takes answer');
  return answer;
}

async function generate(kind, { title, good, items, names = [] }, measure) {
  const min = T.minSupport(kind, items.length);
  const prompt = T.buildPrompt({ kind, title, good, items, min });
  let answer, retried = false;
  try { answer = await callModel(SHOW_TAKES_MODEL, prompt); } catch {
    retried = true;
    answer = await callModel(SHOW_TAKES_MODEL, prompt, 'low', true);
  }
  let cleaned = false;
  let res = T.applyRules(answer, { kind, good, items, min, cap: false });
  if (res.loved.length + res.gripes.length + res.split.length) {
    try {
      const check = await callModel(SHOW_TAKES_MODEL, T.buildCleanupPrompt({ title, res, items }), 'medium');
      const next = T.applyCleanup(res, check, items);
      cleaned = measure && !retried && T.completeDraft(kind, answer, items.length) && T.completeCleanup(res, check);
      res = next;
    } catch {
      console.warn('  cleanup skipped'); // the rule-checked lines still stand
    }
  }
  const fix = p => T.restoreNameAccents(p, names);
  res = { ...res, loved: res.loved.map(r => ({ ...r, phrase: fix(r.phrase) })), gripes: res.gripes.map(r => ({ ...r, phrase: fix(r.phrase) })),
    split: res.split.map(t => ({ ...t, topic: fix(t.topic) })) };
  return { ...T.capLists(res, good), min, cleaned };
}

function listInput(show, good, items, policy, total) {
  // As before, leave the cast alone on a routine no-op or a dry run.
  let names;
  return { showId: show.id, title: show.title, good, items, policy, total,
    get names() { return names ??= showNames(show); } };
}

function needed(opts, kind, previous, input, current, now) {
  if (opts.force) return true;
  if (!opts.shows) return T.isDue(kind, previous, current, now);
  if (!opts.measure || !input.policy) return true;
  try {
    // Generating a critic list can take the audience list past its own
    // expiry. Compare each prior row at decision time, without restamping.
    const at = opts.automatic ? new Date() : now;
    if (opts.automatic) {
      const t = Date.parse(previous?.generatedAt);
      const age = at.getTime() - t;
      if (!(age >= 0 && age < 86400000) || new Date(t).toISOString() !== previous.generatedAt) return true;
    }
    if (!T.reusable(kind, input, SHOW_TAKES_MODEL, previous, at)) return true;
    // In observation mode a match still uses the provider.
    decisions[kind].matched++;
    if (!opts.reuse) return true;
    decisions[kind].skipped++;
    return false;
  } catch { return true; } // keep the existing per-list error handler
}

function stamp(kind, input, result, row) {
  if (!input.policy || !result.cleaned) return;
  const digest = T.reuseDigest(kind, input, SHOW_TAKES_MODEL, row);
  if (digest) {
    row.reuseDigest = digest;
    pending[kind]++; // count it as saved only after the file is replaced
  }
}

function report(opts, made, failed, stop) {
  // Attempts include failed calls. Never turn a missing provider usage field
  // into zero spend, or add an observational hit to actual savings.
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = process.env;
  const mode = opts.reuse ? 'reuse' : opts.measure ? 'observe' : 'regular';
  const data = { run, attempt, mode, complete: stop === 'finished', stop, model: SHOW_TAKES_MODEL, made, failed, decisions, usage,
    inFlight: usage.calls - usage.completed - usage.failed,
    unmeteredAttempts: usage.calls - usage.metered, recordedAt: new Date().toISOString() };
  const dir = path.dirname(meterFile());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.realpathSync(dir) !== dir) throw new Error('Unsafe Show Takes report path');
  saveFile(reportFile(), JSON.stringify(data) + '\n');
}

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/generate-show-takes.js [--shows=a,b] [--max=80] [--budget-min=16] [--force] [--observe-identical | --reuse-identical] [--dry-run]\nMakes loved / gripes / split lists for open shows (BRO-9266). Writes show-takes.json. --reuse-identical applies only to named lists. --force always wins.');
    return;
  }
  const opts = parseArgs(process.argv.slice(2));
  const shows = readJson(path.join(ROOT, 'data', 'shows.json'), null)?.shows;
  if (!T.validCatalog(shows)) throw new Error('Refusing to refresh without the shows catalog');
  const consensus = (readJson(path.join(ROOT, 'data', 'critic-consensus.json'), {}).shows) || {};
  const buzz = (readJson(path.join(ROOT, 'data', 'audience-buzz.json'), {}).shows) || {};
  const regRaw = readJson(path.join(ROOT, 'data', 'outlet-registry.json'), {});
  const registry = regRaw.outlets || regRaw;
  const textDir = store.resolveTextDir();
  const dest = outputPath();
  const saved = loadLists(dest);
  if (!saved && OUT !== LOCAL_OUT) opts.policy = null;
  const out = saved || (OUT !== LOCAL_OUT && loadLists(LOCAL_OUT)) || { _meta: {}, shows: {} };
  const now = new Date();

  const targets = shows.filter(s => s.status === 'open' && (!opts.shows || opts.shows.includes(s.id)));
  // Open shows only: drop lists for shows that closed so the page never shows a stale list.
  if (!opts.shows) for (const id of Object.keys(out.shows)) if (!targets.find(s => s.id === id)) delete out.shows[id];

  let made = 0, failed = 0, lastSave = 0, invalidated = false, stop = 'finished';
  function saveLists() {
    if (!T.validLists(out)) throw new Error('Invalid Show Takes output');
    try { saveFile(dest, JSON.stringify(out, null, 1) + '\n'); }
    catch (error) {
      checkpoint(opts, made, failed, 'save_failed');
      throw error;
    }
    for (const kind of Object.keys(pending)) {
      decisions[kind].saved += pending[kind];
      pending[kind] = 0;
    }
    lastSave = made;
  }
  const startedAt = Date.now();
  const interrupted = () => {
    checkpoint(opts, made, failed, 'terminated');
    process.exit(143);
  };
  if (privateRun(opts)) {
    process.env.GEMINI_USAGE_LEDGER_PATH = meterFile();
    requestDeadline = invokedAt + 19 * 60000;
    process.once('SIGTERM', interrupted);
    checkpoint(opts, made, failed, 'running');
  }
  for (const show of targets) {
    if (Date.now() >= requestDeadline) { stop = 'deadline'; break; }
    if (made >= opts.max) { stop = 'max'; break; }
    // The CI step is killed at 20 min (timeout 1200), which loses lists since the last
    // checkpoint and marks the job failed (Dec 15: the clarity pass made lists slower).
    // Stop starting new shows once the budget is spent and save cleanly instead.
    if ((Date.now() - startedAt) / 60000 >= opts.budgetMin) { stop = 'budget'; break; }
    const entry = out.shows[show.id] || {};

    const critic = opts.policy && { valid: Number.isFinite(consensus[show.id]?.meanScore) };
    const crit = criticItems(show.id, registry, critic);
    const critKey = crit.map(i => i.key).join('|');
    if (crit.length >= CRITIC_MIN_REVIEWS) {
      const meanScore = consensus[show.id] && consensus[show.id].meanScore;
      const good = (meanScore != null ? meanScore : 0) >= 70;
      const input = listInput(show, good, crit, critic?.valid ? opts.policy : null);
      if (needed(opts, 'critic', entry.critic, input, { count: crit.length, key: critKey, outlets: crit.map(i => i.outlet) }, now)) {
        if (opts.dryRun) console.log(`critic   ${show.id}: ${crit.length} reviews`);
        if (!opts.dryRun) {
          try {
            const res = await generate('critic', input, opts.measure);
            const outlets = a => a.map(i => crit[i].outlet);
            const critic = {
              loved: res.loved.map(x => ({ phrase: x.phrase, outlets: outlets(x.who) })),
              gripes: res.gripes.map(x => ({ phrase: x.phrase, outlets: outlets(x.who) })),
              split: res.split.map(t => ({ topic: t.topic, praised: outlets(t.praised), panned: outlets(t.panned) })),
              reviewCount: crit.length, minSupport: res.min, good, model: SHOW_TAKES_MODEL, rulesVersion: T.RULES_VERSION, generatedAt: now.toISOString(), inputKey: critKey,
            };
            if (!T.validLists({ shows: { [show.id]: { critic } } })) throw new Error('Invalid critic list');
            stamp('critic', input, res, critic);
            entry.critic = critic;
            made++;
            if (res.dropped.length) console.log('  dropped points: ' + res.dropped.length);
          } catch {
            failed++;
            if (entry.critic?.reuseDigest) {
              delete entry.critic.reuseDigest;
              invalidated = true;
            }
            console.error('  FAILED critic generation');
          }
        }
      }
    } else if (crit.length && entry.critic && T.creditsGone(entry.critic, crit.map(i => i.outlet))) {
      // Too few reviews left to redo the list, and it credits one that was hidden.
      console.log(`critic   ${show.id}: list dropped, ${crit.length} reviews left`);
      delete entry.critic;
      invalidated = true;
    }

    const audience = opts.policy && { valid: Number.isFinite(buzz[show.id]?.combinedScore) };
    const { items: aud, total: audTotal } = textDir ? audienceItems(show.id, textDir, audience) : { items: [], total: 0 };
    const b = buzz[show.id];
    if (T.audienceEligible(aud.length) && b && b.combinedScore != null) {
      const good = b.combinedScore >= 70;
      const input = listInput(show, good, aud, audience?.valid ? opts.policy : null, audTotal);
      if (needed(opts, 'audience', entry.audience, input, { count: audTotal }, now)) {
        if (opts.dryRun) console.log(`audience ${show.id}: ${aud.length} reviews`);
        if (!opts.dryRun) {
          try {
            const res = await generate('audience', input, opts.measure);
            const audience = {
              loved: res.loved.map(x => ({ phrase: x.phrase, count: x.support })),
              gripes: res.gripes.map(x => ({ phrase: x.phrase, count: x.support })),
              reviewCount: aud.length, totalReviews: audTotal, minSupport: res.min, good, model: SHOW_TAKES_MODEL, rulesVersion: T.RULES_VERSION, generatedAt: now.toISOString(),
            };
            if (!T.validLists({ shows: { [show.id]: { audience } } })) throw new Error('Invalid audience list');
            stamp('audience', input, res, audience);
            entry.audience = audience;
            made++;
          } catch {
            failed++;
            if (entry.audience?.reuseDigest) {
              delete entry.audience.reuseDigest;
              invalidated = true;
            }
            console.error('  FAILED audience generation');
          }
        }
      }
    }

    if (entry.critic || entry.audience) out.shows[show.id] = entry;
    else delete out.shows[show.id];
    if (!opts.dryRun && made >= lastSave + 10) {
      saveLists();
      checkpoint(opts, made, failed, 'running');
    }
  }
  out._meta = { ...out._meta, description: 'Loved / gripes / split lists per open show (BRO-9266). Written by scripts/generate-show-takes.js.', lastGenerated: now.toISOString(), model: SHOW_TAKES_MODEL };
  const unchanged = opts.reuse && !made && !invalidated;
  if (!opts.dryRun && !unchanged) saveLists();
  if (Date.now() >= requestDeadline) stop = 'deadline';
  if (stop !== 'finished') console.log('Reached the list or time budget. Remaining shows wait for the next run.');
  checkpoint(opts, made, failed, stop);
  process.removeListener('SIGTERM', interrupted);
  if (process.env.GITHUB_ACTIONS !== 'true') {
    console.log('Usage: ' + usage.calls + ' attempts, ' + usage.metered + ' with token counts (' + SHOW_TAKES_MODEL + ').');
  }
  console.log(`Done: ${made} lists made, ${failed} failed (lists whose reviews haven't moved are kept as they are). Wrote ${opts.dryRun ? '(dry run, nothing)' : unchanged ? '(unchanged, nothing)' : OUT}`);
  if (failed && !made) process.exitCode = 1;
}

if (require.main === module) main().catch(() => { console.error('Show Takes run failed'); process.exitCode = 1; });
module.exports = { criticItems, audienceItems };
