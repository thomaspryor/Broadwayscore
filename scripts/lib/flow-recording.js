'use strict';
// scripts/lib/flow-recording.js (BRO-9788): the flows scripts/visual-record.mjs can walk through and film,
// and which changed files mean a flow should be filmed. Pure data + checks; no browser here.
//
// A flow: { route, ready, touches, steps }.
//   route   path on the dev server (mock/fixture pages only: no sign-in in a recording)
//   ready   CSS selector the page shows once it is the real thing. Missing on the change = refused,
//           so a recording can never quietly film a sign-in wall or an error page.
//   touches regexes over repo paths; a change to a matching file suggests filming this flow
//   steps   [{ do, ... }] with do one of:
//             click   { css } | { role, name } | { text }   (optional `nth`)
//             fill    target + { value }
//             press   { key }
//             upload  { css, fixture }  (fixture: name of an entry in FIXTURES)
//             waitFor target            (waits until it is visible)
//             wait    { ms }
//             scroll  { y } (the page) or { y, css } (a scrollable element, e.g. inside a modal)

const IMPORT_FIXTURE = {
  // Made-up export, same shape as tests/e2e/my-shows-mock.spec.ts (closed historical productions, no real user).
  appVersion: 'visual-record-fixture',
  data: {
    diaryEntries: [
      { show: { name: 'The Lion King', id: 'fx1' }, rating: 3.5, date: '2019-01-05', review: null },
      { show: { name: 'Come From Away', id: 'fx2' }, rating: 4, date: '2005-06-01', review: null, production: { theater: { name: 'Gerald Schoenfeld Theatre' } } },
      { show: { name: 'Hadestown', id: 'fx3' }, rating: 4.5, date: '2000-01-01', review: null, production: { theater: { name: 'Walter Kerr Theatre' } } },
    ],
    lists: [],
  },
};

const FIXTURES = {
  'import-export.json': { mimeType: 'application/json', body: JSON.stringify(IMPORT_FIXTURE) },
};

const MOCK_READY = '[data-testid="my-shows-content"][data-ready="true"]';

const FLOW_PRESETS = {
  rating: {
    route: '/test/rating-editor-fixture',
    ready: '[data-testid="rating-editor"]',
    touches: [/RatingEditor/, /StarRating/i, /rating-editor/, /RateIt/i],
    steps: [
      { do: 'wait', ms: 600 },
      { do: 'click', role: 'button', name: '3 stars' },
      { do: 'wait', ms: 700 },
      { do: 'click', role: 'button', name: '4 stars' },
      { do: 'wait', ms: 700 },
      { do: 'click', role: 'button', name: '5 stars' },
      { do: 'wait', ms: 700 },
      { do: 'click', role: 'button', name: 'Save' },
      { do: 'wait', ms: 1200 },
    ],
  },
  diary: {
    route: '/my-shows?mock=1&tab=diary',
    ready: MOCK_READY,
    touches: [/src\/app\/my-shows\/(?!ImportShows)/, /[Dd]iary/, /useUserReviews/, /useWatchlist/, /useMyRating/],
    steps: [
      { do: 'wait', ms: 600 },
      { do: 'click', css: 'button[aria-label="List view"]:visible' },
      { do: 'wait', ms: 800 },
      { do: 'scroll', y: 500 },
      { do: 'wait', ms: 800 },
      { do: 'scroll', y: 0 },
      { do: 'wait', ms: 500 },
      { do: 'click', css: 'button[aria-label="Add a show to Seen"]' },
      { do: 'waitFor', css: 'input[placeholder*="Search to rate"]' },
      { do: 'fill', css: 'input[placeholder*="Search to rate"]', value: 'Hamilton' },
      { do: 'wait', ms: 1500 },
    ],
  },
  import: {
    route: '/my-shows?mock=1&importer=1',
    ready: MOCK_READY,
    touches: [/ImportShows/, /[Ii]mport(er)?[-A-Z]/, /lib\/import/i, /show-import/, /mezzanine-search/],
    steps: [
      { do: 'wait', ms: 600 },
      { do: 'click', text: 'Import from Show Score, Mezzanine or Theatr' },
      { do: 'wait', ms: 800 },
      { do: 'upload', css: 'input[type="file"][accept=".json"]', fixture: 'import-export.json' },
      { do: 'waitFor', role: 'heading', name: 'Review Import' },
      { do: 'wait', ms: 1200 },
      { do: 'scroll', y: 600, css: '[role="dialog"] .overflow-y-auto' },
      { do: 'wait', ms: 1200 },
    ],
  },
};

