// BRO-9542: "Placeholder synopsis" kept coming back (BRO-8729, BRO-9203,
// BRO-9503, BRO-9714). The checklist alerted the moment it saw a missing
// synopsis, so any show added close to its opening filed a card before the
// daily fixer had seen it. The check must run the fixer first and alert only
// when the attempts are spent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const check = require('../../scripts/lib/opening-night-checks/placeholder-synopsis.check.js');
const R = require('../../scripts/lib/opening-night-remediation.js');
const { readsVenuePages, fetchSynopsisFromVenuePage } = require('../../scripts/auto-fix-show-data.js');
const { extractVenueEvidence } = require('../../scripts/lib/venue-page-synopsis.js');

const H = 3600e3;
// Every show the four cards flagged, with the synopsis it had when the alert
// first fired (data/audit/alert-ledger.json firstSeen).
const CASES = [
  ['BRO-8729', 'to-the-playground-off-broadway-2026', '2026-12-02T00:20:34Z', ''],
  ['BRO-8729', 'the-extraordinary-nutcracker-regional-2026', '2026-12-03T00:53:00Z', ''],
  ['BRO-8729', 'frozen-marriott-regional-2026', '2026-12-03T15:52:16Z', ''],
  ['BRO-8729', 'a-christmas-for-the-birds-regional-2026', '2026-12-06T19:23:21Z', ''],
  ['BRO-9203', 'charles-dickens-a-christmas-carol-regional-2026', '2026-12-11T02:49:26Z', ''],
  ['BRO-9203', 'rent-san-regional-2026', '2026-12-12T07:44:49Z', ''],
  ['BRO-9503', 'sherlocks-last-tape-off-west-end-2026', '2026-12-16T18:02:00Z', ''],
  ['BRO-9714', 'cirque-alice-west-end-2026', '2026-12-20T16:53:00Z', "European premiere of the Alice in Wonderland circus production, at the Southbank Centre's Royal Festival Hall."],
];

async function checklistRun(shows, ledger, now) {
  const calls = { dispatched: [], alerts: [] };
  const lines = ledger.map((e) => JSON.stringify(e));
  const specs = R.collectRemediations(shows.map((show) => ({ show, results: [{ name: check.name, ...check.run(show, {}) }] })));
  const plan = R.planRemediations(specs, R.readAttempts(lines), now, { gaveUpKeys: R.readGiveUps(lines) });
  await R.executeRemediations(plan, {
    now,
    dispatchWorkflow: async (workflow, inputs) => { calls.dispatched.push({ workflow, inputs }); return { ok: true }; },
    routeAlert: async (a) => { calls.alerts.push(a); return { action: 'digest' }; },
    appendLedger: (e) => ledger.push(e),
  });
  return calls;
}

for (const [card, id, firstSeen, synopsis] of CASES) {
  test(`${card} ${id}: first sighting runs the fixer, no alert`, async () => {
    const calls = await checklistRun([{ id, title: id, status: 'open', synopsis }], [], new Date(firstSeen));
    assert.deepEqual(calls.alerts, []);
    assert.deepEqual(calls.dispatched, [{ workflow: 'backfill-historical-metadata.yml', inputs: { shows: id } }]);
  });
}

test('a row the fixer cannot fill still alerts, under the original name and condition key', async () => {
  const show = { id: 'a-show-regional-2026', title: 'A Show', status: 'open', openingDate: '2026-12-15', synopsis: '' };
  const start = Date.parse('2026-12-15T00:17:00Z');
  const ledger = [];
  let firstAlertHour = null;
  let dispatches = 0;
  let alert = null;
  for (let h = 0; h < 24 && !alert; h++) {
    const calls = await checklistRun([show], ledger, new Date(start + h * H));
    dispatches += calls.dispatched.length;
    if (calls.alerts.length) { firstAlertHour = h; alert = calls.alerts[0]; }
  }
  assert.equal(dispatches, R.DEFAULT_MAX_ATTEMPTS);
  assert.ok(firstAlertHour >= 6 && firstAlertHour < 24, `alert at hour ${firstAlertHour}`);
  assert.equal(alert.title, 'Placeholder synopsis on A Show');
  assert.equal(alert.conditionKey, 'opening-night-placeholder-synopsis-a-show-regional-2026');
  assert.match(alert.description, /is empty/);
  assert.equal(alert.disposition, 'digest');
});

