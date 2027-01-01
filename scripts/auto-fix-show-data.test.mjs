// BRO-102: the IBDB creative-team scrape path (fixCreativeTeam Step 2) used
// to take ibdb.creativeTeam verbatim — a wrong table cell or stale IBDB entry
// would ship a hallucinated attribution the same way the LLM path did before
// the 2026-05-26 Liberation fix (generateCreativeTeamWithSerpVerification).
// Both paths now route through the same verifyCreativeTeamViaSerp() gate.
//
// serpQuery and lookupIBDBDates are network calls, so this file mocks them
// via require.cache injection (pre-seed the module cache for their owning
// libs before requiring auto-fix-show-data.js fresh) rather than re-implementing
// their decision logic — see CLAUDE.md rule 15 ("require() the real function").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

process.env.SCRAPINGDOG_API_KEY = process.env.SCRAPINGDOG_API_KEY || 'test-key'; // BRO-9399: ScrapingBee no longer counts as a SERP provider

const targetPath = require.resolve('./auto-fix-show-data.js');
const urlDiscoveryPath = require.resolve('./lib/url-discovery.js');
const ibdbDatesPath = require.resolve('./lib/ibdb-dates.js');

// Load auto-fix-show-data.js with serpQuery and lookupIBDBDates swapped out.
// Restores the real modules afterward so other tests in the same process
// (or a later require in this file) aren't left with mocks installed.
function loadWithMocks({ serpQueryImpl, ibdbCreativeTeam }) {
  const realUrlDiscovery = require(urlDiscoveryPath);
  const realIbdbDates = require(ibdbDatesPath);

  delete require.cache[urlDiscoveryPath];
  delete require.cache[ibdbDatesPath];
  delete require.cache[targetPath];

  require.cache[urlDiscoveryPath] = {
    id: urlDiscoveryPath, filename: urlDiscoveryPath, loaded: true,
    exports: { ...realUrlDiscovery, serpQuery: serpQueryImpl },
  };
  require.cache[ibdbDatesPath] = {
    id: ibdbDatesPath, filename: ibdbDatesPath, loaded: true,
    exports: {
      ...realIbdbDates,
      lookupIBDBDates: async () => ({
        previewsStartDate: '2026-01-01',
        openingDate: '2026-01-15',
        closingDate: null,
        creativeTeam: ibdbCreativeTeam,
        showType: null,
        ibdbUrl: 'https://www.ibdb.com/broadway-production/example-123456',
        found: true,
      }),
    },
  };

  try {
    return require(targetPath);
  } finally {
    // Restore the real modules for anything requiring them after this point,
    // even if requiring targetPath threw — a leaked mock in require.cache
    // would otherwise silently poison every later test in this process that
    // does a plain require('./lib/ibdb-dates') / require('./lib/url-discovery').
    delete require.cache[urlDiscoveryPath];
    delete require.cache[ibdbDatesPath];
    delete require.cache[targetPath];
    require.cache[urlDiscoveryPath] = { id: urlDiscoveryPath, filename: urlDiscoveryPath, loaded: true, exports: realUrlDiscovery };
    require.cache[ibdbDatesPath] = { id: ibdbDatesPath, filename: ibdbDatesPath, loaded: true, exports: realIbdbDates };
  }
}

function fakeShow(overrides = {}) {
  return {
    id: 'example-2026',
    title: 'Example',
    openingDate: '2026-01-15',
    ibdbUrl: 'https://www.ibdb.com/broadway-production/example-123456',
    ...overrides,
  };
}

test('verifyCreativeTeamViaSerp: unrecognized (design/tech-credit) roles are rejected without a network call', async () => {
  let calls = 0;
  const { verifyCreativeTeamViaSerp } = loadWithMocks({
    serpQueryImpl: async () => { calls++; return []; },
    ibdbCreativeTeam: [],
  });

  const proposed = [{ name: 'Arnulfo Maldonado', role: 'Scenic Design' }];
  const verified = await verifyCreativeTeamViaSerp(fakeShow(), proposed, '2026', 'serp-verified-ibdb');

  assert.deepEqual(verified, []);
  assert.equal(calls, 0, 'unverifiable roles must never reach serpQuery');
});

test('verifyCreativeTeamViaSerp: a member confirmed by SERP is accepted and tagged with the source', async () => {
  const { verifyCreativeTeamViaSerp } = loadWithMocks({
    serpQueryImpl: async () => [
      { title: 'Example opens', snippet: 'Example, directed by Mary Zimmerman, begins previews.' },
    ],
    ibdbCreativeTeam: [],
  });

  const proposed = [{ name: 'Mary Zimmerman', role: 'Director' }];
  const verified = await verifyCreativeTeamViaSerp(fakeShow(), proposed, '2026', 'serp-verified-ibdb');

  assert.equal(verified.length, 1);
  assert.equal(verified[0].name, 'Mary Zimmerman');
  assert.equal(verified[0].role, 'Director');
  assert.equal(verified[0]._source, 'serp-verified-ibdb');
});

