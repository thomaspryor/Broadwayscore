// BRO-10228: a website check with no reference design passed itself, with ChatGPT and Gemini never asked (58 of 58).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { decide, ownerLine, reportLines, parseReply, askBoth, reusable, reviewPictures, preparePictures } from './picture-review.mjs';
import { computeContentHash } from './verdict-hash.mjs';
import { finishedPictures } from '../visual-qa.mjs';
import { loadAllImages } from './load-all-images.mjs';

const require = createRequire(import.meta.url);
const ok = (broken = []) => ({ looked: true, saw: 'a page', broken, improve: [] });
const down = { looked: false, saw: '', broken: [], improve: [], error: 'gpt: HTTP 503' };
const bug = [{ image: 1, where: '"Search shows"', problem: 'the hint is cut off' }];

test('neither looked is never a pass, whatever is written in the answer', () => {
  for (const r of [null, {}, { chatgpt: down, gemini: down }, { chatgpt: down, gemini: down, answer: 'It is fine, I checked it all myself.' }]) assert.equal(decide(r).ok, false);
});
test('one of them down passes, and the owner reads which one could not look', () => {
  const r = { chatgpt: ok(), gemini: down };
  assert.deepEqual(decide(r), { ok: true, why: 'only ChatGPT looked' });
  assert.match(ownerLine(r), /ChatGPT found nothing broken\. Gemini could not look/);
  assert.match(reportLines(r).join('\n'), /Gemini: DID NOT LOOK \(gpt: HTTP 503\)/);
});
test('one report is shown but does not hold; both reporting holds until answered', () => {
  assert.equal(decide({ chatgpt: ok(bug), gemini: ok() }).ok, true);
  assert.match(ownerLine({ chatgpt: ok(bug), gemini: ok() }), /ChatGPT flagged: "Search shows": the hint is cut off/);
  const both = { chatgpt: ok(bug), gemini: ok(bug) };
  assert.equal(decide(both).ok, false);
  assert.equal(decide({ ...both, answer: 'fine' }).ok, false, 'a throwaway answer does not count');
  const three = { chatgpt: ok([...bug, ...bug, ...bug]), gemini: ok(bug) };
  assert.equal(decide({ ...three, answer: 'These are all fine, thanks' }).ok, false, 'one vague line does not answer three points');
  const answered = { ...both, answer: 'The hint has been cut off like this since June; not part of this change.' };
  assert.equal(decide(answered).ok, true);
  assert.match(ownerLine(answered), /Answer: The hint has been cut off/);
});
test('a reply that saw nothing, or is not the asked shape, is not a look', () => {
  assert.throws(() => parseReply('{"saw":"","broken":[],"improve":[]}'), /could not see/);
  assert.throws(() => parseReply('{"saw":"a page"}'), /broken/);
  assert.throws(() => parseReply('Looks great!'), /not JSON/);
  assert.equal(parseReply('```json\n{"saw":"a page","broken":[{"image":1,"where":"x","problem":"y"},{}],"improve":[]}\n```').broken.length, 1);
});

const reply = (json) => ({ ok: true, json: async () => json, text: async () => '' });
const said = JSON.stringify({ saw: 'a page', broken: [], improve: [] });
const io = (state) => ({ env: { OPENAI_API_KEY: 'a', GEMINI_API_KEY: 'b' }, fetchImpl: async (url) => {
  state.calls.push(url);
  if (/openai/.test(url)) return state.openaiDown ? { ok: false, status: 503, text: async () => 'busy' } : reply({ choices: [{ message: { content: said } }] });
  return reply({ candidates: [{ content: { parts: [{ text: said }] } }] });
} });
const pic = (n) => ({ buf: Buffer.from(`picture ${n}`), label: `p${n}` });

test('a model that fails is tried twice, then recorded as not looking; missing keys are the same', async () => {
  const s = { calls: [], openaiDown: true };
  const r = await askBoth([pic(1)], io(s));
  assert.equal(r.chatgpt.looked, false);
  assert.equal(r.gemini.looked, true);
  assert.equal(s.calls.filter((u) => /openai/.test(u)).length, 2);
  const none = await askBoth([pic(1)], { env: {}, fetchImpl: () => assert.fail('no key, no call') });
  assert.equal(decide(none).ok, false);
});

test('an earlier look is reused only for the very same pictures, once both looked', () => {
  const old = { chatgpt: ok(), gemini: ok(), digest: 'd' };
  assert.equal(reusable(old, 'd'), true);
  assert.equal(reusable(old, 'x'), false);
  assert.equal(reusable({ ...old, chatgpt: down }, 'd'), false, 'a look one model missed is completed');
});

