import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { researchGapGemini, mergeSecondResearcher, needsSecondResearcher, figuresFromAnswer, gapPrompt, lastJsonBlock } =
  require('../../scripts/lib/commercial-gemini-gap-research');

const show = { id: 'gap-show-2026', slug: 'gap-show', title: 'Gap Show', status: 'previews', openingDate: '2027-03-01', venue: 'Some Theatre' };
const fig = (over = {}) => ({ amount: 20000000, url: 'https://www.broadwayjournal.com/gap-show-budget', title: 'Budget story', quote: 'capitalized at $20 million', date: '2026-11-01', sourceType: 'trade', ...over });
const wrcField = ['weekly', 'RunningCost'].join('');

test('prompt asks a plain question with the JSON block last (a JSON-first prompt never searched)', () => {
  const p = gapPrompt(show);
  assert.match(p, /^Search the web/);
  assert.ok(p.indexOf('fenced json block') > p.indexOf('cite the source page'));
  assert.match(p, /Gap Show/);
});

test('lastJsonBlock reads the final fenced block after prose', () => {
  const text = 'Prose with an example ```json {"capitalization":1}``` more prose\n```json\n{"capitalization":null,"x":2}\n```';
  assert.deepEqual(lastJsonBlock(text), { capitalization: null, x: 2 });
});