test('verifyCreativeTeamViaSerp: a member SERP does not confirm is rejected (the wrong-table-cell / hallucination case)', async () => {
  const { verifyCreativeTeamViaSerp } = loadWithMocks({
    // No result mentions "written by Reginald Rose" for this show — simulates
    // IBDB regex grabbing the wrong playwright (the romantic-comedy-1979 bug).
    serpQueryImpl: async () => [
      { title: 'Unrelated', snippet: 'Some other show entirely, opening next month.' },
    ],
    ibdbCreativeTeam: [],
  });

  const proposed = [{ name: 'Reginald Rose', role: 'Playwright' }];
  const verified = await verifyCreativeTeamViaSerp(fakeShow({ title: 'Romantic Comedy' }), proposed, '2026', 'serp-verified-ibdb');

  assert.deepEqual(verified, []);
});

test('fixCreativeTeam: IBDB step drops an unconfirmed member but keeps a confirmed one, and writes only the verified set', async () => {
  const { fixCreativeTeam } = loadWithMocks({
    serpQueryImpl: async (query) => {
      if (query.includes('directed by')) {
        return [{ title: 'Example opens', snippet: 'Example, directed by Mary Zimmerman, begins previews.' }];
      }
      // "written by Reginald Rose" (or any other query) finds nothing.
      return [];
    },
    ibdbCreativeTeam: [
      { name: 'Mary Zimmerman', role: 'Director' },
      { name: 'Reginald Rose', role: 'Playwright' }, // wrong table cell — unconfirmed
    ],
  });

  const show = fakeShow();
  const result = await fixCreativeTeam(show, { shows: {} });

  assert.match(result, /SERP-verified/);
  assert.equal(show.creativeTeam.length, 1);
  assert.equal(show.creativeTeam[0].name, 'Mary Zimmerman');
  assert.ok(!show.creativeTeam.some(m => m.name === 'Reginald Rose'), 'the unconfirmed member must not be written');
});

test('fixCreativeTeam: IBDB step writes nothing when no member passes SERP verification', async () => {
  const { fixCreativeTeam } = loadWithMocks({
    serpQueryImpl: async () => [],
    ibdbCreativeTeam: [{ name: 'Someone Wrong', role: 'Director' }],
  });

  const show = fakeShow();
  const result = await fixCreativeTeam(show, { shows: {} });

  assert.equal(result, null);
  assert.equal(show.creativeTeam, undefined, 'no creative team data may be introduced without verification');
});

test('verifyCreativeTeamViaSerp: dedupes duplicate name+role entries (one SERP call, one output entry)', async () => {
  let calls = 0;
  const { verifyCreativeTeamViaSerp } = loadWithMocks({
    serpQueryImpl: async () => {
      calls++;
      return [{ title: 'Example opens', snippet: 'Example, directed by Mary Zimmerman, begins previews.' }];
    },
    ibdbCreativeTeam: [],
  });

  const proposed = [
    { name: 'Mary Zimmerman', role: 'Director' },
    { name: 'Mary Zimmerman', role: 'Director' },
    { name: 'mary zimmerman', role: 'director' }, // case-insensitive duplicate
  ];
  const verified = await verifyCreativeTeamViaSerp(fakeShow(), proposed, '2026', 'serp-verified-ibdb');

  assert.equal(calls, 1, 'duplicate members must only be SERP-queried once');
  assert.equal(verified.length, 1, 'duplicate members must only appear once in the output');
});

test('verifyCreativeTeamViaSerp: a blank/missing name is rejected without a network call (would otherwise wildcard-match any "<verb> <anyone>" snippet)', async () => {
  let calls = 0;
  const { verifyCreativeTeamViaSerp } = loadWithMocks({
    serpQueryImpl: async () => { calls++; return [{ title: 'Example opens', snippet: 'Example, directed by Someone Else, begins previews.' }]; },
    ibdbCreativeTeam: [],
  });

  const proposed = [{ name: '', role: 'Director' }, { name: '   ', role: 'Director' }];
  const verified = await verifyCreativeTeamViaSerp(fakeShow(), proposed, '2026', 'serp-verified-ibdb');

  assert.deepEqual(verified, []);
  assert.equal(calls, 0, 'a blank name must never reach serpQuery');
});

test('verifyCreativeTeamViaSerp: "Music & Lyrics" confirms on either "music and lyrics by" or "music & lyrics by"', async () => {
  const { verifyCreativeTeamViaSerp } = loadWithMocks({
    serpQueryImpl: async () => [
      { title: 'Example opens', snippet: 'Example, music & lyrics by Jason Robert Brown, begins previews.' },
    ],
    ibdbCreativeTeam: [],
  });

  const proposed = [{ name: 'Jason Robert Brown', role: 'Music & Lyrics' }];
  const verified = await verifyCreativeTeamViaSerp(fakeShow(), proposed, '2026', 'serp-verified-ibdb');

  assert.equal(verified.length, 1);
  assert.equal(verified[0].name, 'Jason Robert Brown');
});

test('fixCreativeTeam: IBDB step never overwrites an existing creativeTeam[1] with an unverified replacement', async () => {
  const { fixCreativeTeam } = loadWithMocks({
    serpQueryImpl: async () => [],
    ibdbCreativeTeam: [{ name: 'Someone Wrong', role: 'Director' }],
  });

  const show = fakeShow({ creativeTeam: [{ name: 'Existing Person', role: 'Director' }] });
  await fixCreativeTeam(show, { shows: {} });

  assert.deepEqual(show.creativeTeam, [{ name: 'Existing Person', role: 'Director' }]);
});