test('reviewPictures looks, then reuses', async () => {
  const sharp = require('sharp');
  const buf = await sharp({ create: { width: 400, height: 4000, channels: 3, background: '#123456' } }).png().toBuffer();
  assert.equal((await preparePictures([{ buf, label: 'tall' }])).length, 3);
  await assert.rejects(preparePictures([{ buf, label: 'tall' }], { maxSlices: 2, requireAll: true }), /too much to look at/);
  const s = { calls: [] };
  const first = await reviewPictures([{ buf }], io(s));
  assert.equal(first.ok, true);
  assert.equal(s.calls.length, 2);
  const again = await reviewPictures([{ buf }], { ...io(s), previous: [null, first] });
  assert.equal(again.ok, true);
  assert.equal(s.calls.length, 2);
});

test('every picture reaches both models, in parallel requests of 16, and anything left out is named', async () => {
  const sharp = require('sharp');
  const one = async (i) => ({ label: `p${i}`, buf: await sharp({ create: { width: 200 + i, height: 100, channels: 3, background: '#123456' } }).png().toBuffer() });
  const s = { calls: [] };
  const r = await reviewPictures(await Promise.all(Array.from({ length: 20 }, (_, i) => one(i))), io(s));
  assert.equal(s.calls.length, 4);
  assert.equal(r.unseen, 0);
  const many = await preparePictures(await Promise.all(Array.from({ length: 98 }, (_, i) => one(i))));
  assert.equal(many.length, 96);
  assert.equal(many.unseen, 2);
  assert.match(reportLines({ chatgpt: ok(), gemini: ok(), unseen: 2 }).join('\n'), /NOT SENT/);
});

test('a model that failed halfway keeps what it reported; an unreadable list is not "nothing broken"', async () => {
  const say = (broken) => ({ ok: true, text: async () => '', json: async () => ({ choices: [{ message: { content: JSON.stringify({ saw: 'x', broken }) }, finish_reason: 'stop' }], candidates: [{ content: { parts: [{ text: JSON.stringify({ saw: 'x', broken }) }] }, finishReason: 'STOP' }] }) });
  const fetchImpl = async (url, o) => (/openai/.test(url) && /p19/.test(o.body) ? { ok: false, status: 500, text: async () => 'down' } : say(bug));
  const r = await askBoth(Array.from({ length: 20 }, (_, i) => ({ label: `p${i}`, buf: Buffer.from('x') })), { env: { OPENAI_API_KEY: 'a', GEMINI_API_KEY: 'b' }, fetchImpl });
  assert.equal(r.chatgpt.looked, false);
  assert.equal(r.chatgpt.broken.length, 1);
  assert.equal(r.gemini.broken[1].image, 17);
  assert.equal(decide(r).ok, false);
  assert.match(ownerLine(r), /ChatGPT could look at only part and flagged/);
  assert.equal(parseReply('{"saw":"x","broken":["text is cut off"]}').broken[0].problem, 'text is cut off');
  assert.throws(() => parseReply('{"saw":"x","broken":[{"issue":"cut off"}]}'), /could not be read/);
});

test('pictures nobody saw hold the change', () => {
  assert.equal(decide({ chatgpt: ok(), gemini: ok(), unseen: 2 }).ok, false);
  assert.match(ownerLine({ chatgpt: ok(), gemini: ok(), unseen: 2 }), /2 picture\(s\) were not shown/);
});

test('an answer on changed pictures: they are looked at again, and it counts only on the same subject', async () => {
  const sharp = require('sharp');
  const buf = await sharp({ create: { width: 210, height: 100, channels: 3, background: '#654321' } }).png().toBuffer();
  const previous = { chatgpt: ok(bug), gemini: ok(bug), digest: 'old', scope: 'page' };
  const answer = 'The hint has been cut off since June, not part of this change.';
  const s = { calls: [] };
  assert.equal((await reviewPictures([{ buf }], { ...io(s), previous, scope: 'page', answer })).answer, answer);
  assert.equal(s.calls.length, 2);
  assert.equal((await reviewPictures([{ buf }], { ...io(s), previous, scope: 'other', answer })).answer, undefined);
});

