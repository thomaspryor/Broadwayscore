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
const { readsVenuePages, parseShowIds, fetchSynopsisFromVenuePage } = require('../../scripts/auto-fix-show-data.js');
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
  // attempts at hour 0 and 6, then the second run gets its own full 6h
  assert.equal(firstAlertHour, 12);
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

test('a row is never dropped in silence when its window closes, whenever it is first seen', async () => {
  const closes = Date.parse('2026-12-17T00:00:00Z'); // opening 12-15 + 2 days
  const show = { id: 'late-regional-2026', title: 'Late', status: 'open', openingDate: '2026-12-15', synopsis: '' };
  for (const gap of [1, 3, 6.9]) { // 6.9h: the longest real gap between checklist passes
    for (let left = 0.5; left <= 95; left += 0.5) {
      const ledger = [];
      let alertAt = null;
      let dispatches = 0;
      for (let t = closes - left * H; t <= closes; t += gap * H) {
        const calls = await checklistRun([show], ledger, new Date(t));
        dispatches += calls.dispatched.length;
        if (calls.alerts.length && alertAt === null) alertAt = t;
      }
      assert.ok(alertAt !== null, `first seen ${left}h before close, passes every ${gap}h: no alert`);
      assert.ok(dispatches >= 1 && dispatches <= R.DEFAULT_MAX_ATTEMPTS, `${dispatches} dispatches`);
    }
  }
});

test('deadline: too little time for one attempt alerts with the dispatch; enough time waits for the attempt', async () => {
  const show = { id: 'late-regional-2026', title: 'Late', status: 'open', openingDate: '2026-12-15', synopsis: '' };
  const at = (h) => new Date(Date.parse('2026-12-17T00:00:00Z') - h * H);
  const tight = await checklistRun([show], [], at(10));
  assert.equal(tight.dispatched.length, 1);
  assert.equal(tight.alerts.length, 1);
  const ledger = [];
  assert.equal((await checklistRun([show], ledger, at(16))).alerts.length, 0);
  assert.equal((await checklistRun([show], ledger, at(12))).alerts.length, 0, 'first attempt still in its cooldown');
  assert.equal((await checklistRun([show], ledger, at(10))).alerts.length, 1, 'one attempt made, window about to close');
  // seen by a --show run after the window: no deadline, so the fixer goes first (Cirque Alice)
  const past = await checklistRun([show], [], at(-90));
  assert.deepEqual([past.dispatched.length, past.alerts.length], [1, 0]);
});

test('a batch is capped, the overflow goes out on the next pass, and an empty id never joins', async () => {
  const shows = Array.from({ length: R.MAX_BATCH_SIZE + 3 }, (_, i) => ({ id: `s${i}`, title: `S${i}`, status: 'open', openingDate: '2026-12-15', synopsis: '' }));
  const ledger = [];
  const t = Date.parse('2026-12-14T00:17:00Z');
  const sent = async (h) => (await checklistRun(shows, ledger, new Date(t + h * H))).dispatched.map((d) => d.inputs.shows.split(',').length);
  assert.equal(R.MAX_BATCH_SIZE, 8);
  assert.deepEqual(await sent(0), [8]);
  assert.deepEqual(await sent(1), [3]);
  assert.deepEqual(await sent(2), []);

  const spec = (key, inputs) => ({ kind: 'workflow', key, workflow: 'w.yml', inputs, batchInput: 'shows', showId: key });
  const calls = [];
  const lines = [];
  await R.executeRemediations(R.planRemediations([spec('a', { shows: 'a' }), spec('b', {}), spec('c', { shows: ' ' })], new Map(), new Date()), {
    now: new Date(), dispatchWorkflow: async (w, i) => { calls.push(i); return { ok: true }; }, routeAlert: async () => ({}), appendLedger: (e) => lines.push(e),
  });
  assert.deepEqual(calls, [{ shows: 'a' }]);
  assert.deepEqual(lines.map((e) => [e.key, e.action]), [['a', 'dispatched'], ['b', 'failed'], ['c', 'failed']]);
});

test('a batch dispatches once even when the dispatcher returns nothing', async () => {
  const spec = (id) => ({ kind: 'workflow', key: id, workflow: 'w.yml', inputs: { shows: id }, batchInput: 'shows', showId: id });
  let n = 0;
  const stats = await R.executeRemediations(R.planRemediations([spec('a'), spec('b')], new Map(), new Date()), {
    now: new Date(), dispatchWorkflow: async () => { n++; }, routeAlert: async () => ({}), appendLedger: () => {},
  });
  assert.equal(n, 1);
  assert.equal(stats.failed, 2);
});