// BRO-4884: sparse WE revival rows (title + venue + year) got UNKNOWN from both
// models; the prompt must tell them a revival has its source work's plot.
test('buildSynopsisPrompt asks for the source work\'s story on a revival and keeps the wrong-show guard', () => {
  const { buildSynopsisPrompt } = loadWithMocks({ serpQueryImpl: async () => [], ibdbCreativeTeam: [] });
  const prompt = buildSynopsisPrompt({ title: 'King Lear', type: 'play', venue: 'Wyndham\'s Theatre', openingDate: '2023-11-01' });
  assert.match(prompt, /Title: "King Lear" \(2023\)/);
  assert.match(prompt, /revival or new staging of an existing work/);
  assert.match(prompt, /describe its story even when you know nothing about this staging/);
  assert.match(prompt, /Do NOT guess or describe a different same-titled show/);
  assert.doesNotMatch(prompt, /not certain about the plot of THIS specific production/);
});

// Run 37868803406 logged a bare UNKNOWN reply as "no text returned" (the
// sentence trim ran first). Fake the Anthropic reply at https.request.
test('generateSynopsisWithLLM logs UNKNOWN and cut-off replies by their real reason', async () => {
  const https = require('https');
  const { EventEmitter } = require('events');
  const realRequest = https.request;
  const realLog = console.log;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const replies = ['UNKNOWN', 'A king divides his realm between'];
  const logs = [];
  https.request = (_opts, onRes) => {
    const req = new EventEmitter();
    req.setTimeout = () => req; // real ClientRequest API; the code arms an idle timeout (BRO-3840)
    req.write = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      onRes(res);
      res.emit('data', JSON.stringify({ content: [{ type: 'text', text: replies.shift() }] }));
      res.emit('end');
    };
    return req;
  };
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const { generateSynopsisWithLLM } = loadWithMocks({ serpQueryImpl: async () => [], ibdbCreativeTeam: [] });
    assert.equal(await generateSynopsisWithLLM({ title: 'King Lear', type: 'play', venue: 'Wyndham\'s Theatre', openingDate: '2023-11-01' }), null);
  } finally {
    https.request = realRequest;
    console.log = realLog;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
  assert.ok(logs.some(l => /replied UNKNOWN/.test(l)), logs.join('\n'));
  assert.ok(logs.some(l => /no complete sentence: "A king divides his realm between"/.test(l)), logs.join('\n'));
});

// BRO-4884: Opus invented an emo/dead-father plot for Instructions for a
// Teenage Armageddon after Haiku replied UNKNOWN. A fallback plot now needs
// search results that describe the same story.
async function runFallback(judgeReply) {
  return runReplies(['UNKNOWN', 'A teenage girl navigates grief and the emo scene of the mid-2000s after the loss of her father.', judgeReply]);
}

async function runReplies(replyList, extra = {}) {
  const https = require('https');
  const { EventEmitter } = require('events');
  const realRequest = https.request;
  const realLog = console.log;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const invented = 'A teenage girl navigates grief and the emo scene of the mid-2000s after the loss of her father.';
  const replies = [...replyList];
  const prompts = [];
  const logs = [];
  https.request = (_opts, onRes) => {
    const req = new EventEmitter();
    req.setTimeout = () => req; // real ClientRequest API; the code arms an idle timeout (BRO-3840)
    req.write = (body) => prompts.push(JSON.parse(body).messages[0].content);
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      onRes(res);
      res.emit('data', JSON.stringify({ content: [{ type: 'text', text: replies.shift() }] }));
      res.emit('end');
    };
    return req;
  };
  console.log = (...a) => logs.push(a.join(' '));
  const snippets = [{ title: 'Instructions for a Teenage Armageddon review', snippet: 'Eileen, 15, is grieving her sister Olive, who died of anorexia.' }];
  try {
    const { generateSynopsisWithLLM } = loadWithMocks({ serpQueryImpl: async () => snippets, ibdbCreativeTeam: [] });
    const out = await generateSynopsisWithLLM({ title: 'Instructions for a Teenage Armageddon', type: 'play', venue: 'Garrick Theatre', openingDate: '2024-03-14' }, extra);
    return { out, invented, prompts, logs };
  } finally {
    https.request = realRequest;
    console.log = realLog;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
}

test('generateSynopsisWithLLM drops an Opus fallback plot that search results contradict', async () => {
  const { out, prompts, logs } = await runFallback('CONTRADICTED: the results describe a girl grieving her sister');
  assert.equal(out, null);
  assert.match(prompts[2], /died of anorexia/);
  assert.ok(logs.some(l => /dropped, search results CONTRADICTED/.test(l)), logs.join('\n'));
});

test('generateSynopsisWithLLM keeps an Opus fallback plot that search results support', async () => {
  const { out, invented } = await runFallback('SUPPORTED: same premise');
  assert.equal(out, invented);
});

