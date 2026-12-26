#!/usr/bin/env node
// Hook-first score video plan (BRO-9117, owner picked Option A 2026-12-10, approved the animated samples 2026-12-11).
// The voice opens on the verdict ("<Show> scored an eighty-seven, Critical Gold, ..."), adds one or two facts and ends
// on an open question, 15 to 20 seconds in all. Every claim comes from the fact pool (social-autopost/facts.js):
// a writer model drafts from the fact sheet, code checks every number and rule, a second model (Gemini) fact-checks
// the draft blind against the same sheet, then the two-model copy review (copyreview.js) checks that it sounds human.
// If the writer cannot produce a passing draft, a fixed template written from the same facts stands in.
// usage: node hook-plan.js <show-id> <outDir> [name]   writes <outDir>/<name>.plan.json (fmt 'reveal', style 'hook')
require('../lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const fs = require('fs'), path = require('path');
const { getScoreTierId, getScoreTierLabel } = require('../lib/score-tiers.js');
const { getTierMarket } = require('../lib/market-label.js');
const { getAudienceGrade, totalAudienceReviews, MIN_AUDIENCE_REVIEWS } = require('../lib/audience-grade.js');
const { findLondonRun } = require('../lib/transfer-detection.js');
const { buildFactPool, factSheet, tally } = require('../social-autopost/facts.js');
const { wordNumbers } = require('../social-autopost/ai-captions.js');
const { MARKETS, marketOf } = require('../social-autopost/config.js');
const { W, pickReviews, excerpt, sayOutlet, hashtags, gradeSaid } = require('./voscript.js');
const { lint } = require('./copyreview.js');
const { checkFraming } = require('./script-rules.js');

const MIN_WORDS = 30, MAX_WORDS = 44; // about 15 to 20 seconds at the voice's pace (50 words ran 22.7 s, 45 ran 17.8 s)
const CHIP_MAX = 34;
const MAX_TRIES = 3;
const cap = s => s[0].toUpperCase() + s.slice(1);
const gradeArticle = g => (/^[AEF]/.test(g) ? 'an' : 'a'); // "an A-minus", "an F", "a B"
const article = w => (/^one\b/i.test(w) ? 'a' : /^[aeiou]/i.test(w) ? 'an' : 'a'); // "a one hundred", "an eighty"
const sentencesOf = t => String(t).replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g) || [];
// A title's own . ! ? ("Oh, Mary!", "Mrs. Doubtfire") is not a sentence end: checks run on the script with it removed.
const plainTitle = t => String(t).replace(/[.!?]/g, '');
const maskTitle = (s, title) => String(s).split(title).join(plainTitle(title));
const wordCount = t => String(t).trim().split(/\s+/).filter(Boolean).length;
const hasAud = p => p && p.au && Number.isFinite(p.au.score) && totalAudienceReviews(p.au) >= MIN_AUDIENCE_REVIEWS;

/** The opener every hook script must carry in its first sentence: "<Title> scored an eighty-seven". */
function opener(title, score) { const w = W(score); return `${title} scored ${article(w)} ${w}`; }

/**
 * The fact pool plus what the picture needs. A New York show's London run is added as a fact (facts.js leaves it out
 * because the text lane gives it its own post; here it is the strongest story when it exists).
 */
function hookFacts(show, ctx, now) {
  const pool = buildFactPool(show, ctx, now), pub = ctx.slim[show.id], tm = getTierMarket(show);
  const score = Math.round(pub.cs), tierId = getScoreTierId(score, tm), label = getScoreTierLabel(score, tm);
  let london = null;
  if (!/west-end/.test(show.category)) {
    const l = findLondonRun(show, ctx.shows, { hasScore: id => { const p = ctx.slim[id]; return !!p && Number.isFinite(p.cs) && !!p.rc; } }).london;
    if (l) {
      const lp = ctx.slim[l.id], ls = Math.round(lp.cs), yr = String(l.openingDate || '').slice(0, 4);
      london = { id: l.id, score: ls, rc: lp.rc, year: yr };
      pool.facts.unshift({ tag: 'london', weight: 3, text: `London production${/^\d{4}$/.test(yr) ? ` (opened ${yr})` : ''}: Critic Score ${ls} from ${lp.rc} critics' reviews, against ${score} for this ${pool.market} production. Say which scored higher.` });
      [ls, lp.rc, yr].forEach(n => pool.numbers.add(String(n)));
    }
  }
  const g = hasAud(pub) ? getAudienceGrade(pub.au.score) : null;
  return { pool, sheet: factSheet(pool), score, tierId, label, tm, london, grade: g ? g.grade : null, counts: tally(pub.rv, tm), rc: pub.rc };
}

