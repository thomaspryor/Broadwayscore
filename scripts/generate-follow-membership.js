#!/usr/bin/env node
/**
 * generate-follow-membership.js (BRO-9678): writes public/data/follow-membership.json,
 * who is in each followable thing (NYT Critic's Pick, each New York theater, each
 * performer), for scripts/write-follow-events.js to diff once a day. Also writes the app
 * Follow page's performers beside it: follow-people/index.json (suggestions, first load)
 * and follow-people/all.json (every name, loaded when someone searches).
 *
 * Reads only files this build already wrote, so it runs after them in prebuild:
 *   public/data/mobile-shows.json      (generate-mobile-data.js; committed copy on the fast path)
 *   public/data/theaters/<b-|ob->*.json (generate-mobile-collections.js)
 *   public/data/people/cast-*.json      (generate-people-mobile.js)
 * The logic is the pure buildFollowMembership in scripts/lib/follow-membership.js.
 *
 * Output is gitignored. Optional feed: any failure warns, never fails the site build.
 * A set that fails validateMembership's floors (missing private data, a failed
 * upstream step) is not written, so the deploy ships no file and the daily writer
 * fails loudly instead of diffing a partial set. On a local rebuild a set with
 * under half the previous file's pairs is refused too (CI builds start clean).
 *
 * Usage: node scripts/generate-follow-membership.js [--root=<dir>] [--out=<file>]
 */

const fs = require('fs');
const path = require('path');
const { buildFollowMembership, buildFollowPeople, membershipPairs, validateMembership } = require('./lib/follow-membership');

function arg(name) {
  const hit = process.argv.slice(2).find(a => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

const ROOT = arg('root') || path.join(__dirname, '..', 'public', 'data');
const OUT = arg('out') || path.join(ROOT, 'follow-membership.json');

function warn(msg) {
  console.log(`::warning::[follow-membership] ${msg}; not written`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function loadDir(dir, pattern) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => pattern.test(f)).sort().map(f => readJson(path.join(dir, f)));
}

function main() {
  const feed = readJson(path.join(ROOT, 'mobile-shows.json'));
  const theaters = loadDir(path.join(ROOT, 'theaters'), /^(b|ob)-.+\.json$/);
  const people = {};
  for (const shard of loadDir(path.join(ROOT, 'people'), /^cast-[0-9a-f]{3}\.json$/)) Object.assign(people, shard);
  if (theaters.length === 0) return warn('no theater files found');
  if (Object.keys(people).length === 0) return warn('no cast person files found');

  const membership = buildFollowMembership({ feedShows: feed.shows || [], theaters, people });
  const pairs = membershipPairs(membership).length;
  const invalid = validateMembership(membership);
  if (invalid) return warn(`set looks incomplete: ${invalid}`);
  if (fs.existsSync(OUT)) {
    try {
      const prev = membershipPairs(readJson(OUT)).length;
      if (prev > 0 && pairs < prev / 2) return warn(`new set has ${pairs} pairs, under half of the previous ${prev}`);
    } catch { /* an unreadable previous file is replaced */ }
  }
  const json = JSON.stringify(membership);
  fs.writeFileSync(OUT, json);
  const performers = buildFollowPeople(membership);
  const peopleDir = path.join(path.dirname(OUT), 'follow-people');
  fs.mkdirSync(peopleDir, { recursive: true });
  fs.writeFileSync(path.join(peopleDir, 'index.json'), JSON.stringify({ v: 1, rows: performers.suggested }));
  fs.writeFileSync(path.join(peopleDir, 'all.json'), JSON.stringify({ v: 1, rows: performers.all }));
  const keys = Object.keys(membership.members);
  const count = p => keys.filter(k => k.startsWith(p)).length;
  console.log(`[follow-membership] v${membership.v}: ${pairs} pairs, ${count('theater:')} theaters, ${count('person:')} people, ${membership.members['tag:nyt-pick'].length} NYT picks, ${membership.members['tag:critical-gold'].length} Critical Gold, ${membership.members['tag:new-broadway'].length} Broadway shows, ${performers.suggested.length} suggested performers (${(json.length / 1024).toFixed(0)}KB)`);
}

if (require('./lib/cli-help.js').hasHelpFlag(process.argv.slice(2))) {
  console.log('generate-follow-membership.js: write public/data/follow-membership.json.\n\nUsage:\n  node scripts/generate-follow-membership.js [--root=<data dir>] [--out=<file>]\n  node scripts/generate-follow-membership.js --help, -h  print this usage and exit');
  process.exit(0);
}

try {
  main();
} catch (e) {
  warn(`unexpected error (${e.message.split('\n')[0]})`);
}
