'use strict';
/**
 * Preload (node -r) that runs a real audit script with the outside world replaced, so
 * tests/unit/closing-audit-triage.test.mjs can check what the script writes and files,
 * not what its source looks like (BRO-7275). AUDIT_E2E_DIR/scenario.json gives:
 *   now    ISO time the script believes it is
 *   shows  shows.json rows
 *   pages  { url: html }; any other fetch throws
 *   previews, openings  { show title: discovery | null } for the first preview / opening night
 *   press  { show title: discovery | null }, ibdb { show title: dates }, serp [results]
 *   votes  { model: 'YYYY-MM-DD' } what each model answers in a final-performance vote
 *   board  open Linear issues [{ identifier, title, body }]
 *   files  { 'data/x.json': contents }, seen by the script instead of the repo's
 * Lives here, not under tests/: the live-data lane counts data/ reads by code under tests/
 * as the test's own, and this wraps the library config reads of the script being run.
 * Results land in the same dir: saved.json (shows written), cards.json, data/... writes.
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..', '..');
const DIR = process.env.AUDIT_E2E_DIR;
const scenario = JSON.parse(fs.readFileSync(path.join(DIR, 'scenario.json'), 'utf8'));
const votersFor = votes => Object.entries(votes || {}).map(([model, date]) => ({ model, ask: async () => JSON.stringify({ finalPerformance: date }) }));
const real = { read: fs.readFileSync, write: fs.writeFileSync, mkdir: fs.mkdirSync, load: Module._load };
const put = (name, value) => real.write(path.join(DIR, name), JSON.stringify(value));

// The script's clock.
const RealDate = Date;
const NOW = RealDate.parse(scenario.now);
global.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [NOW])); }
  static now() { return NOW; }
};

// Nothing under the repo's data/ is written, and a scenario file shadows the real one.
const shadow = (p) => {
  const rel = typeof p === 'string' ? path.relative(ROOT, p) : '..';
  return rel === 'data' || rel.startsWith(`data${path.sep}`) ? path.join(DIR, rel) : null;
};
for (const [rel, value] of Object.entries(scenario.files || {})) {
  real.mkdir(path.dirname(path.join(DIR, rel)), { recursive: true });
  put(rel, value);
}
real.mkdir(path.join(DIR, 'data'), { recursive: true });
put('data/shows.json', { shows: scenario.shows });
fs.readFileSync = (p, ...a) => { const s = shadow(p); return real.read(s && fs.existsSync(s) ? s : p, ...a); };
fs.writeFileSync = (p, ...a) => {
  const s = shadow(p);
  if (s) real.mkdir(path.dirname(s), { recursive: true });
  return real.write(s || p, ...a);
};

const cards = [];
function linearBrain(args) {
  const { findOpenTitlePrefix } = require(path.join(ROOT, 'scripts/lib/card-dedupe.js'));
  if (args[1] === 'find') {
    // As linear-brain.js: a title prefix with the flag, else a search over title and body.
    const hit = args.includes('--title-prefix') ? findOpenTitlePrefix(scenario.board || [], args[2])
      : (scenario.board || []).find(i => `${i.title} ${i.body}`.includes(args[2]));
    return { status: 0, stdout: JSON.stringify(hit || null), stderr: '' };
  }
  cards.push({ title: args[2], notes: args[args.indexOf('--notes') + 1] });
  put('cards.json', cards);
  return { status: 0, stdout: '', stderr: '__BOARD_CARD_ID__=BRO-1' };
}

const press = async title => (scenario.press || {})[title] || null;
const STUBS = {
  'scraper': () => ({
    fetchPage: async (url) => {
      if (!(url in (scenario.pages || {}))) throw new Error(`blocked: ${url}`);
      return { content: scenario.pages[url], source: 'test' };
    },
    cleanup: async () => {},
  }),
  'closing-date-discovery': () => ({
    discoverAnnouncedDate: async (title, field) => ((field === 'opening' ? scenario.openings : scenario.previews) || {})[title] || null,
    discoverAnnouncedClosingDate: press, discoverWestEndClosingDate: press }),
  'shows-write-guard': () => ({ loadShows: () => ({ shows: scenario.shows }), saveShows: data => put('saved.json', data.shows) }),
  'url-discovery': () => ({ serpQuery: async () => scenario.serp || [] }),
  'model-vote': () => ({ buildVoters: () => ({ voters: votersFor(scenario.votes) }) }),
  'ibdb-dates': () => ({ batchLookupIBDBDates: async list => new Map(list.map(s => [s.title, (scenario.ibdb || {})[s.title] || { found: false }])) }),
};
Module._load = function load(request, ...rest) {
  if (request === 'child_process') {
    return { ...real.load.call(this, request, ...rest), spawnSync: (_cmd, args) => linearBrain(args) };
  }
  const stub = STUBS[path.basename(request, '.js')];
  return stub && request.startsWith('.') ? { ...real.load.call(this, request, ...rest), ...stub() } : real.load.call(this, request, ...rest);
};