/** Everything code can check about a draft. Empty list = passed. */
function checkDraft(d, H, title) {
  const problems = [];
  if (!d || typeof d.script !== 'string' || typeof d.chip !== 'string' || typeof d.caption !== 'string') return ['the reply was not {"lead", "script", "chip", "caption"}'];
  const s = d.script.replace(/\s+/g, ' ').trim(), ms = maskTitle(s, title), sents = sentencesOf(ms), first = sents[0] || '';
  const op = opener(plainTitle(title), H.score);
  if (!first.includes(op)) problems.push(`the first sentence must say "${op}" word for word`);
  if (!first.includes(H.label)) problems.push(`the first sentence must say the label "${H.label}" right after the score`);
  const n = wordCount(s);
  if (n < MIN_WORDS || n > MAX_WORDS) problems.push(`the script is ${n} words; it must be ${MIN_WORDS} to ${MAX_WORDS}`);
  if (!/\?$/.test(ms)) problems.push('the script must end on one open question');
  if ((ms.match(/\?/g) || []).length !== 1) problems.push('the script must have exactly one question, at the end');
  const body = s.split(title).join(' ');
  const digits = (body.match(/\d+/g) || []).filter(x => !(x.length === 4 && H.pool.numbers.has(x)));
  if (digits.length) problems.push(`spell every number as words in the script (found ${digits.join(', ')}); only a year may be digits`);
  const stray = [...new Set(wordNumbers(body).filter(x => !H.pool.numbers.has(x)))];
  if (stray.length) problems.push(`the script has numbers that are not in the facts: ${stray.join(', ')}`);
  if (/[“”"]/.test(s)) problems.push('no quotation marks (the review quotes are on screen)');
  if (/\b[A-F][+-](?=\s|[.,?]|$)/.test(s)) problems.push('say an audience grade in words for the voice ("an A-minus", "a B-plus")');
  const bad = lint(s + '\n' + d.caption + '\n' + d.chip); if (bad.length) problems.push(`has ${bad.join(', ')}`);
  if (/[–—]/.test(d.chip) || d.chip.length > CHIP_MAX || !d.chip.trim()) problems.push(`chip must be 1 to ${CHIP_MAX} characters with no dashes`);
  const chipStray = (d.chip.match(/\d+/g) || []).filter(x => !H.pool.numbers.has(x));
  if (chipStray.length) problems.push(`chip has numbers that are not in the facts: ${chipStray.join(', ')}`);
  const cb = d.caption.split(title).join(' '), capStray = (cb.match(/\d+/g) || []).filter(x => !H.pool.numbers.has(x));
  if (capStray.length) problems.push(`caption has numbers that are not in the facts: ${capStray.join(', ')}`);
  if (!/Critic Score/.test(d.caption)) problems.push('caption must say "Critic Score"');
  // the posting lane's duplicate guard finds an earlier post by the title and the score in digits
  if (!new RegExp(`(^|\\D)${H.score}(\\D|$)`).test(d.caption)) problems.push(`caption must give the Critic Score in digits (${H.score})`);
  if (!d.caption.includes(title)) problems.push(`caption must name the show as "${title}"`);
  // a grade said anywhere must be the show's own audience grade
  const said = H.grade ? gradeSaid(H.grade) : null;
  for (const [f, x] of [['script', s], ['caption', d.caption], ['chip', d.chip]]) {
    const grades = [...x.matchAll(/\b(?:an?|grade(?: of)?|audiences?(?: give it| gave it)?)\s+([A-F](?:-(?:plus|minus)|[+-])?)(?=[\s.,;:!?]|$)/g)].map(m => m[1]);
    for (const g of grades) if (!said || gradeSaid(g) !== said) problems.push(`${f} says the audience grade ${g}; ${said ? `the grade is ${said}` : 'this show has no audience grade yet'}`);
  }
  if ([s, d.caption, d.chip].some(x => x.includes(`${title} (`))) problems.push(`write the title alone, "${title}", never with the market in brackets after it`);
  if (d.caption.length > 320) problems.push(`caption is ${d.caption.length} characters; at most 320`);
  if (/[?]/.test(maskTitle(d.caption, title))) problems.push('caption must not ask a question (the closing question is added after it)');
  return problems;
}

const EXAMPLE = 'Downstate scored an eighty-seven, Critical Gold, the highest of the fifteen Broadway shows that opened since September, and it is a play about sex offenders. Eight of nine top-tier critics raved, and none of its thirty-four reviews was negative. Why do you think a play this uncomfortable won critics over?';

function writerPrompt(H, title, feedback) {
  return `You write the voiceover for a 15 to 20 second vertical video from Broadway Scorecard, a review aggregator. The picture shows the Critic Score counting up, three critics' pull quotes and the audience grade; your words are read aloud over it.

Write it hook first. The first sentence must open with "${opener(title, H.score)}, ${H.label}" and then add the most surprising standout fact, so a viewer scrolling past hears the verdict and the reason to care in the first three seconds. Then one or two short sentences with the next most telling facts (how the top-tier critics split, what critics praised, the audience grade when it disagrees with the critics). End on one specific open question a theater fan would want to answer in the comments.

Hard rules:
1. ${MIN_WORDS} to ${MAX_WORDS} words in all. Write it the way a theater fan talks to a friend: contractions, plain words, short sentences. No stacked statistics: at most three numbers besides the score, and never the same number twice. Say a critics' split the way you'd tell a friend (\"only Variety really liked it\", \"the big critics loved it\"), not as a report (\"mostly mixed or negative, with one positive\"). Don't repeat a word like \"critics\" inside one sentence. The closing question is casual and about the viewer's own experience or choice, in your own words; never an essay prompt, never engagement bait like \"what do you think?\", and never \"Would you still go for <name>?\".
2. Use only the facts given. Every number must appear in the facts. Spell numbers as words ("thirty-four"), except a year. Add nothing from memory.
3. A rank keeps its qualifier (which shows, since when, and the review minimum). Out loud, \"with enough reviews to rank\" may stand in for \"have at least eight reviews\" so the line stays short. Say "top-tier critics". Audiences get a letter grade only, said in words ("an A-minus", "a B-plus"), never a number.
4. Opinions belong to critics ("critics praised the cast"), never to us. No quotes from reviews and no quotation marks.
5. No dashes as punctuation, no hype words, no "the reviews are in", no "it's not X, it's Y". Exactly one question, at the very end.
6. Write the show title exactly as given.

Also write:
- "chip": an on-screen tag of at most ${CHIP_MAX} characters that restates your lead fact with digits (like "Highest of 15 new Broadway shows" or "London 80 · Broadway 74"). Numbers only from the facts.
- "caption": the post text, 120 to 300 characters, digits allowed, that contains the exact words "Critic Score" and gives the score in digits, the label and the lead fact. Name the show by its title alone, never with the market in brackets. No question (the closing question is added after it), no hashtags, no links.

An example the owner approved (tone and density only; vary the shape, don't copy it):
${EXAMPLE}

${H.sheet}
${feedback ? `\nYour previous draft was rejected for these reasons. Fix every one:\n${feedback.map(f => `- ${f}`).join('\n')}\n` : ''}
Reply with only a JSON object: {"lead": "<tag of the fact you led with>", "script": "<voiceover>", "chip": "<on-screen tag>", "caption": "<post text>"}`;
}

function checkerPrompt(H, d) {
  return `You fact-check a short video script for a theater review aggregator against the facts it was written from. The facts are correct by definition. Flag:
- any claim, number, name or comparison the facts do not support (including small embellishments like "sold out" when it sold 93% of seats, or "every critic" when one was mixed)
- a rank stated without the qualifier the fact gives, or with a different group of shows
- an opinion about the show stated as the aggregator's own rather than the critics'
- any number, percentage or point gap given for audiences (they get a letter grade only)
Numbers written as words count the same as digits. \"With enough reviews to rank\" is a faithful restatement of a rank's review minimum. The on-screen tag is a short headline shown while the voiceover speaks: it may shorten a rank's qualifier ("Lowest of 15 new Broadway shows") when the voiceover states the qualifier in full, but its numbers must still match the facts. Do not flag style, tone or omissions.

FACTS:
${H.sheet}

VOICEOVER:
${d.script}

ON-SCREEN TAG:
${d.chip}

CAPTION:
${d.caption}

Reply with only a JSON object: {"supported": true|false, "problems": ["<each unsupported claim and why>"]}`;
}

function firstJson(text) { const m = String(text || '').match(/\{[\s\S]*\}/); if (!m) throw new Error('no JSON in reply'); return JSON.parse(m[0]); }

async function gptWriter(prompt, env = process.env) {
  const res = await fetch('https://api.openai.com/v1/responses', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.OPENAI_API_KEY}` },
    body: JSON.stringify({ model: env.HOOK_WRITER || require('../lib/models.js').GPT55, input: prompt, reasoning: { effort: 'low' } }), signal: AbortSignal.timeout(150000) });
  if (!res.ok) throw new Error(`writer HTTP ${res.status}`); // status only: an auth error body can echo a masked key
  const j = await res.json();
  return firstJson((j.output || []).filter(o => o.type === 'message').flatMap(o => o.content || []).map(c => c.text || '').join(''));
}

async function geminiChecker(prompt, env = process.env) {
  const model = env.HOOK_CHECKER || require('../lib/models.js').GEMINI_PRO;
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_API_KEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0 } }), signal: AbortSignal.timeout(120000) });
  if (!res.ok) throw new Error(`checker HTTP ${res.status}`);
  const j = await res.json(), v = firstJson(j.candidates[0].content.parts.map(p => p.text || '').join(''));
  if (typeof v.supported !== 'boolean') throw new Error('checker reply has no "supported" field');
  return { supported: v.supported, problems: Array.isArray(v.problems) ? v.problems.map(String) : [] };
}

const TEMPLATE_ASKS = ['Does {s} match what you saw?', 'Is {s} too high or too low for you?', 'Would you score it higher or lower than {s}?'];

/** The fallback: a fixed script from the same facts. Every number comes straight from the pool, so no model checks it. variant picks the question. */
function templateDraft(H, title, variant = 0) {
  const c = H.counts, neg = c.negative, pos = c.rave + c.positive;
  const tallyLine = neg === 0 ? `${cap(W(H.rc))} critics reviewed it, and none of the reviews was negative.`
    : pos === 0 ? `None of its ${W(H.rc)} critics gave it a positive review.`
      : c.rave ? `${cap(W(c.rave))} ${c.rave === 1 ? 'critic' : 'critics'} raved, while ${W(neg)} ${neg === 1 ? 'review was' : 'reviews were'} negative.`
        : `${cap(W(pos))} ${pos === 1 ? 'review was' : 'reviews were'} positive, and ${W(neg)} negative.`;
  const said = H.grade ? gradeSaid(H.grade) : null;
  const audLine = said ? ` Audiences give it ${gradeArticle(said)} ${said}.` : '';
  const ask = TEMPLATE_ASKS[variant % TEMPLATE_ASKS.length].replace('{s}', W(H.score));
  const script = `${opener(title, H.score)}, ${H.label}. ${tallyLine}${audLine} ${ask}`;
  const caption = `${title} has a Critic Score of ${H.score}, ${H.label}, from ${H.rc} critics' reviews.${H.grade ? ` Audiences give it ${gradeArticle(H.grade)} ${H.grade}.` : ''}`;
  return { lead: 'template', script, chip: `${H.rc} critics' reviews`, caption };
}

/** Draft, check and fact-check; falls back to the template. Never throws on a model failure. */
async function writeHook(H, title, deps = {}) {
  const writer = deps.writer || gptWriter, checker = deps.checker || geminiChecker, log = deps.log || (() => {});
  let feedback = deps.feedback || null;
  for (let t = 1; t <= MAX_TRIES; t++) {
    let d;
    try { d = await writer(writerPrompt(H, title, feedback)); } catch (e) { log(`writer failed: ${e.message}`); break; }
    let problems = checkDraft(d, H, title);
    if (!problems.length) {
      try { const v = await checker(checkerPrompt(H, d)); if (!v.supported || v.problems.length) problems = v.problems.length ? v.problems.map(p => `fact check: ${p}`) : ['fact check: unsupported']; } catch (e) { log(`fact checker failed: ${e.message}`); problems = null; }
      if (problems === null) break; // never ship a draft that was not fact-checked
    }
    if (!problems.length) return { ...d, writer: 'ai', tries: t };
    log(`draft ${t} rejected: ${problems.join(' | ')}`);
    feedback = problems;
  }
  return { ...templateDraft(H, title), writer: 'template' };
}

/** The plan render reads. quotes: three pull quotes (critic's own words, verbatim), picked like the classic reveal. */
function buildPlan(show, H, draft, quotes, domain) {
  const script = draft.script.replace(/\s+/g, ' ').trim(), question = sentencesOf(maskTitle(script, show.title)).pop().trim().split(plainTitle(show.title)).join(show.title);
  const market = marketOf(show);
  const caption = `${draft.caption.trim()} Every review is at ${domain}\n\n${question}\n\n${hashtags(show)}`;
  return {
    fmt: 'reveal', style: 'hook', key: show.id, title: show.title, market, brand: /west-end/.test(show.category) ? 'West End' : 'Broadway',
    score: H.score, tierId: H.tierId, label: H.label, grade: H.grade, counts: H.counts, rc: H.rc, chip: draft.chip.trim(), lead: draft.lead, writer: draft.writer,
    london: H.london, quotes, question, caption, prompt: `[excited] ${script}`,
    // copyreview may polish wording but must keep these, in order
    keep: { prompt: [opener(show.title, H.score), H.label, question.split(/\s+/).slice(0, 2).join(' ')], caption: [show.title, `${H.score}`, H.label, question] },
  };
}

/**
 * The final words after a copy-review rewrite: the same code rules (a template may stay short), then the blind fact check.
 * Returns problems; a fact checker that cannot answer is a problem too, so a rewrite is never shipped unchecked.
 */
async function recheck(P, H, title, deps = {}) {
  const checker = deps.checker || geminiChecker;
  const d = { lead: P.lead, chip: P.chip, script: String(P.prompt).replace(/\[[a-z ]+\]/gi, ' ').trim(), caption: String(P.caption).split(/ (?:See )?[Ee]very review is at /)[0].trim() };
  const problems = checkDraft(d, H, title).filter(p => !(P.writer === 'template' && /words; it must be/.test(p)));
  if (problems.length) return problems;
  try { const v = await checker(checkerPrompt(H, d)); if (!v.supported || v.problems.length) return v.problems.length ? v.problems.map(p => `fact check: ${p}`) : ['fact check: unsupported']; } catch (e) { return [`fact check could not run: ${e.message}`]; }
  return [];
}

async function pickQuotes(pub, cache) {
  let picks;
  try { picks = pickReviews(pub.rv).slice(0, 3); } catch { return []; } // too few quotable reviews: the video runs without quote cards
  return Promise.all(picks.map(async r => ({ o: r.o, say: sayOutlet(r.o), s: Math.round(r.s), t: r.t, against: !!r.against, q: r.q, ex: await excerpt(r.q, cache) })));
}

module.exports = { maskTitle, plainTitle, opener, article, gradeArticle, recheck, hookFacts, checkDraft, writerPrompt, checkerPrompt, templateDraft, writeHook, buildPlan, pickQuotes, sentencesOf, MIN_WORDS, MAX_WORDS };

if (require.main === module) (async () => {
  const [id, rawOut, name = 'reveal'] = process.argv.slice(2);
  if (!id || !rawOut) throw new Error('usage: node hook-plan.js <show-id> <outDir> [name]');
  if (!process.env.OPENAI_API_KEY || !process.env.GEMINI_API_KEY) throw new Error('hook-plan needs OPENAI_API_KEY and GEMINI_API_KEY');
  const outDir = path.resolve(rawOut); // before the chdir below
  process.chdir(path.resolve(__dirname, '..', '..'));
  const ctx = require('../social-autopost/run.js').loadContext();
  const show = ctx.shows.find(s => s.id === id);
  if (!show) throw new Error(`${id}: not in shows.json`);
  const now = process.env.HOOK_NOW ? Date.parse(process.env.HOOK_NOW) : Date.now();
  const H = hookFacts(show, ctx, now);
  const domain = (MARKETS[marketOf(show)] || MARKETS.broadway).domain;
  const cf = path.join(outDir, 'excerpts.json'), cache = fs.existsSync(cf) ? JSON.parse(fs.readFileSync(cf, 'utf8')) : {};
  const quotes = await pickQuotes(ctx.slim[id], cache);
  const log = m => console.error(`  [hook] ${m}`);
  // up to three model drafts (each later one hears what the copy review disliked), then the template with each of its questions
  const AI_TRIES = 3, TRIES = AI_TRIES + 3;
  let P = null, issues = null, aiOff = false;
  for (let t = 0; t < TRIES && !(P && P.review && P.review.pass); t++) {
    let draft = null;
    if (t < AI_TRIES && !aiOff) { draft = await writeHook(H, show.title, { log, feedback: issues && issues.map(i => `copy review: ${i}`) }); if (draft.writer === 'template') aiOff = true; }
    if (!draft || draft.writer === 'template') { if (t < AI_TRIES && !aiOff) continue; draft = { ...templateDraft(H, show.title, t), writer: 'template' }; }
    P = buildPlan(show, H, draft, quotes, domain);
    const frame = checkFraming(P)[0];
    if (frame) { log(`framing rejected: ${frame}`); issues = [frame]; P.review = { pass: false, issues }; continue; }
    console.error(`copy review (${P.writer}):`);
    const before = { prompt: P.prompt, caption: P.caption };
    P.review = await require('./copyreview.js').review(P, log);
    if (P.review.pass && (P.prompt !== before.prompt || P.caption !== before.caption)) {
      // the copy review rewrote the words after the fact check: check the final words again, in code and against the facts
      const problems = [...checkFraming(P), ...await recheck(P, H, show.title, { log })];
      if (problems.length) { log(`rewrite rejected: ${problems.join(' | ')}`); P.review = { ...P.review, pass: false, issues: problems }; }
    }
    issues = P.review.pass ? null : P.review.issues;
  }
  { const why = require('./copyreview.js').keepsFacts(P, 'prompt', P.prompt, P.prompt); if (why) throw new Error('script check: ' + why); }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(cf, JSON.stringify(cache, null, 1));
  fs.writeFileSync(path.join(outDir, name + '.plan.json'), JSON.stringify(P, null, 1));
  console.log(`${P.writer}: ${P.prompt}\nCHIP: ${P.chip}`);
  if (!P.review.pass) { console.error('BLOCKED by copy review: ' + P.review.issues.join(' | ')); process.exit(1); }
})().catch(e => { console.error(e.message); process.exit(1); });
