#!/usr/bin/env node
/**
 * BRO-10035: move listed review files onto the run they review (rules: scripts/lib/listed-rehome.js).
 *
 *   node scripts/rehome-listed-reviews.js SPEC.json                      # dry run
 *   node scripts/rehome-listed-reviews.js SPEC.json --apply --expect=N   # move; N = files the dry run would move
 *
 * SPEC.json: {"<target show id>": ["<host show id>/<file>.json", ...], ...}, under data/orphan-production-specs/.
 * Every target must already be in shows.json (put the add-show actions earlier in the same plan). A listed file that
 * is already on its target counts as done, so a re-run is safe. Exits 1, writing nothing, when the count is not
 * --expect. Runs in execute-approved-fix.js; a failed validation there undoes these moves (rollbackReviewTexts).
 */
const fs = require('fs');
const path = require('path');
const { resolveReviewTextsDir } = require('./lib/review-texts-dir');
const { listShowDirs } = require('./lib/list-show-dirs');
const { urlKey, heldAsOtherProduction } = require('./lib/orphan-production-clusters');
const { computeFingerprint } = require('./lib/fingerprint-memo');
const { listedRehomeProblem, rehomedReview, setAsideBorrowedBody } = require('./lib/listed-rehome');

const ROOT = path.join(__dirname, '..');
const NAME_RE = /^[a-z0-9][a-z0-9-]*\/[^/\\]+\.json$/;

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

// Cheap key to find candidates; the rebuild's own fingerprint (slow) then decides.
const bodyKey = (t) => (typeof t === 'string' && t.length > 200 ? t.slice(0, 1000).toLowerCase().replace(/\s+/g, '').slice(0, 300) : null);

/**
 * Set aside the body of every moved review whose text already counts for a different review elsewhere.
 * @param {string[]} [showDirs]  only these pages (a caller that indexed the bodies); default every page
 */
function dropBorrowedBodies(moves, dir, showDirs = listShowDirs(dir, { silent: true })) {
  const want = new Map();
  for (const m of moves) {
    if (m.data.allowCrossShowDuplicate || m.data.isCombinedReview) continue; // one article about several shows
    const k = bodyKey(m.data.fullText);
    if (k) (want.get(k) || want.set(k, []).get(k)).push(m);
  }
  const moving = new Set(moves.map((m) => m.from));
  const borrowed = [];
  for (const show of showDirs) {
    const sdir = path.join(dir, show);
    if (!fs.existsSync(sdir)) continue; // a page added since, with no review yet
    for (const f of fs.readdirSync(sdir)) {
      const file = path.join(sdir, f);
      if (!f.endsWith('.json') || moving.has(file)) continue;
      const j = readJson(file);
      if (!j || heldAsOtherProduction(j) || j.wrongShow || j.duplicateOf) continue;
      // On the page the review leaves, compare every body: one copy may carry page furniture the other lacks.
      const near = j.fullText ? moves.filter((m) => m.host === show && !m.data.allowCrossShowDuplicate && !m.data.isCombinedReview) : [];
      for (const m of new Set([...(want.get(bodyKey(j.fullText)) || []), ...near])) {
        if (!m.data.fullText) continue;
        if (j.url && m.data.url && urlKey(j.url) === urlKey(m.data.url)) continue; // one article about both shows
        const fp = computeFingerprint(m.data.fullText); // null: too little text left to compare
        if (!fp || computeFingerprint(j.fullText) !== fp) continue;
        if (setAsideBorrowedBody(m.data, `${show}/${f}`)) borrowed.push({ rel: `${m.host}/${path.basename(m.from)}`, twin: `${show}/${f}` });
      }
    }
  }
  return borrowed;
}

