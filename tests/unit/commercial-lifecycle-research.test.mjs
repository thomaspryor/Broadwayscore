import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { lifecycleCandidates, isLifecycleTrigger, completeLifecycle } = require('../../scripts/lib/commercial-lifecycle');
const { lifecyclePendingRow, researchLifecycle, citedAnalysis } = require('../../scripts/lib/commercial-lifecycle-research');
const { addToQueue } = require('../../scripts/lib/commercial-queue');
const { requiresHumanReview } = require('../../scripts/lib/commercial-apply-gate');
const show = { id: 'show-2026', slug: 'show', title: 'Show', category: 'broadway', status: 'open', openingDate: '2026-09-09' };
const today = '2026-12-08';
const source = 'https://www.playbill.com/article/production-costs';
const figure = { amount: 900000, sourceType: 'trade', url: source, title: 'Producer interview', quote: 'Weekly costs are $900,000.', date: '2026-12-08' };

test('RULE21: queue and merge dependency graphs stay free of research credentials and metering', () => {
  const { collectTransitiveSource } = require('../../scripts/lib/workflow-secret-scan');
  const root = fileURLToPath(new URL('../../', import.meta.url));
  for (const lib of ['commercial-queue.js', 'merge-commercial-data.js']) {
    const graph = collectTransitiveSource(path.join(root, 'scripts/lib', lib), { maxFiles: 1000 });
    const forbidden = graph.match(/GEMINI_API_KEY|gemini-usage-ledger|llm-usage-install/);
    assert.equal(forbidden?.[0], undefined, `${lib} must not pull in research credentials or metering`);
  }
});

test('RULE21: announcement is researched before closing, day 90 is bounded and market gated', () => {
  assert.deepEqual(lifecycleCandidates([show], {}, {}, today), [{ slug: 'show', trigger: 'day-90:2026-09-09' }]);
  assert.deepEqual(lifecycleCandidates([{ ...show, closingDate: '2027-01-03' }], {}, {}, today), [{ slug: 'show', trigger: 'closing-announcement:2027-01-03' }]);
  for (const changes of [{ openingDate: '2026-09-10' }, { openingDate: '2026-01-01' }, { category: 'off-broadway' }, { category: 'west-end' }, { status: 'closed' }]) {
    assert.deepEqual(lifecycleCandidates([{ ...show, ...changes }], {}, {}, today), []);
  }
  assert.deepEqual(lifecycleCandidates([show], { shows: { show: { recouped: true } } }, {}, today), []);
});

test('durable completion dedupes runs, survives legacy queues, and allows a later closing event', () => {
  let q = addToQueue({}, ['show'], 'day-90:2026-09-09');
  q = addToQueue(q, ['show'], 'closing');
  assert.equal(q.triggers.show, 'day-90:2026-09-09');
  q = completeLifecycle(q, 'show', q.triggers.show, today);
  q = addToQueue(q, ['another'], 'pre-opening');
  assert.deepEqual(lifecycleCandidates([show], {}, q, today), []);
  assert.equal(lifecycleCandidates([{ ...show, closingDate: '2027-01-03' }], {}, q, today).length, 1);
  assert.equal(q.shows.includes('show'), false);
  assert.equal(isLifecycleTrigger('closing'), false);
});

test('the prompt asks the question first, JSON last (a JSON-first prompt never searched, BRO-9171)', async () => {
  let prompt = '';
  await researchLifecycle(show, { apiKey: 'test', fetchImpl: async (_u, opts) => { prompt = JSON.parse(opts.body).contents[0].parts[0].text;
    return { ok: true, json: async () => ({ usageMetadata: { promptTokenCount: 1 }, candidates: [{ finishReason: 'STOP', groundingMetadata: { webSearchQueries: ['q'] },
      content: { parts: [{ text: 'Prose.\n```json\n{"capitalization":null,"weeklyRunningCost":null}\n```' }] } }] }) }; } });
  assert.match(prompt, /^Search the web/);
  assert.ok(prompt.indexOf('fenced json block') > prompt.indexOf('cite the source page'));
});

test('only grounded cited figures survive, with no approval or recoupment injected by the model', () => {
  const answer = { weeklyRunningCost: figure, capitalization: { ...figure, url: 'https://made-up.example/report' }, requiresHumanReview: false, recouped: true };
  const got = citedAnalysis(answer, new Set([source]));
  assert.equal(got.weeklyRunningCost, 900000);
  assert.equal(got.capitalization, undefined);
  assert.equal(got.recouped, undefined);
  assert.equal(got.requiresHumanReview, true);
  for (const changes of [{ sourceType: 'reddit' }, { quote: '' }, { amount: '900000' }, { url: 'https://broadwayscorecard.com/biz' }]) {
    assert.equal(citedAnalysis({ weeklyRunningCost: { ...figure, ...changes } }, new Set([source, changes.url])).noData, true);
  }
});