const ACTIONS = new Set(['click', 'fill', 'press', 'upload', 'waitFor', 'wait', 'scroll']);
const TARGETED = new Set(['click', 'fill', 'upload', 'waitFor']);

function hasTarget(s) { return Boolean(s.css || s.text || (s.role && s.name)); }

/** Problems with a flow, as plain sentences (empty = fine). */
function flowProblems(flow) {
  const out = [];
  if (!flow || typeof flow !== 'object') return ['the flow is not an object'];
  if (typeof flow.route !== 'string' || !/^\/(?!\/)/.test(flow.route)) out.push('route must be a path starting with a single /');
  if (flow.name !== undefined && typeof flow.name !== 'string') out.push('name must be text');
  if (typeof flow.ready !== 'string' || !flow.ready) out.push('ready (a selector the real page shows) is required');
  if (!Array.isArray(flow.steps) || !flow.steps.length) out.push('steps must be a non-empty list');
  (flow.steps || []).forEach((s, i) => {
    const n = `step ${i + 1}`;
    if (!s || !ACTIONS.has(s.do)) { out.push(`${n}: unknown action ${s && s.do}`); return; }
    if (TARGETED.has(s.do) && !hasTarget(s)) out.push(`${n}: ${s.do} needs css, text, or role+name`);
    if (s.do === 'upload' && !s.css) out.push(`${n}: upload needs css (the file input)`);
    if (s.do === 'upload' && !FIXTURES[s.fixture]) out.push(`${n}: unknown fixture ${s.fixture}`);
    if (s.do === 'fill' && typeof s.value !== 'string') out.push(`${n}: fill needs value`);
    if (s.do === 'press' && !s.key) out.push(`${n}: press needs key`);
    if (s.do === 'wait' && !(s.ms > 0 && s.ms <= 10000)) out.push(`${n}: wait needs ms between 1 and 10000`);
    if (s.do === 'scroll' && typeof s.y !== 'number') out.push(`${n}: scroll needs y`);
    if (s.nth !== undefined && !(Number.isInteger(s.nth) && s.nth >= 0)) out.push(`${n}: nth must be a whole number from 0`);
  });
  return out;
}

/** Preset names whose `touches` match any of the changed repo paths (only src/ counts). */
function flowsForChangedFiles(paths) {
  const src = (paths || []).filter((p) => typeof p === 'string' && p.startsWith('src/') && !/\.test\./.test(p));
  return Object.keys(FLOW_PRESETS).filter((name) => src.some((p) => FLOW_PRESETS[name].touches.some((re) => re.test(p))));
}

/** The advisory text visual-qa.mjs prints, or '' when no flow is touched. Advice only: it gates nothing. */
function adviceFor(paths) {
  const flows = flowsForChangedFiles(paths);
  if (!flows.length) return '';
  return [
    `This change touches the ${flows.join(', ')} flow${flows.length > 1 ? 's' : ''}. Also film it before and after:`,
    ...flows.map((f) => `  node scripts/visual-record.mjs --base-url=http://localhost:3001 --head-url=http://localhost:3000 --flow=${f}`),
    '  (3001 = a dev server on origin/main, 3000 = this change; both must be http://localhost.)',
    '  Attach the side-by-side .mp4 it prints to the same message as the screenshots.',
  ].join('\n');
}

module.exports = { FLOW_PRESETS, FIXTURES, flowProblems, flowsForChangedFiles, adviceFor };