// BRO-5080: Haiku's answer skipped grounding, so its invented plots were saved
// (Rockets and Blue Lights' "Kent pub", Present Laughter's lead as a playwright).
test('generateSynopsisWithLLM grounds a Haiku plot too, and falls back to Opus when it is contradicted', async () => {
  const haikuGuess = 'A grieving teenager joins a punk band and wins a talent contest.';
  const { out, logs } = await runReplies([haikuGuess, 'CONTRADICTED: the results describe a girl grieving her sister', 'UNKNOWN']);
  assert.equal(out, null);
  assert.ok(logs.some(l => /claude-haiku[^:]*: dropped, search results CONTRADICTED/.test(l)), logs.join('\n'));
});

test('generateSynopsisWithLLM does not pay for Opus when search found no plot for the Haiku answer', async () => {
  const { out, prompts } = await runReplies(['A grieving teenager joins a punk band.', 'UNSUPPORTED: no plot in results', 'SHOULD NOT BE USED']);
  assert.equal(out, null);
  assert.equal(prompts.length, 2);
});

test('generateSynopsisWithLLM keeps a Haiku plot that search results support', async () => {
  const haikuPlot = 'Eileen, 15, grieves her sister Olive while trying to hold her family together.';
  const { out } = await runReplies([haikuPlot, 'SUPPORTED: same premise']);
  assert.equal(out, haikuPlot);
});