test('Gemini request enables grounded search; result always becomes a held pending row', async () => {
  const commercial = { weeklyRunningCost: 500000 };
  const original = structuredClone(commercial);
  const result = await researchLifecycle(show, { apiKey: 'test', fetchImpl: async (_url, opts) => {
    assert.deepEqual(JSON.parse(opts.body).tools, [{ google_search: {} }]);
    return { ok: true, json: async () => ({ usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 }, candidates: [{
      content: { parts: [{ text: JSON.stringify({ weeklyRunningCost: figure, capitalization: null }) }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: source } }], webSearchQueries: ['production costs'] },
    }] }) };
  } });
  assert.equal(result.analysis.weeklyRunningCost, 900000);
  assert.ok(result.cost > 0);
  const row = lifecyclePendingRow(result.analysis, show, 'day-90:2026-09-09', null, today);
  assert.equal(row.requiresHumanReview, true);
  assert.ok(requiresHumanReview(row));
  assert.deepEqual(commercial, original);
  assert.equal(row.researchAttempts, 1);
});

test('missing credentials or HTTP failure cannot produce a completed milestone', async () => {
  await assert.rejects(researchLifecycle(show, { apiKey: '' }), /GEMINI_API_KEY/);
  await assert.rejects(researchLifecycle(show, { apiKey: 'test', fetchImpl: async () => ({ ok: false, status: 429 }) }), /HTTP 429/);
});


test('queue merges retain receipts and unconsumed lifecycle work in both directions', () => {
  const { mergeResearchQueue } = require('../../scripts/lib/merge-commercial-data');
  const trigger = 'day-90:2026-09-09';
  const old = { shows: ['show'], triggers: { show: trigger }, updatedAt: '2026-12-08' };
  const done = completeLifecycle(old, 'show', trigger, '2026-12-09');
  done.updatedAt = '2026-12-09';
  for (const [ours, remote] of [[old, done], [done, old]]) {
    const { merged } = mergeResearchQueue(ours, remote);
    assert.equal(merged.shows.includes('show'), false);
    assert.ok(merged.lifecycleCompleted.show[trigger]);
  }
  const legacyClear = { shows: [], updatedAt: '2026-12-10' };
  for (const [ours, remote] of [[old, legacyClear], [legacyClear, old]]) {
    const { merged } = mergeResearchQueue(ours, remote);
    assert.deepEqual(merged.shows, ['show']);
    assert.equal(merged.triggers.show, trigger);
  }
  const other = { shows: ['other'], triggers: { other: 'new-show' } };
  assert.equal(mergeResearchQueue(other, { ...done, shows: ['show'], triggers: { show: trigger } }).merged.shows.includes('show'), false);
});

test('malformed, ungrounded and truncated answers fail without completing the event', async () => {
  for (const candidate of [undefined, { content: { parts: [{ text: '{}' }] } },
    { groundingMetadata: {}, content: { parts: [{ text: 'invalid JSON' }] } },
    { groundingMetadata: {}, finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"capitalization":null,"weeklyRunningCost":null}' }] } }]) {
    await assert.rejects(researchLifecycle(show, { apiKey: 'test', fetchImpl: async () => ({ ok: true,
      json: async () => ({ usageMetadata: { promptTokenCount: 10 }, candidates: candidate ? [candidate] : [] }) }) }),
    error => /retry required/.test(error.message) && error.cost > 0);
  }
});


test('only explicit grounded no-data completes; rejected figures and empty grounding retry', async () => {
  const response = (answer, groundingMetadata) => async () => ({ ok: true, json: async () => ({
    usageMetadata: { promptTokenCount: 100 }, candidates: [{ finishReason: 'STOP', groundingMetadata,
      content: { parts: [{ text: JSON.stringify(answer) }] } }],
  }) });
  const empty = { capitalization: null, weeklyRunningCost: null };
  const search = { webSearchQueries: ['Show Broadway running costs'] };
  const result = await researchLifecycle(show, { apiKey: 'test', fetchImpl: response(empty, search) });
  assert.equal(result.analysis.noData, true);
  for (const [answer, grounding] of [[empty, {}], [{ capitalization: 'unknown', weeklyRunningCost: {} }, search],
    [{ capitalization: null, weeklyRunningCost: { ...figure, quote: '' } }, search]]) {
    await assert.rejects(researchLifecycle(show, { apiKey: 'test', fetchImpl: response(answer, grounding) }), /retry required/);
  }
  // BRO-9171: chunk URIs are redirect links, so a searched call's cited figure is kept (page-checked before release).
  const found = await researchLifecycle(show, { apiKey: 'test', fetchImpl: response({ capitalization: null, weeklyRunningCost: figure }, search) });
  assert.equal(found.analysis.weeklyRunningCost, 900000);
  assert.equal(found.analysis.requiresHumanReview, true);
});