test('shows flagged in one run share one dispatch, each with its own ledger line', async () => {
  const mk = (id) => ({ id, title: id, status: 'open', openingDate: '2026-12-10', synopsis: '' });
  const ledger = [];
  const calls = await checklistRun([mk('mexodus-regional-2026'), mk('the-little-mermaid-regional-2026')], ledger, new Date('2026-12-08T01:07:40Z'));
  assert.deepEqual(calls.dispatched.map((d) => d.inputs), [{ shows: 'mexodus-regional-2026,the-little-mermaid-regional-2026' }]);
  assert.deepEqual(ledger.map((e) => [e.showId, e.action]), [['mexodus-regional-2026', 'dispatched'], ['the-little-mermaid-regional-2026', 'dispatched']]);
});

test('unbatched remediations still dispatch one by one, even to the same workflow', async () => {
  const spec = (id) => ({ kind: 'workflow', key: `x:${id}`, workflow: 'w.yml', inputs: { show: id }, showId: id });
  const calls = [];
  await R.executeRemediations(R.planRemediations([spec('a'), spec('b')], new Map(), new Date()), {
    now: new Date(), dispatchWorkflow: async (w, i) => { calls.push(i); return { ok: true }; }, routeAlert: async () => ({}), appendLedger: () => {},
  });
  assert.deepEqual(calls, [{ show: 'a' }, { show: 'b' }]);
});

test('the fixer workflow accepts the input, and a run aimed at named shows reads venue pages', () => {
  const yaml = require('yaml');
  const show = { id: 'x', title: 'X', status: 'open', synopsis: '' };
  const r = check.run(show, {}).details.remediation;
  const src = fs.readFileSync(new URL(`../../.github/workflows/${r.workflow}`, import.meta.url), 'utf8');
  const declared = Object.keys(yaml.parse(src).on.workflow_dispatch.inputs);
  for (const k of Object.keys(r.inputs)) assert.ok(declared.includes(k), `${r.workflow} has no input ${k}`);
  assert.match(src, /auto-fix-show-data\.js \$ARGS \$\{SHOWS:\+"--show=\$SHOWS"\}/);
  // Cirque Alice, Frozen and Penelope were all filled from the venue page.
  assert.equal(readsVenuePages({ backfillHistorical: true, showIds: new Set(['x']) }), true);
  assert.equal(readsVenuePages({ backfillHistorical: true, showIds: null }), false);
  assert.equal(readsVenuePages({ backfillHistorical: false, showIds: null }), true);
});

// The Extraordinary Nutcracker (BRO-8729): its page declares a one-line date
// blurb and tells the story in the body. The line was rejected, the page was
// discarded, and both models replied UNKNOWN.
test('a page whose declared description is too thin is handed to the writer as evidence', async () => {
  const blurb = 'Winter Star, a story ballet for all ages, performed live at the Calder Pavilion this December only.';
  const plot = 'Follow our heroine as she embarks on a magical adventure to save the love of her life, meeting a clockmaker who knows how the first Nutcracker was made and what it cost him.';
  const boiler = 'Calder Dance Company has brought ballet to the people of this city since 1989, with classes, tours and performances for dancers of every age and ability level.';
  const html = `<title>Winter Star</title><meta property="og:description" content="${blurb}"><h1>Winter Star</h1><p>${boiler}</p><p>${plot}</p>`;
  const site = { 'https://calderdance.org/winter-star': html, 'https://calderdance.org/': `<title>Home</title><meta name="description" content="${boiler}">` };
  const show = { id: 'winter-star-regional-2026', title: 'Winter Star', status: 'open', synopsis: null, ticketLinks: [{ url: 'https://calderdance.org/winter-star' }] };
  const venue = await fetchSynopsisFromVenuePage(show, { fetchHtml: async (u) => site[u], search: async () => [] });
  assert.ok(venue.page.text.includes(plot));
  assert.ok(!venue.page.text.includes(boiler), 'text the venue repeats on its home page is dropped');

  assert.equal(extractVenueEvidence(html, { title: 'Another Show' }), null, 'a page that does not name the show is not evidence');
  assert.equal(extractVenueEvidence(html.replace('<title>', '<title>Review: '), show), null, 'a review is not evidence');
});
