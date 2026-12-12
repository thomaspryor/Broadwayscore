import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { summarizeFilerCloseRates, fetchFilerCards, makeFilerEvidenceVerifier, printFilerCloseRates } = require('./filer-close-rates.js');
const now = new Date('2026-11-28T12:00:00Z');
const proof = 'PR-EVIDENCE: merged deployed checked (https://github.com/thomaspryor/Broadwayscore/commit/a1234567890)';
const card = (id, overrides = {}) => ({
  identifier: `BRO-${id}`, createdAt: '2026-11-15T12:00:00Z', completedAt: null,
  description: 'Filed by: audit-one (kind: regression)', state: { name: 'Todo', type: 'unstarted' },
  comments: { nodes: [], pageInfo: { hasNextPage: false } }, ...overrides,
});
const done = (id, overrides = {}) => card(id, {
  state: { name: 'Done', type: 'completed' }, completedAt: '2026-11-16T12:00:00Z',
  comments: { nodes: [{ body: proof, createdAt: '2026-11-16T12:00:00Z' }], pageInfo: { hasNextPage: false } },
  ...overrides,
});
const connection = (nodes, hasNextPage = false, endCursor = null) => ({ issues: { nodes, pageInfo: { hasNextPage, endCursor } } });
const summarize = (cards, verifyEvidence = () => ({ verified: true })) => summarizeFilerCloseRates(cards, { now, verifyEvidence });