test('an answer written before anyone reported anything does not count', async () => {
  const sharp = require('sharp');
  const buf = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#654321' } }).png().toBuffer();
  const r = await reviewPictures([{ buf }], { ...io({ calls: [] }), answer: 'x'.repeat(300) });
  assert.equal(r.answer, undefined);
});

test('what the models say never changes the hash the owner approved', () => {
  const v = { paths: ['/'], overallPass: true, screenshotsDigest: [{ bytesSha: 'a' }], uiPatchId: 'p' };
  const h = computeContentHash(v);
  assert.equal(computeContentHash({ ...v, structuralPass: true, finishedReview: { ok: true, chatgpt: ok() } }), h);
  assert.equal(computeContentHash({ ...v, overallPass: false, structuralPass: true, finishedReview: { ok: false } }), h);
  assert.notEqual(computeContentHash({ ...v, overallPass: false, structuralPass: false, finishedReview: { ok: true } }), h, 'a failed page check still changes it');
});

test('the sweep sends crops at three widths plus one whole phone page', () => {
  const shots = [360, 390, 768, 1024, 1440].map((width) => ({ path: '/', width, file: `s${width}` }));
  const crops = shots.map((s) => ({ ...s, file: `c${s.width}`, selector: '.x' }));
  assert.deepEqual(finishedPictures({ screenshots: shots, elementCrops: crops }).map((p) => p.file), ['c360', 'c768', 'c1440', 's360']);
  assert.deepEqual(finishedPictures({ screenshots: shots, elementCrops: [] }).map((p) => p.file), ['s360', 's768', 's1440']);
});

test('pictures below the fold are loaded before a whole-page shot', async () => {
  const { chromium } = require('playwright');
  const { launchExtras } = require('../lib/playwright-exe.js');
  const browser = await chromium.launch(launchExtras(chromium)).catch(() => null);
  if (!browser) return; // no browser on this machine
  try {
    const page = await browser.newPage();
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>';
    await page.route('http://t.test/**', (r) => (r.request().url().endsWith('.svg') ? r.fulfill({ contentType: 'image/svg+xml', body: svg }) : r.fulfill({ contentType: 'text/html', body: '<div style="height:20000px"></div><img loading="lazy" width="9" height="9" src="/x.svg">' })));
    await page.goto('http://t.test/');
    assert.equal(await page.evaluate(() => document.images[0].naturalWidth), 0, 'not loaded yet: the case this covers');
    await loadAllImages(page);
    assert.equal(await page.evaluate(() => document.images[0].naturalWidth), 9);
  } finally { await browser.close(); }
});

test('visual-qa.mjs cannot pass without references unless the outside look is ok', () => {
  const src = readFileSync(new URL('../visual-qa.mjs', import.meta.url), 'utf8');
  assert.match(src, /const overallPass = structuralPass && \(verdicts \? true : finishedReview\?\.ok === true\);/);
});

test('the approval request carries what they said, one line, and still parses', () => {
  const { buildBlock } = require('./visual-approval.js');
  const block = buildBlock({ what: 'the header', patch: 'a'.repeat(40), verdict: 'b'.repeat(16), hold: 'hold/x', evidence: [], outsideLook: ownerLine({ chatgpt: ok(bug), gemini: ok() }) });
  const without = buildBlock({ what: 'the header', patch: 'a'.repeat(40), verdict: 'b'.repeat(16), hold: 'hold/x', evidence: [] });
  const { parseDecisionDescription } = require('./decision-card-parse.js');
  assert.ok(parseDecisionDescription(without)?.options?.length >= 2);
  assert.deepEqual(parseDecisionDescription(block).options, parseDecisionDescription(without).options);
  // The owner reads the email, not the card text: what the models said and the written answer must be in it.
  const { buildDecisionEmail } = require('./owner-decision-email.js');
  const said = ownerLine({ chatgpt: ok([{ image: 1, where: 'ZEBRA Default: x', problem: 'overlaps | the tabs' }]), gemini: ok(bug), answer: 'GIRAFFE is only the test browser' });
  const full = buildBlock({ what: 'the header', patch: 'a'.repeat(40), verdict: 'b'.repeat(16), hold: 'hold/x', evidence: [], outsideLook: said });
  const { html } = buildDecisionEmail({ decision: { identifier: 'BRO-1', question: 'Ship the header?', title: 'Ship the header?' }, description: full, secret: 'test-secret' });
  assert.match(html, /ZEBRA/);
  assert.match(html, /GIRAFFE/);
  assert.deepEqual(parseDecisionDescription(full).options, parseDecisionDescription(without).options);
});