test('figures keep only stated, sourced, plausible amounts and never our own site', () => {
  const got = figuresFromAnswer({ capitalization: fig(), [wrcField]: fig({ amount: 900000, sourceType: 'producer' }) });
  assert.equal(got.capitalization, 20000000);
  assert.equal(got[wrcField], 900000);
  assert.equal(got.sources.length, 1, 'one source per URL');
  assert.equal(got.sources[0].type, 'trade');
  for (const bad of [{ url: 'https://broadwayscorecard.com/biz' }, { quote: '' }, { sourceType: 'reddit' }, { amount: '20000000' }, { amount: 100 }, { url: 'not a url' }, { url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZ' }]) {
    assert.equal(figuresFromAnswer({ capitalization: fig(bad) }).capitalization, undefined, JSON.stringify(bad));
  }
  assert.equal(figuresFromAnswer({ [wrcField]: fig({ amount: 50000 }) })[wrcField], undefined, 'weekly cost below $100K dropped');
  const spaced = figuresFromAnswer({ capitalization: fig({ url: ' https://www.broadwayjournal.com/gap-show-budget  ' }) });
  assert.match(spaced.capitalizationSource, /budget$/);
  assert.equal(mergeSecondResearcher(null, spaced, 'g').analysis.sources.length, 1, 'a padded URL keeps its source');
});

test('merge fills only empty fields and never overwrites the first pass', () => {
  const figures = figuresFromAnswer({ capitalization: fig(), [wrcField]: fig({ amount: 900000 }) });
  const primary = { designation: 'TBD', confidence: 'medium', capitalization: 18000000, [wrcField]: null, sources: [{ url: 'https://a.example/x', type: 'trade' }] };
  const { analysis, filled } = mergeSecondResearcher(primary, figures, 'gemini-x');
  assert.deepEqual(filled, [wrcField]);
  assert.equal(analysis.capitalization, 18000000);
  assert.equal(analysis[wrcField], 900000);
  assert.equal(analysis.sources.length, 2);
  assert.deepEqual(analysis.secondResearcher, { model: 'gemini-x', filled: [wrcField] });
  assert.equal(primary[wrcField], null, 'input not mutated');

  const fromNothing = mergeSecondResearcher(null, figures, 'gemini-x');
  assert.equal(fromNothing.analysis.designation, 'TBD');
  assert.equal(fromNothing.analysis.confidence, 'low');
  assert.equal(fromNothing.analysis.requiresHumanReview, undefined, 'never held for a person');
  assert.deepEqual(mergeSecondResearcher(primary, { sources: [] }, 'g').filled, []);
  assert.equal(needsSecondResearcher({ capitalization: 1, [wrcField]: 2 }), false);
  assert.equal(needsSecondResearcher(null), true);
  assert.equal(needsSecondResearcher({ capitalization: 0, [wrcField]: 2 }), true, 'a zero figure is a gap');
  assert.deepEqual(mergeSecondResearcher({ capitalization: 0 }, figures, 'g').filled, ['capitalization', wrcField]);
  assert.equal(analysis.confidence, 'low', 'a row with a second-researcher figure is page-check only');
});

test('a call that never searched, or gave no JSON, throws with its cost so spend is still counted', async () => {
  const reply = (text, grounding) => async () => ({ ok: true, json: async () => ({ usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200 }, candidates: [{ content: { parts: [{ text }] }, ...(grounding ? { groundingMetadata: grounding } : {}) }] }) });
  const json = '```json\n' + JSON.stringify({ capitalization: fig(), [wrcField]: null }) + '\n```';
  await assert.rejects(researchGapGemini(show, { apiKey: 'k', fetchImpl: reply(json) }), (e) => /did not search/.test(e.message) && e.cost > 0);
  await assert.rejects(researchGapGemini(show, { apiKey: 'k', fetchImpl: reply('no json here', { webSearchQueries: ['q'] }) }), (e) => /no JSON/.test(e.message) && e.cost > 0);
  const ok = await researchGapGemini(show, { apiKey: 'k', fetchImpl: reply('Answer.\n' + json, { webSearchQueries: ['q1', 'q2'] }) });
  assert.equal(ok.figures.capitalization, 20000000);
  assert.equal(ok.searchCount, 2);
  await assert.rejects(researchGapGemini(show, { apiKey: '' }), /GEMINI_API_KEY/);
});

test('deep research wires the second pass to gap shows only, after the first pass, and counts its spend', () => {
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  const call = src.indexOf('await researchGapGemini(show)');
  assert.ok(call > src.indexOf('await researchShowWithOpenAI(show, MODEL, maxPollMs)'), 'runs after the OpenAI pass');
  const guard = src.lastIndexOf('if (', call);
  assert.match(src.slice(guard, call), /gapSlugSet\.has\(slug\) && process\.env\.GEMINI_API_KEY && needsSecondResearcher\(analysis\) && secondPassRoom/);
  assert.match(src.slice(src.lastIndexOf('const secondPassRoom', call), call), /runBudgetRemaining > 0\.25 && weeklySpend < WEEKLY_SPEND_CAP[\s\S]*timeBudget\.remainingMs\(\) > 240000/);
  assert.match(src.slice(call, call + 600), /recordSpend\(second\.cost\)/);
  assert.ok(src.indexOf('await researchGapGemini(show)') < src.indexOf('if (!analysis) {', call), 'merged before the no-data branch');
  assert.match(src, /if \(fs\.existsSync\(GAP_TRIES_PATH\)\) execSync\(`git add/, 'the auto-commit stages the gap tries');
  assert.match(src, /if \(GAPS && !OUT_PATH\) \{/, '--out sandbox runs keep their exemption from the batch-progress skip');
});

test('a Form D figure keeps the page that names its company with the show, so the filing can be linked', () => {
  const answer = { capitalization: { amount: 20500000, url: 'https://www.sec.gov/Archives/edgar/data/2021338/000202133824000002/primary_doc.xml', title: 'Form D', quote: 'Total Offering Amount $20,500,000', sourceType: 'sec', companyUrl: ' https://www.broadwayworld.com/equity-audition/WANTED-Make-Way-Broadway-LLC-2026-50829 ' } };
  const figures = figuresFromAnswer(answer);
  assert.deepEqual(figures.sources.map(s => s.url), ['https://www.sec.gov/Archives/edgar/data/2021338/000202133824000002/primary_doc.xml', 'https://www.broadwayworld.com/equity-audition/WANTED-Make-Way-Broadway-LLC-2026-50829']);
  const { analysis } = mergeSecondResearcher(null, figures, 'gemini');
  assert.equal(analysis.sources.length, 2, 'the linking page travels with the figure into the pending row');
  const trade = figuresFromAnswer({ capitalization: { ...answer.capitalization, sourceType: 'trade', url: 'https://variety.com/x' } });
  assert.equal(trade.sources.length, 1, 'companyUrl is only for SEC filings');
});

test('owner Dec 15: both researchers look for reported weekly costs, insiders\' estimates included, and do not stop at capitalization', async () => {
  const src = fs.readFileSync(new URL('../../scripts/deep-research-commercial.js', import.meta.url), 'utf8');
  assert.match(src, /having one does not mean stop/);
  assert.doesNotMatch(src, /stop early if found/);
  assert.match(src, /"per week to run" OR "a week to run" OR "weekly running costs" OR "weekly nut"/);
  assert.match(src, /costMethodology "industry-estimate"/);
  assert.match(src, /"weeklyRunningCostSource":/);
  const { gapPrompt } = await import('node:module').then((m) => m.createRequire(import.meta.url)('../../scripts/lib/commercial-gemini-gap-research.js'));
  const p = gapPrompt({ title: 'X' });
  assert.match(p, /New York Post/);
  assert.match(p, /insiders' word/);
});