test('only verified, issue-attributed landings count; a Done state alone is unknown', async () => {
  const calls = [];
  const result = await summarize([done(1), done(2), done(3), card(4)], (ref, id) => {
    calls.push([ref.body, id]);
    return { verified: id === 'BRO-1' ? true : id === 'BRO-2' ? false : null };
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[0][1], 'BRO-1');
  assert.match(calls[0][0], /a1234567890/);
  assert.deepEqual(result.bySource[0], {
    source: 'audit-one', filed: 4, completed: 3, landed: 1, unverified: 1,
    protected: false, synthetic: false, examples: ['BRO-1', 'BRO-2', 'BRO-3'], landRate: null, below25Percent: null,
  });
});

test('threshold is strictly below 25%; digest-autofix stays protected', async () => {
  const cards = [done(1), card(2), card(3), card(4)];
  assert.equal((await summarize(cards)).bySource[0].below25Percent, false);
  cards.push(card(5));
  assert.equal((await summarize(cards)).bySource[0].landRate, 0.2);
  assert.equal((await summarize(cards)).bySource[0].below25Percent, true);
  const protectedRow = (await summarize([card(6, { description: 'Filed by: digest-autofix' })])).bySource[0];
  assert.equal(protectedRow.protected, true);
  assert.equal(protectedRow.landRate, 0);
});

test('synthetic probe filers are never a shutdown candidate (e2e-canary cancels its own cards, 0 of 36 landed on 2026-12-09)', async () => {
  const cards = [1, 2, 3, 4].map((n) => card(n, { description: 'Filed by: e2e-canary', state: { name: 'Canceled', type: 'canceled' } }));
  const row = (await summarize(cards)).bySource[0];
  assert.equal(row.source, 'e2e-canary');
  assert.equal(row.synthetic, true);
  assert.equal(row.landRate, 0);
  assert.equal(row.below25Percent, null, 'a canary that cancels its own cards must not read as a dead filer');
  // A real filer with the same numbers is still measured.
  const real = (await summarize(cards.map((c) => ({ ...c, description: 'Filed by: audit-one' })))).bySource[0];
  assert.equal(real.synthetic, false);
  assert.equal(real.below25Percent, true);
});

test('requires attribution footers, never guesses a filer from a BSC Daily title', async () => {
  const result = await summarize([
    card(1, { title: 'BSC Daily: review gap', description: '' }),
    card(2, { description: 'Filed by: unknown' }),
    card(3, { description: 'Filed by: explicit-source' }),
  ]);
  assert.equal(result.unattributed, 2);
  assert.deepEqual(result.bySource.map(r => r.source), ['explicit-source']);
});

test('14-day cohort includes both boundaries and excludes old and future filings', async () => {
  const result = await summarize([
    card(1, { createdAt: '2026-11-14T11:59:59.999Z' }),
    card(2, { createdAt: '2026-11-14T12:00:00Z' }),
    card(3, { createdAt: now.toISOString() }),
    card(4, { createdAt: '2026-11-28T12:00:00.001Z' }),
  ]);
  assert.equal(result.total, 2);
  assert.equal(result.outsideWindow, 2);
  assert.equal(result.bySource[0].filed, 2);
  assert.match(result.cohort, /younger cards/);
});

test('missing, incomplete, future and unreadable completion evidence suppresses the rate', async () => {
  for (const overrides of [
    { comments: { nodes: [], pageInfo: { hasNextPage: false } } },
    { comments: { nodes: [{ body: proof }], pageInfo: { hasNextPage: true } } },
    { comments: { nodes: [{ body: proof }] } },
    { completedAt: null },
    { completedAt: '2026-11-14T00:00:00Z' },
    { completedAt: '2026-11-29T00:00:00Z' },
  ]) {
    const r = await summarize([done(1, overrides)], () => { assert.fail('must not verify incomplete evidence'); });
    assert.equal(r.bySource[0].landRate, null);
  }
  const r = await summarize([done(1)], () => { throw new Error('GitHub unavailable'); });
  assert.equal(r.bySource[0].below25Percent, null);
});

test('uses the latest corrected evidence in chronologically sorted comments', async () => {
  const c = done(1, { comments: { pageInfo: { hasNextPage: false }, nodes: [
    { body: proof.replace('a1234567890', 'b1234567890'), createdAt: '2026-11-17T12:00:00Z' },
    { body: proof, createdAt: '2026-11-16T12:00:00Z' },
  ] } });
  const r = await summarize([c], (ref) => {
    assert.match(ref.body, /b1234567890/);
    return { verified: true };
  });
  assert.equal(r.bySource[0].landed, 1);
});

test('canceled and reopened cards stay in the denominator, without becoming landed', async () => {
  const r = await summarize([
    done(1, { state: { name: 'Canceled', type: 'canceled' } }),
    done(2, { state: { name: 'In Progress', type: 'started' } }),
  ], () => { assert.fail('not completed'); });
  assert.equal(r.bySource[0].filed, 2);
  assert.equal(r.bySource[0].landed, 0);
});

test('rejects duplicate, undated and unidentified records instead of shrinking the denominator', async () => {
  for (const cards of [[card(1), card(1)], [card(1, { createdAt: null })], [card(1, { identifier: null })]]) {
    await assert.rejects(summarize(cards), /duplicate card|missing identifier/);
  }
});

test('missing or novel workflow states cannot look like measured zero landings', async () => {
  for (const state of [null, { name: 'Done' }, { type: 'new-state' }]) {
    const r = await summarize([card(1, { state })]);
    assert.equal(r.bySource[0].unverified, 1);
    assert.equal(r.bySource[0].landRate, null);
  }
});

test('fetch reads the full created cohort, including archived and open cards', async () => {
  const calls = [];
  const cards = await fetchFilerCards({ now, graphql: async (query, vars, opts) => {
    assert.match(query, /includeArchived: true/);
    assert.match(query, /comments\(first: 50/);
    assert.equal(vars.filter.createdAt.gte, '2026-11-14T12:00:00.000Z');
    assert.equal(vars.filter.state, undefined);
    assert.equal(opts.maxAttempts, 2);
    calls.push(vars.after);
    return vars.after ? connection([done(2)]) : connection([card(1)], true, 'next');
  } });
  assert.deepEqual(calls, [null, 'next']);
  assert.equal(cards.length, 2);
});

test('missing pages, cursors, pageInfo and transport errors never become a complete report', async () => {
  for (const response of [
    { issues: { nodes: [] } }, connection([], true), connection([], true, 'repeated'),
  ]) {
    await assert.rejects(fetchFilerCards({ now, maxPages: 2, graphql: async () => response }), /malformed|cursor|page cap/);
  }
  await assert.rejects(fetchFilerCards({ now, maxPages: 1, graphql: async () => connection([], true, 'next') }), /page cap/);
  const lines = [];
  assert.equal(await printFilerCloseRates({ now, log: line => lines.push(line), graphql: async () => { throw new Error('offline'); } }), 3);
  assert.deepEqual(lines, ['UNVERIFIABLE: offline']);
});

test('remote verifier checks actual main ancestry and card attribution, sharing cached evidence', (t) => {
  const calls = [];
  let gitReads = 0;
  t.mock.method(require('./git-proc-guard.js'), 'runGitOrThrow', () => { gitReads++; throw new Error('local git unavailable'); });
  const verify = makeFilerEvidenceVerifier({ cwd: '/nonexistent-bro-5673', originRepo: 'thomaspryor/Broadwayscore', httpGetJson: url => {
    calls.push(url);
    return { status: 'behind', merge_base_commit: { commit: { message: 'fix BRO-1' } } };
  } });
  const ref = { body: proof };
  assert.equal(verify(ref, 'BRO-1').verified, true);
  assert.notEqual(verify(ref, 'BRO-2').verified, true);
  assert.equal(verify(ref, 'BRO-1').verified, true);
  assert.equal(calls.length, 1);
  assert.equal(gitReads, 0, 'remote reporting must not trigger local git lazy fetches');
});

test('foreign, unlanded and unknown evidence never produces a landing', () => {
  for (const status of ['ahead', 'diverged', undefined]) {
    const verify = makeFilerEvidenceVerifier({ cwd: '/nonexistent-bro-5673', originRepo: 'thomaspryor/Broadwayscore', httpGetJson: () => ({ status }) });
    assert.notEqual(verify({ body: proof }, 'BRO-1').verified, true);
  }
  const verify = makeFilerEvidenceVerifier({ originRepo: 'thomaspryor/Broadwayscore', httpGetJson: () => { assert.fail('foreign repo'); } });
  assert.notEqual(verify({ body: proof.replace('thomaspryor/Broadwayscore', 'somewhere/else') }, 'BRO-1').verified, true);
});

test('remote evidence requests are capped and become unknown after the cap', () => {
  let calls = 0;
  const verify = makeFilerEvidenceVerifier({ originRepo: 'thomaspryor/Broadwayscore', httpGetJson: () => {
    calls++;
    return { status: 'ahead' };
  } });
  for (let i = 0; i < 201; i++) {
    const ref = { body: proof.replace('a1234567890', `a${String(i).padStart(10, '0')}`) };
    assert.notEqual(verify(ref, `BRO-${i}`).verified, true);
  }
  assert.equal(calls, 200);
});

test('PR merge commits and sibling data commits use the shared evidence rules', () => {
  const reads = [];
  const verify = makeFilerEvidenceVerifier({ cwd: '/nonexistent-bro-5673', originRepo: 'thomaspryor/Broadwayscore', httpGetJson: url => {
    reads.push(url);
    if (url.endsWith('/pulls/7')) return { merged: true, merge_commit_sha: 'a1234567890', title: 'fix BRO-7' };
    return { status: 'behind', merge_base_commit: { commit: { message: 'fix BRO-7' } } };
  } });
  assert.equal(verify({ body: 'merged https://github.com/thomaspryor/Broadwayscore/pull/7' }, 'BRO-7').verified, true);
  assert.equal(reads.length, 2);
  assert.equal(verify({ body: proof.replace('Broadwayscore', 'broadway-review-texts') }, 'BRO-7').verified, true);
  assert.equal(reads.length, 3);
});

test('printer emits counts and identifiers only, not private descriptions or comments', async () => {
  const lines = [];
  assert.equal(await printFilerCloseRates({ now, log: line => lines.push(line),
    graphql: async () => connection([done(1)]), verifyEvidence: () => ({ verified: true }),
  }), 0);
  const r = JSON.parse(lines[0]);
  assert.equal(r.bySource[0].landRate, 1);
  assert.doesNotMatch(lines[0], /PR-EVIDENCE|github.com|regression/);
  assert.match(r.purpose, /not evidence.*complete/);
});