// BRO-4884: the LLM creative-team path must tie a director to the venue.
// Fake the model's proposal at https.request and record the SERP queries.
test('generateCreativeTeamWithSerpVerification anchors directors to the venue', async () => {
  const https = require('https');
  const { EventEmitter } = require('events');
  const realRequest = https.request;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const grounded = [];
  https.request = (_opts, onRes) => {
    const req = new EventEmitter();
    req.setTimeout = () => req; // real ClientRequest API; the code arms an idle timeout (BRO-3840)
    let body = '';
    req.write = chunk => { body += chunk; };
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      onRes(res);
      // The credit-grounding judge (lib/credit-grounding.js) and the team proposal share callClaudeAPI.
      const isJudge = /checking one theatre credit/.test(body);
      if (isJudge) grounded.push(body);
      res.emit('data', JSON.stringify({ content: [{ type: 'text', text: isJudge ? 'SUPPORTED: result 2 credits him' : '[{"name": "Dominic Cooke", "role": "Director"}, {"name": "Rupert Holmes", "role": "Book"}]' }] }));
      res.emit('end');
    };
    return req;
  };
  const queries = [];
  const serpQueryImpl = async q => {
    queries.push(q);
    return [
      { title: 'Curtains review', snippet: 'Curtains, directed by Dominic Cooke, is a backstage murder mystery.' },
      { title: 'Curtains musical', snippet: 'Curtains, book by Rupert Holmes, music by John Kander.' },
    ];
  };
  try {
    const { generateCreativeTeamWithSerpVerification } = loadWithMocks({ serpQueryImpl, ibdbCreativeTeam: [] });
    const team = await generateCreativeTeamWithSerpVerification({ id: 'curtains-west-end-2019', title: 'Curtains', type: 'musical', venue: "Wyndham's Theatre", openingDate: '2019-12-13' });
    assert.deepEqual((team || []).map(m => m.name), ['Rupert Holmes']);
    assert.ok(queries.some(q => /Wyndham's Theatre/.test(q)), queries.join('\n'));
    assert.equal(grounded.length, 1, 'the surviving writer credit went through the production grounding check');
    assert.match(grounded[0], /Rupert Holmes as Book/);
  } finally {
    https.request = realRequest;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
});

// BRO-447: a tour that cannot inherit a synopsis had no synopsis path (tours
// inherit from tourOf; Wikipedia enrichment skips tours), so five sat empty.
test('daily targets include a not-closed tour that cannot inherit a synopsis', () => {
  const { selectDailyTargets, isSynopsisOnlyTarget } = require('./auto-fix-show-data.js');
  const synopsis = 'A bodyguard is hired to protect a superstar singer from a stalker, and the two fall in love as they face danger together and learn to trust each other.';
  const shows = [
    { id: 'open-show', status: 'open', category: 'broadway', synopsis },
    { id: 'upcoming-broadway', status: 'upcoming', category: 'broadway' },
    { id: 'standalone-upcoming', status: 'upcoming', category: 'tour' },
    { id: 'standalone-open', status: 'open', category: 'tour' },
    { id: 'standalone-closed', status: 'closed', category: 'tour' },
    { id: 'schedule-added-closed', status: 'closed', category: 'tour', discoverySource: 'tour-schedule:tourstoyou' },
    { id: 'standalone-has-synopsis', status: 'upcoming', category: 'tour', synopsis },
    { id: 'parent-with-synopsis', status: 'closed', category: 'broadway', synopsis },
    { id: 'parent-without-synopsis', status: 'closed', category: 'broadway' },
    { id: 'child-will-inherit', status: 'upcoming', category: 'tour', tourOf: 'parent-with-synopsis' },
    { id: 'child-cannot-inherit', status: 'upcoming', category: 'tour', tourOf: 'parent-without-synopsis' },
  ];
  assert.deepEqual(selectDailyTargets(shows).map(s => s.id), ['open-show', 'standalone-upcoming', 'standalone-open', 'schedule-added-closed', 'child-cannot-inherit']);
  assert.deepEqual(selectDailyTargets(shows).filter((s) => isSynopsisOnlyTarget(s)).map(s => s.id), ['standalone-upcoming', 'schedule-added-closed', 'child-cannot-inherit'],
    'an upcoming tour gets only the synopsis step, never creative team / tickets / images');
});

// BRO-3574: daily-mode mass-rewrite circuit breaker.
test('checkDailyStability passes a normal run and aborts a mass rewrite', () => {
  const { checkDailyStability, STABILITY_THRESHOLDS } = require('./auto-fix-show-data.js');
  const quiet = { warn() {}, error() {}, log() {} };
  const ids = (n) => new Set(Array.from({ length: n }, (_, i) => `show-${i}`));
  assert.equal(STABILITY_THRESHOLDS.absoluteChanges, 25);
  // steady state: a handful of fixes out of ~60 targets
  assert.equal(checkDailyStability(ids(3), 60, { snapshotPath: null, log: quiet }).ok, true);
  // percent breach: 13/30 = 43% > 40%
  assert.equal(checkDailyStability(ids(13), 30, { snapshotPath: null, log: quiet }).ok, false);
  // absolute breach: 26 > 25 even when the percent is low
  assert.equal(checkDailyStability(ids(26), 200, { snapshotPath: null, log: quiet }).ok, false);
  // explicit --force bypass is allowed but reported
  const forced = checkDailyStability(ids(40), 60, { force: true, snapshotPath: null, log: quiet });
  assert.equal(forced.ok, true);
  assert.equal(forced.bypass, 'force');
});

// BRO-5455: the all-or-nothing stability guard discarded every daily run once
// 25+ shows were fixable, so the backlog never drained.
test('dailyFixBudget never exceeds either stability-guard threshold', () => {
  const { dailyFixBudget, checkDailyStability, DAILY_FIX_BUDGET, STABILITY_THRESHOLDS } = require('./auto-fix-show-data.js');
  assert.ok(DAILY_FIX_BUDGET <= STABILITY_THRESHOLDS.absoluteChanges);
  for (const n of [0, 1, 3, 10, 49, 50, 304, 5000]) {
    const b = dailyFixBudget(n);
    assert.ok(b >= 0 && b <= DAILY_FIX_BUDGET, `budget ${b} for ${n}`);
    if (b > 0) {
      const ids = new Set(Array.from({ length: b }, (_, i) => `s${i}`));
      const guard = checkDailyStability(ids, n, { snapshotPath: null, log: { log() {}, warn() {}, error() {} } });
      assert.equal(guard.ok, true, `a full budget of ${b} on ${n} candidates must pass the guard`);
    }
  }
  assert.equal(dailyFixBudget(304), DAILY_FIX_BUDGET);
});

test('prioritizeDailyTargets puts bad/missing synopsis first, keeping source order', () => {
  const { prioritizeDailyTargets } = require('./auto-fix-show-data.js');
  const good = (id) => ({ id, title: id, synopsis: 'A widowed baker in 1950s Naples takes in a runaway, and the two of them rebuild the family shop while the town gossips about where the boy came from.' });
  const bad = (id) => ({ id, title: id, synopsis: '' });
  const out = prioritizeDailyTargets([good('a'), bad('b'), good('c'), bad('d')]).map(s => s.id);
  assert.deepEqual(out, ['b', 'd', 'a', 'c']);
  assert.deepEqual(prioritizeDailyTargets(undefined), []);
});

test('resolveTodayTixInfo falls back to the id the show record carries (BRO-5755)', () => {
  const { resolveTodayTixInfo } = require('./auto-fix-show-data.js');
  const ids = { shows: { 'listed-2026': { id: 111, slug: 'listed', market: 'nyc' } } };
  // In the ids file: the file row wins.
  assert.deepEqual(resolveTodayTixInfo({ id: 'listed-2026', slug: 'listed', todaytixId: 999 }, ids), { id: 111, slug: 'listed', market: 'nyc' });
  // Only on the record (jenufa-off-broadway-2026's shape): use it, so the cron fetches TodayTix.
  assert.deepEqual(resolveTodayTixInfo({ id: 'jenufa-off-broadway-2026', slug: 'jenufa-off-broadway', todaytixId: 48540 }, ids), { id: 48540, slug: null });
  // Neither: nothing to fetch.
  assert.equal(resolveTodayTixInfo({ id: 'nothing-2026', slug: 'nothing' }, ids), null);
  assert.equal(resolveTodayTixInfo({ id: 'nothing-2026' }, { shows: {} }), null);
  assert.equal(resolveTodayTixInfo({ id: 'nothing-2026', todaytixId: 5 }, undefined).id, 5);
});

test('thin synopses are upgraded only with a complete candidate and healthy synopses are left alone', async () => {
  const { fixSynopsis, prioritizeDailyTargets } = require('./auto-fix-show-data.js');
  const thin = 'A new musical celebrating the life and music of Bobby Darin.';
  const complete = 'A young musician finds his voice in a crowded city, building a career from small clubs to the stage. Along the way, he meets a singer who challenges his ambitions and changes the course of his life.';
  const healthy = `${complete} As their lives unfold, the couple must decide what success means to them and the people they love.`;
  const show = { id: 'just-in-time-2025', title: 'Just in Time', status: 'open', synopsis: thin, todaytixId: 123 };
  let calls = 0;
  const fetchTodayTix = async (_show, info) => { calls++; assert.equal(info.id, 123); return { text: complete, trusted: true }; };
  await fixSynopsis(show, { shows: {} }, { fetchTodayTix });
  assert.equal(calls, 1);
  assert.equal(show.synopsis, complete);
  assert.deepEqual(prioritizeDailyTargets([{ ...show, id: 'healthy', synopsis: healthy }, { ...show, synopsis: thin }]).map(s => s.id), [show.id, 'healthy']);
  const unchanged = { ...show, synopsis: healthy };
  await fixSynopsis(unchanged, {}, { fetchTodayTix });
  assert.equal(calls, 1);
  assert.equal(unchanged.synopsis, healthy);
  const rejected = { ...show, synopsis: thin };
  await fixSynopsis(rejected, {}, { fetchTodayTix: async () => ({ text: 'A singer finds his voice while building a career in the city.', trusted: true }), generate: async () => null });
  assert.equal(rejected.synopsis, thin);
  const missing = { ...show, synopsis: thin };
  await fixSynopsis(missing, {}, { fetchTodayTix: async () => ({ text: null, trusted: false }), generate: async () => null });
  assert.equal(missing.synopsis, thin);
});

test('BRO-8138: a venue-page synopsis fills a show TodayTix cannot, and a rejected one is not saved', async () => {
  const { fixSynopsis } = require('./auto-fix-show-data.js');
  const complete = 'Two sisters return to their childhood home in Pitlochry to settle their late mother\'s affairs, and find the secrets she left behind. A new play about memory, land and what families owe each other.';
  const none = async () => ({ text: null, trusted: false });
  const show = { id: 'ill-be-seeing-you-pitlochry-festival-regional-2026', title: "I'll Be Seeing You", status: 'open', synopsis: null };
  let asked = 0;
  await fixSynopsis(show, {}, { fetchTodayTix: none, fetchVenue: async (s) => { asked++; assert.equal(s.id, show.id); return { text: complete, trusted: true }; }, generate: async () => null, venuePages: true });
  assert.equal(asked, 1);
  assert.equal(show.synopsis, complete);
  assert.equal(show.synopsisSource, 'venue-page');
  const bad = { ...show, synopsis: null, synopsisSource: undefined };
  await fixSynopsis(bad, {}, { fetchTodayTix: none, fetchVenue: async () => ({ text: 'I do not have enough information about this production to write a synopsis for it, sorry about that.', trusted: true }), generate: async () => null, venuePages: true });
  assert.equal(bad.synopsis, null);
});

test('BRO-8138: fetchSynopsisFromVenuePage reads own pages only, drops site boilerplate, searches once, and pays nothing without a verifier', async () => {
  const { fetchSynopsisFromVenuePage, fixSynopsis } = require('./auto-fix-show-data.js');
  const story = 'Two sisters return to their childhood home in Pitlochry to settle their late mother\'s affairs, and find the secrets she left behind. A new play about memory, land and what families owe each other.';
  const boiler = 'Pitlochry Festival Theatre is Scotland\'s Theatre in the Hills, producing new drama and classic plays every summer and autumn in the heart of Highland Perthshire.';
  const pg = (desc) => `<title>I'll Be Seeing You</title><meta property="og:description" content="${desc}"><h1>I'll Be Seeing You</h1>`;
  const show = { id: 'x-regional-2026', title: "I'll Be Seeing You", venue: 'Pitlochry Festival Theatre', status: 'open', ticketLinks: [{ platform: 'Venue Box Office', url: 'https://pitlochryfestivaltheatre.com/whats-on/ill-be-seeing-you' }, { platform: 'TodayTix', url: 'https://www.todaytix.com/x' }] };
  const asked = [];
  const site = { 'https://pitlochryfestivaltheatre.com/whats-on/ill-be-seeing-you': pg(story), 'https://pitlochryfestivaltheatre.com/': `<title>Home</title><meta name="description" content="${boiler}">` };
  const fetchHtml = async (u) => { asked.push(u); if (!site[u]) throw new Error('404'); return site[u]; };
  const never = async () => { throw new Error('search must not run'); };
  assert.deepEqual(await fetchSynopsisFromVenuePage(show, { fetchHtml, search: never }), { text: story, texts: [story], trusted: false });
  assert.ok(!asked.some(u => /todaytix/.test(u)), 'aggregator link never fetched');
  // venue boilerplate on the show page is dropped, and one search then runs
  site['https://pitlochryfestivaltheatre.com/whats-on/ill-be-seeing-you'] = pg(boiler);
  site['https://pitlochryfestivaltheatre.com/'] = `<title>Home</title><meta name="description" content="${boiler}">`;
  let searches = 0;
  const search = async (q) => { searches++; assert.equal(q, '"I\'ll Be Seeing You" "Pitlochry Festival Theatre"'); return [{ url: 'https://www.nytimes.com/review' }, { url: 'https://www.todaytix.com/y' }]; };
  assert.deepEqual(await fetchSynopsisFromVenuePage(show, { fetchHtml, search }), { text: null, texts: [], trusted: false });
  assert.equal(searches, 1);
  // no verifier: nothing fetched at all
  const before = asked.length;
  assert.deepEqual(await fetchSynopsisFromVenuePage(show, { fetchHtml, search: never, canVerify: false }), { text: null, trusted: false });
  assert.equal(asked.length, before);
  // fixSynopsis skips the venue step for closed shows and in the backfill
  let calls = 0;
  const fetchVenue = async () => { calls++; return { text: story, trusted: true }; };
  const none = async () => ({ text: null, trusted: false });
  await fixSynopsis({ ...show, status: 'closed', synopsis: null }, {}, { fetchTodayTix: none, fetchVenue, generate: async () => null, venuePages: true });
  await fixSynopsis({ ...show, synopsis: null }, {}, { fetchTodayTix: none, fetchVenue, generate: async () => null, venuePages: false });
  assert.equal(calls, 0);
});

test('BRO-8138: a rejected first venue-page candidate does not hide a later one, and each page is fetched once', async () => {
  const { fetchSynopsisFromVenuePage } = require('./auto-fix-show-data.js');
  const pg = (d) => `<title>Big Play</title><meta property="og:description" content="${d}"><h1>Big Play</h1>`;
  const a = 'A widow returns to her late husband\'s fishing village and discovers the boat he never finished, and the debts that tied him to everyone she thought she knew.';
  const b = 'Three strangers share a night train across the Highlands and each carries a letter they have promised not to open until the final station is reached.';
  const site = { 'https://one.example.org/big-play': pg(a), 'https://two.example.org/big-play': pg(b), 'https://one.example.org/': '<title>Home</title>', 'https://two.example.org/': '<title>Home</title>' };
  const asked = [];
  const r = await fetchSynopsisFromVenuePage({ title: 'Big Play', ticketLinks: [{ url: 'https://one.example.org/big-play' }, { url: 'https://two.example.org/big-play' }] }, { fetchHtml: async (u) => { asked.push(u); return site[u]; }, search: async () => { throw new Error('no search'); } });
  assert.deepEqual(r.texts, [a, b]);
  assert.equal(asked.filter(u => u.endsWith('/big-play')).length, 2);
});

// BRO-7833: new regional works are unknown to both models, so the production's
// own listing page (discovery's evidenceUrls) must reach the writer prompt and
// the grounding judge as evidence.
test('generateSynopsisWithLLM writes from the production page text and grounds against it', async () => {
  const https = require('https');
  const { EventEmitter } = require('events');
  const realRequest = https.request;
  const realLog = console.log;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const plot = 'Two actors navigate an ever-shifting relationship backstage during the holidays, trying to keep their private lives offstage.';
  const replies = [plot, 'SUPPORTED: the listing page describes this premise'];
  const prompts = [];
  https.request = (_opts, onRes) => {
    const req = new EventEmitter();
    req.setTimeout = () => req;
    req.write = (body) => prompts.push(JSON.parse(body).messages[0].content);
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      onRes(res);
      res.emit('data', JSON.stringify({ content: [{ type: 'text', text: replies.shift() }] }));
      res.emit('end');
    };
    return req;
  };
  console.log = () => {};
  const fetched = [];
  try {
    const { generateSynopsisWithLLM } = loadWithMocks({ serpQueryImpl: async () => [], ibdbCreativeTeam: [] });
    const show = {
      title: 'All the World', type: 'play', venue: 'Northlight Theatre, Evanston, IL', openingDate: '2026-11-20', category: 'regional',
      evidenceUrls: ['https://www.theatreinchicago.com/all-the-world/13594/'],
    };
    const out = await generateSynopsisWithLLM(show, {
      fetchHtml: async (u) => { fetched.push(u); return '<title>All the World | Northlight</title><meta name="description" content="Two actors find themselves in an ever-shifting relationship during the most emotionally charged time of the year: the holidays.">'; },
    });
    assert.equal(out, plot);
  } finally {
    https.request = realRequest;
    console.log = realLog;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
  assert.deepEqual(fetched, ['https://www.theatreinchicago.com/all-the-world/13594/']);
  assert.match(prompts[0], /own listing page[\s\S]*ever-shifting relationship/);
  // SERP returned nothing, yet the judge still saw the page as evidence (no NO_RESULTS drop)
  assert.match(prompts[1], /this production's own listing page[\s\S]*ever-shifting relationship/);
});

// BRO-9414: review excerpts reach the writer prompt and the judge; a synopsis repeating review wording is dropped.
test('generateSynopsisWithLLM uses review excerpts as evidence for writer and judge', async () => {
  const reviews = [{ title: 'r', snippet: 'REVIEWTEXT Eileen grieves her sister Olive.' }];
  const { out, prompts } = await runReplies(['Eileen, a fifteen-year-old, grieves her older sister Olive after a long illness. Over one summer she learns to live with the loss and to speak about it with her family.', 'SUPPORTED: matches'], { loadReviews: () => reviews, copies: () => false });
  assert.equal(out, 'Eileen, a fifteen-year-old, grieves her older sister Olive after a long illness. Over one summer she learns to live with the loss and to speak about it with her family.');
  assert.match(prompts[0], /REVIEWTEXT/);
  assert.match(prompts[1], /REVIEWTEXT/);
});

test('generateSynopsisWithLLM drops a synopsis that copies review wording', async () => {
  const reviews = [{ title: 'r', snippet: 'REVIEWTEXT' }];
  const { out, logs } = await runReplies(['A copied sentence here.', 'Another copied sentence.'], { loadReviews: () => reviews, copies: () => true });
  assert.equal(out, null);
  assert.ok(logs.some(l => /repeats review wording/.test(l)), logs.join('\n'));
});

// BRO-9542 class guard: the opening-night checklist (+-2d of openingDate) must never
// be the first thing to notice an empty synopsis. Reverting isOpeningSoon in
// selectDailyTargets makes this fail.
test('daily targets include a not-yet-open show opening within the lookahead (synopsis only)', () => {
  const { selectDailyTargets, isSynopsisOnlyTarget, SYNOPSIS_LOOKAHEAD_DAYS } = require('./auto-fix-show-data.js');
  const { isPlaceholderSynopsis } = require('./lib/opening-night-completeness.js');
  const now = Date.parse('2026-12-18T12:00:00Z');
  const day = n => new Date(now + n * 86400000).toISOString().slice(0, 10);
  const good = 'A bodyguard is hired to protect a superstar singer from a stalker, and the two fall in love as they face danger together and learn to trust each other.';
  const shows = [
    { id: 'ob-soon', status: 'upcoming', category: 'off-broadway', openingDate: day(5) },
    { id: 'we-announced-soon', status: 'announced', category: 'off-west-end', openingDate: day(SYNOPSIS_LOOKAHEAD_DAYS - 1) },
    { id: 'far-future', status: 'upcoming', category: 'off-broadway', openingDate: day(60) },
    { id: 'soon-has-synopsis', status: 'upcoming', category: 'off-broadway', openingDate: day(5), synopsis: good },
    { id: 'no-date', status: 'upcoming', category: 'off-broadway' },
  ];
  const ids = selectDailyTargets(shows, now).map(s => s.id);
  assert.deepEqual(ids, ['ob-soon', 'we-announced-soon']);
  assert.ok(selectDailyTargets(shows, now).every(s => isSynopsisOnlyTarget(s, now)), 'not-yet-open shows get only the synopsis step');
  // Everything the checker would flag within its window is inside the lookahead.
  for (const s of shows.filter(s => s.openingDate && isPlaceholderSynopsis(s.synopsis) && Date.parse(s.openingDate) - now <= 2 * 86400000)) {
    assert.ok(ids.includes(s.id), `${s.id} would alert without being tried`);
  }
});

// BRO-7976: the synopsis writer reads stored reviews as evidence (BRO-9414).
// check-show-freshness.yml ran it without them for weeks: every regional
// synopsis came back UNKNOWN. Every workflow that runs it must check them out.
test('BRO-7976: every workflow running auto-fix-show-data.js checks out the review texts', async () => {
  const fsm = await import('node:fs');
  const dir = new URL('../.github/workflows/', import.meta.url);
  const runners = fsm.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))
    .map((f) => [f, fsm.readFileSync(new URL(f, dir), 'utf8')])
    .filter(([, wf]) => /node scripts\/auto-fix-show-data\.js/.test(wf));
  assert.ok(runners.length >= 2, `expected the daily and backfill runners, found ${runners.map(([f]) => f)}`);
  for (const [f, wf] of runners) {
    const co = wf.indexOf('uses: ./.github/actions/checkout-review-texts');
    assert.ok(co >= 0, `${f} runs auto-fix-show-data.js without review texts`);
    assert.ok(co < wf.search(/node scripts\/auto-fix-show-data\.js/), `${f} checks out review texts only after running auto-fix-show-data.js`);
  }
});

// BRO-9542: the show's own page, found by the venue search, reaches the writer
// when its declared description is too thin to use as the synopsis itself.
test('BRO-9542: fixSynopsis hands the found venue page to the writer, and the writer uses it', async () => {
  const page = { url: 'https://example.org/show', text: 'OWNPAGETEXT Follow our heroine as she embarks on a magical adventure to save the love of her life.' };
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  try {
    const { fixSynopsis } = loadWithMocks({ serpQueryImpl: async () => [], ibdbCreativeTeam: [] });
    let got;
    await fixSynopsis({ id: 'x-regional-2026', title: 'X', status: 'open', synopsis: null }, {}, {
      fetchTodayTix: async () => ({ text: null, trusted: false }),
      fetchVenue: async () => ({ text: null, texts: [], trusted: false, page }),
      generate: async (_s, opts) => { got = opts; return null; },
      venuePages: true,
    });
    assert.equal(got.foundPage, page);
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
  const { prompts } = await runReplies(['UNKNOWN', 'UNKNOWN'], { foundPage: page });
  assert.match(prompts[0], /OWNPAGETEXT/);
});