function plan(spec, shows, dir, { allowUndated = new Set(), checkBodies = true } = {}) {
  const byId = new Map(shows.map((s) => [s.id, s]));
  const moves = [];
  const skipped = [];
  const sources = new Set();
  for (const [targetId, files] of Object.entries(spec)) {
    const target = byId.get(targetId);
    const tdir = path.join(dir, targetId);
    const existing = fs.existsSync(tdir) ? fs.readdirSync(tdir).filter((f) => f.endsWith('.json')) : [];
    const names = new Set(existing);
    const held = existing.map((f) => readJson(path.join(tdir, f))).filter((j) => j && j.url);
    const urls = new Set(held.map((j) => urlKey(j.url)));
    const counting = new Set(held.filter((j) => !heldAsOtherProduction(j) && !j.wrongShow && !j.duplicateOf).map((j) => urlKey(j.url)));
    for (const rel of files) {
      if (!NAME_RE.test(rel)) throw new Error(`bad file name in spec: ${rel}`);
      if (sources.has(rel)) throw new Error(`listed twice in spec: ${rel}`);
      sources.add(rel);
      const [host, file] = rel.split('/');
      const from = path.join(dir, host, file);
      const to = path.join(tdir, file);
      if (!fs.existsSync(from)) {
        const there = readJson(to);
        skipped.push({ rel, targetId, why: there && there.reroutedFrom === host ? 'done-earlier' : 'missing' });
        continue;
      }
      const j = readJson(from);
      let why = listedRehomeProblem(j, target, { destExists: names.has(file), liveUrlsOnTarget: urls, allowUndated: allowUndated.has(rel) });
      // Once the page exists the site's own gap checks fetch its reviews too (7 of 148 on 2026-12-27). The same article
      // already counting there, with the old copy hidden, is what the move is for.
      if ((why === 'already-on-target' || why === 'same-url-on-target') && heldAsOtherProduction(j) && counting.has(urlKey(j.url || ''))) why = 'already-there';
      if (why) { skipped.push({ rel, targetId, why }); continue; }
      names.add(file);
      if (j.url) urls.add(urlKey(j.url));
      moves.push({ from, to, host, target, wasLive: !heldAsOtherProduction(j), data: rehomedReview(j, target, host) });
    }
  }
  return { moves, skipped, borrowed: checkBodies && moves.length ? dropBorrowedBodies(moves, dir) : [] };
}

/** All or nothing: every new copy is written before any old one is removed, and a failure puts the old state back. */
function applyMoves(moves) {
  const written = [];
  const removed = [];
  try {
    for (const m of moves) {
      fs.mkdirSync(path.dirname(m.to), { recursive: true });
      written.push(m.to);
      fs.writeFileSync(m.to, `${JSON.stringify(m.data, null, 2)}\n`);
    }
    for (const m of moves) {
      const before = fs.readFileSync(m.from);
      fs.unlinkSync(m.from);
      removed.push([m.from, before]);
    }
  } catch (e) {
    for (const [p, before] of removed) fs.writeFileSync(p, before);
    for (const p of written) fs.rmSync(p, { force: true });
    throw e;
  }
}

function main(argv) {
  const specPath = argv.find((a) => !a.startsWith('--'));
  const help = argv.includes('--help');
  if (!specPath || help) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return help ? 0 : 2; }
  const spec = JSON.parse(fs.readFileSync(path.resolve(ROOT, specPath), 'utf8'));
  const raw = JSON.parse(fs.readFileSync(process.env.SHOWS_FILE || path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const { moves, skipped, borrowed } = plan(spec, raw.shows || raw, resolveReviewTextsDir());
  const per = {};
  for (const m of moves) per[m.target.id] = (per[m.target.id] || 0) + 1;
  for (const [id, n] of Object.entries(per)) console.log(`${id}: ${n}`);
  for (const s of skipped) console.log(`skip ${s.why}: ${s.rel} -> ${s.targetId}`);
  for (const b of borrowed) console.log(`text set aside: ${b.rel} held the text of ${b.twin}`);
  console.log(`to move: ${moves.length} (${moves.filter((m) => m.wasLive).length} were counting on the wrong page), skipped: ${skipped.length}`);
  if (!argv.includes('--apply')) return 0;
  const expect = Number((argv.find((a) => a.startsWith('--expect=')) || '').slice(9) || NaN);
  const done = skipped.filter((s) => s.why === 'done-earlier' || s.why === 'already-there').length;
  if (moves.length + done !== expect) { console.error(`refused: --expect=${expect} but ${moves.length} to move + ${done} already on their page; nothing written`); return 1; }
  applyMoves(moves);
  console.log(`moved ${moves.length}`);
  return 0;
}

if (require.main === module) require('./lib/exit-flushed.js').exitFlushed(main(process.argv.slice(2)));
module.exports = { plan, applyMoves, bodyKey, dropBorrowedBodies };
