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
const { urlKey } = require('./lib/orphan-production-clusters');
const { listedRehomeProblem, rehomedReview } = require('./lib/listed-rehome');

const ROOT = path.join(__dirname, '..');
const NAME_RE = /^[a-z0-9][a-z0-9-]*\/[^/\\]+\.json$/;

function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }

function plan(spec, shows, dir) {
  const byId = new Map(shows.map((s) => [s.id, s]));
  const moves = [];
  const skipped = [];
  for (const [targetId, files] of Object.entries(spec)) {
    const target = byId.get(targetId);
    const tdir = path.join(dir, targetId);
    const existing = fs.existsSync(tdir) ? fs.readdirSync(tdir).filter((f) => f.endsWith('.json')) : [];
    const names = new Set(existing);
    const urls = new Set(existing.map((f) => readJson(path.join(tdir, f))).filter((j) => j && j.url).map((j) => urlKey(j.url)));
    for (const rel of files) {
      if (!NAME_RE.test(rel)) throw new Error(`bad file name in spec: ${rel}`);
      const [host, file] = rel.split('/');
      const from = path.join(dir, host, file);
      const to = path.join(tdir, file);
      if (!fs.existsSync(from)) {
        const there = readJson(to);
        skipped.push({ rel, targetId, why: there && there.reroutedFrom === host ? 'done-earlier' : 'missing' });
        continue;
      }
      const j = readJson(from);
      const why = listedRehomeProblem(j, target, { destExists: names.has(file), liveUrlsOnTarget: urls });
      if (why) { skipped.push({ rel, targetId, why }); continue; }
      names.add(file);
      if (j.url) urls.add(urlKey(j.url));
      moves.push({ from, to, host, target, wasLive: !j.wrongProduction, data: rehomedReview(j, target, host) });
    }
  }
  return { moves, skipped };
}

function main(argv) {
  const specPath = argv.find((a) => !a.startsWith('--'));
  if (!specPath || argv.includes('--help')) { console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]); return specPath ? 0 : 2; }
  const spec = JSON.parse(fs.readFileSync(path.resolve(ROOT, specPath), 'utf8'));
  const raw = JSON.parse(fs.readFileSync(process.env.SHOWS_FILE || path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const { moves, skipped } = plan(spec, raw.shows || raw, resolveReviewTextsDir());
  const per = {};
  for (const m of moves) per[m.target.id] = (per[m.target.id] || 0) + 1;
  for (const [id, n] of Object.entries(per)) console.log(`${id}: ${n}`);
  for (const s of skipped) console.log(`skip ${s.why}: ${s.rel} -> ${s.targetId}`);
  console.log(`to move: ${moves.length} (${moves.filter((m) => m.wasLive).length} were counting on the wrong page), skipped: ${skipped.length}`);
  if (!argv.includes('--apply')) return 0;
  const expect = Number((argv.find((a) => a.startsWith('--expect=')) || '').slice(9) || NaN);
  const done = skipped.filter((s) => s.why === 'done-earlier').length;
  if (moves.length + done !== expect) { console.error(`refused: --expect=${expect} but ${moves.length} to move + ${done} moved earlier; nothing written`); return 1; }
  for (const m of moves) {
    fs.mkdirSync(path.dirname(m.to), { recursive: true });
    fs.writeFileSync(m.to, `${JSON.stringify(m.data, null, 2)}\n`);
    fs.unlinkSync(m.from);
  }
  console.log(`moved ${moves.length}`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { plan };