test('--show ignores empty ids, and an all-empty list targets nothing', () => {
  assert.deepEqual([...parseShowIds('a, ,b,,')], ['a', 'b']);
  assert.equal(parseShowIds(',').size, 0);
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

// A venue page often declares a one-line blurb and tells the story in the body.
// The line fails the 120-char floor; the page used to be discarded with it.
const BLURB = 'Winter Star, a story ballet for all ages, performed live at the Calder Pavilion this December only.';
const PLOT = 'Follow our heroine as she embarks on a magical adventure to save the love of her life, meeting a clockmaker who knows how the first Nutcracker was made and what it cost him.';
const BOILER = 'Calder Dance Company has brought ballet to the people of this city since 1989, with classes, tours and performances for dancers of every age and ability level.';
const CRITIC = 'A triumph from start to finish: five stars for a company at the height of its powers, and the performance of the year from its young lead dancer in the title role.';
const PAGE_URL = 'https://calderdance.org/winter-star';
const pageHtml = (body, blurb = BLURB) => `<title>Winter Star</title><meta property="og:description" content="${blurb}"><h1>Winter Star</h1>${body.map((p) => `<p>${p}</p>`).join('')}`;
const HOME = `<title>Home</title><meta name="description" content="${BOILER}">`;
const SHOW = { id: 'winter-star-regional-2026', title: 'Winter Star', venue: 'Calder Pavilion', status: 'open', synopsis: null, ticketLinks: [{ url: PAGE_URL }] };
const VENUE_LINE = 'Performances take place at the Calder Pavilion, on the corner of the old market square, with doors opening half an hour before.';
const read = async (site, results = []) => {
  const asked = [];
  const venue = await fetchSynopsisFromVenuePage(SHOW, {
    fetchHtml: async (u) => { asked.push(u); if (!site[u]) throw new Error('404'); return site[u]; },
    search: async () => results.map((url) => ({ url })),
  });
  return { venue, asked };
};

test('a page whose declared description is too thin is handed to the writer as evidence', async () => {
  const { venue } = await read({ [PAGE_URL]: pageHtml([BOILER, PLOT, CRITIC, VENUE_LINE]), 'https://calderdance.org/': HOME });
  assert.ok(venue.page.text.includes(PLOT));
  assert.ok(!venue.page.text.includes(BOILER), 'text the venue repeats on its home page is dropped');
  assert.ok(!venue.page.text.includes(CRITIC), 'critic copy is dropped');
});

test('evidence needs the production identity: heading names the show and the page names the venue', () => {
  const html = pageHtml([PLOT, VENUE_LINE]);
  assert.ok(extractVenueEvidence(html, SHOW, { url: PAGE_URL }));
  assert.equal(extractVenueEvidence(html, { ...SHOW, title: 'Another Show' }, { url: PAGE_URL }), null);
  assert.equal(extractVenueEvidence(html, { ...SHOW, venue: 'Lyceum Theatre' }, { url: PAGE_URL }), null, 'same title at another venue');
  assert.equal(extractVenueEvidence(html.replace('<title>', '<title>Review: '), SHOW, { url: PAGE_URL }), null, 'a review is not evidence');
});

test('home page unreadable: no evidence, since venue boilerplate cannot be told from the story', async () => {
  const { venue } = await read({ [PAGE_URL]: pageHtml([BOILER, PLOT, VENUE_LINE]) });
  assert.equal(venue.page, undefined);
});

test('a search hit repeating a page already read is not fetched again or counted twice', async () => {
  const { venue, asked } = await read({ [PAGE_URL]: pageHtml([PLOT, VENUE_LINE], 'Winter Star'), 'https://calderdance.org/': HOME }, [`${PAGE_URL}/`, `${PAGE_URL}#book`]);
  assert.deepEqual(asked, [PAGE_URL, 'https://calderdance.org/']);
  assert.equal(venue.page.text.split(PLOT).length - 1, 1);
});

test('evidence is kept when it equals the synopsis candidate, which may still be rejected', async () => {
  const story = `${PLOT} At the Calder Pavilion.`;
  const { venue } = await read({ [PAGE_URL]: `${pageHtml([], story)}<footer>Calder Pavilion</footer>`, 'https://calderdance.org/': HOME });
  assert.equal(venue.text, story);
  assert.equal(venue.page.text, story);
});
