// subject-writer.mjs (BRO-7168): code checks, fallback and ranking, with the
// network calls stubbed. Requires the real module, no copied logic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cardDetailRepeats, receptionOf, receptionLine, buildPool, checkCandidate, writeSubject, aiSubjectDisabledReason, numbersIn, reusable, writerPrompt, firstSentence, closedFactLine, judgePrompt, roundupProblems, weekSubject, repeatedPhrases, copiedReception } from './subject-writer.mjs';

const facts = {
  edition: 'west-end',
  lines: [
    'The email covers Monday, Nov 2 to Sunday, Nov 8 and is sent on Sunday, Nov 8.',
    'Opening: The Bridge, Off West End, play at Bush Theatre, opened this week, on Tuesday, Nov 3. Critic Score 76/100 from 25 critics. Final performance Wednesday, Nov 11.',
    'Closing soon: The Revlon Girl, Off West End at Park Theatre, opened Wednesday, Oct 28. Final performance Saturday, Nov 14. Critic Score 83/100 from 17 critics.',
    'Opening: Iphigenie en Tauride - English National Opera, opera (secondary section). Critic Score 66/100 from 5 critics.',
  ],
  knownTitles: ['The Bridge', 'The Revlon Girl', 'Hamilton', 'Tru'],
  titles: [
    { id: 'b', slug: 'b', title: 'The Bridge' },
    { id: 'r', slug: 'r', title: 'The Revlon Girl' },
    { id: 'i', slug: 'i', title: 'Iphigenie en Tauride - English National Opera' },
  ],
};
const pool = buildPool(facts);
const good = {
  angle: 'last chance',
  subject: 'The Revlon Girl, 83/100, closes Saturday',
  preheader: 'It scores 83. The Bridge, at the Bush, ends Wednesday too.',
  lede: 'The best-reviewed show in London right now is leaving. The Revlon Girl (83) closes Saturday, and The Bridge (76) closes Wednesday.',
};

test('a clean candidate passes the code checks', () => {
  assert.deepEqual(checkCandidate(good, pool), []);
});

test('the old template phrasing is rejected (owner, 2026-11-08)', () => {
  for (const subject of ['The Bridge opens to strong reviews', 'A big week for London theatre', '8 shows open in London, with critics', 'Four shows opened, two scoring 75 or higher']) {
    assert.ok(checkCandidate({ ...good, subject }, pool).length, subject);
  }
});

test('numbers and weekdays must come from the facts', () => {
  assert.match(checkCandidate({ ...good, subject: 'The Revlon Girl scores a 91' }, pool).join(), /not in the facts: 91/);
  assert.match(checkCandidate({ ...good, subject: 'The Revlon Girl closes Friday' }, pool).join(), /Friday/);
  assert.deepEqual(numbersIn('two shows, 83 and 76 on Nov 14, up 2.35%'), ['83', '76', '2.35', '2']);
});

test('a dash inside a show title is not flagged as our punctuation', () => {
  const c = { ...good, lede: `${good.lede} Iphigenie en Tauride - English National Opera opened Friday at 66.` };
  assert.ok(!checkCandidate({ ...c, lede: c.lede.replace(' Friday', '') }, pool).some(p => /dash/.test(p)));
});

test('a subject too close to a recent one is rejected; preheader may not repeat the subject', () => {
  assert.match(checkCandidate(good, pool, ['The Revlon Girl closes this weekend']).join(), /recent/);
  assert.match(checkCandidate({ ...good, preheader: 'The Revlon Girl closes Saturday at the Park Theatre' }, pool).join(), /repeats the subject/);
});

test('writeSubject returns the judge\'s pick plus alternates, after GPT approval', async () => {
  const second = { ...good, angle: 'the one to book', subject: 'The Bridge hits 76/100 and ends Wednesday', preheader: 'Critics scored it 76. The Revlon Girl (83) ends Saturday too.' };
  const bad = { ...good, angle: 'template', subject: 'The Bridge opens to strong reviews' };
  const r = await writeSubject(facts, { deps: {
    writer: async () => ({ candidates: [good, bad, second] }),
    checker: async () => ({ supported: true, problems: [] }),
    judge: async () => ({ ranking: [1, 0], why: 'urgent and specific' }),
  } });
  assert.equal(r.subject, 'The Bridge hits 76/100 and ends Wednesday');
  assert.deepEqual(r.alternates.map(a => a.subject), [good.subject]);
  assert.equal(r.rejected, 1);
  assert.deepEqual(r.showRefs.map(s => s.id).sort(), ['b', 'r']);
});

test('GPT rejection, API failure and no survivors all fall back (null), never throw', async () => {
  const no = await writeSubject(facts, { deps: { writer: async () => ({ candidates: [good] }), checker: async () => ({ supported: false, problems: ['x'] }) } });
  assert.equal(no, null);
  const boom = await writeSubject(facts, { deps: { writer: async () => { throw new Error('HTTP 529'); } } });
  assert.equal(boom, null);
});

test('rejections are fed back for one rewrite', async () => {
  const prompts = [];
  const r = await writeSubject(facts, { deps: {
    writer: async (p) => { prompts.push(p); return { candidates: [prompts.length === 1 ? { ...good, subject: 'A big week for London theatre' } : good] }; },
    checker: async () => ({ supported: true, problems: [] }),
  } });
  assert.equal(r.subject, good.subject);
  assert.match(prompts[1], /rejected for these reasons/);
});

test('overrides and missing keys turn the writer off', () => {
  assert.match(aiSubjectDisabledReason({ ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', SUBJECT_OVERRIDE: 'x' }), /OVERRIDE/);
  assert.match(aiSubjectDisabledReason({ OPENAI_API_KEY: 'k' }), /ANTHROPIC/);
  assert.match(aiSubjectDisabledReason({ ANTHROPIC_API_KEY: 'k' }), /OPENAI/);
  assert.match(aiSubjectDisabledReason({ ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k', NEWSLETTER_AI_SUBJECT_DISABLED: 'true' }), /DISABLED/);
  assert.equal(aiSubjectDisabledReason({ ANTHROPIC_API_KEY: 'k', OPENAI_API_KEY: 'k' }), null);
});

test('review findings (2026-11-08): relative dates, wrong decimals, stray dates, other shows, title-substring words', () => {
  assert.match(checkCandidate({ ...good, subject: 'The Revlon Girl closes tomorrow' }, pool).join(), /relative date/);
  assert.match(checkCandidate({ ...good, preheader: 'Catch The Bridge tonight before it is gone for good.' }, pool).join(), /relative date/);
  assert.match(checkCandidate({ ...good, subject: 'The Revlon Girl closes Nov 15' }, pool).join(), /date the facts do not/);
  assert.match(checkCandidate({ ...good, subject: 'Hamilton and The Revlon Girl' }, pool).join(), /not in this email: Hamilton/);
  // "Tru" is a known title; stripping must not eat the start of "Truly".
  assert.match(checkCandidate({ ...good, subject: 'Truly the best: The Revlon Girl' }, pool).join(), /AI-sounding/);
  // The coverage line alone never vouches for a weekday.
  const p2 = buildPool({ ...facts, lines: ['The email covers the week of Monday, Nov 2 to Sunday, Nov 8.', facts.lines[1]] });
  assert.match(checkCandidate({ ...good, subject: 'The Bridge closes Sunday', lede: good.lede.replace(/The Revlon Girl \(83\) closes Saturday, and /, '') }, p2).join(), /Sunday/);
});

test('a candidate whose checker call fails is skipped, others survive', async () => {
  const second = { ...good, subject: 'The Bridge hits 76/100 and ends Wednesday', preheader: 'Critics scored it 76. The Revlon Girl (83) ends Saturday too.' };
  let n = 0;
  const r = await writeSubject(facts, { deps: {
    writer: async () => ({ candidates: [good, second] }),
    checker: async () => { if (n++ === 0) throw new Error('timeout'); return { supported: true, problems: [] }; },
  } });
  assert.ok(r && r.rejected === 1);
});

test('a run past its deadline falls back', async () => {
  const r = await writeSubject(facts, { deps: { deadlineMs: -1, writer: async () => ({ candidates: [good] }), checker: async () => ({ supported: true, problems: [] }) } });
  assert.equal(r, null);
});

test('an earlier subject for the same issue is reused only while it still checks out', () => {
  const prev = { ...good, alternates: [] };
  assert.equal(reusable(prev, facts).subject, good.subject);
  const moved = { ...facts, lines: facts.lines.map(l => l.replace('Critic Score 83', 'Critic Score 82')) };
  assert.equal(reusable(prev, moved), null);
});

test('short form of a long title counts as that show, not as other shows inside it (live run, 2026-11-09)', () => {
  const f = {
    edition: 'broadway',
    lines: ['Closing soon: School Girls; Or, The African Mean Girls Play, Broadway. Final performance Sunday, Nov 15. Critic Score 84/100 from 34 critics.'],
    titles: [{ id: 's', slug: 's', title: 'School Girls; Or, The African Mean Girls Play' }],
    knownTitles: ['School Girls; Or, The African Mean Girls Play', 'Girls', 'Mean Girls', 'Hamilton'],
  };
  const p = buildPool(f);
  const c = { angle: 'last chance', subject: 'School Girls, 84/100, closes Sunday, Nov 15', preheader: 'It scores 84/100 from 34 critics before it closes.', lede: 'School Girls (84) ends its Broadway run Sunday, Nov 15, and critics loved it all the way.' };
  assert.deepEqual(checkCandidate(c, p), []);
  assert.match(checkCandidate({ ...c, lede: c.lede + ' Hamilton plays on.' }, p).join(), /Hamilton/);
});

test('openings lead: with this week\'s openings in the facts, a closings-only subject or first sentence is rejected (owner, 2026-11-09)', () => {
  const f = { ...facts, leadTitles: ['The Bridge'] };
  const p = buildPool(f);
  const closingLead = { angle: 'last chance', subject: 'The Revlon Girl, 83/100, closes Saturday', preheader: 'It scores 83. Plus The Bridge, at the Bush.', lede: 'The Revlon Girl (83) closes Saturday, so this is the last call. The Bridge (76) is the other one to catch.' };
  const probs = checkCandidate(closingLead, p).join();
  assert.match(probs, /subject must be about this week's openings/);
  assert.match(probs, /first sentence must name one of this week's openings/);
  const openingLead = { angle: 'best opening', subject: 'The Bridge scores a solid 76/100 at the Bush', preheader: 'Critics scored it 76. The Revlon Girl (83) closes Saturday.', lede: 'The Bridge (76) is the week\'s new opening, and critics liked it. The Revlon Girl (83) closes Saturday.' };
  assert.deepEqual(checkCandidate(openingLead, p), []);
  // A group angle on the openings is fine without a title.
  assert.ok(!checkCandidate({ ...openingLead, subject: 'How the week\'s London openings landed' }, p).some(x => /subject must/.test(x)));
  // No openings this week: closings may lead.
  assert.deepEqual(checkCandidate(closingLead, buildPool(facts)), []);
});

// Owner, 2026-11-15 (West End weekly): "Cloud 9 (77) opened ... and is Recommended
// from 33 reviews", "Critics recommend Cloud 9 at the Lyttelton", "Dogstar gets a
// Mixed 64". The Critic Score is the product; the tier label is not the news.
const weFacts = {
  edition: 'west-end',
  lines: [
    'Opening: Cloud 9, West End, play at Lyttelton Theatre, opened this week, on Tuesday, Nov 10. Critic Score 77/100 from 33 critics.',
    'Opening: Dogstar, Off West End, play at Hampstead Theatre, opened this week, on Monday, Nov 9. Critic Score 64/100 from 26 critics.',
  ],
  leadTitles: ['Cloud 9', 'Dogstar'],
  knownTitles: ['Cloud 9', 'Dogstar'],
  titles: [{ id: 'c', slug: 'c', title: 'Cloud 9' }, { id: 'd', slug: 'd', title: 'Dogstar' }],
};
const wePool = buildPool(weFacts);
const goodWe = {
  angle: 'best reviewed',
  subject: 'Cloud 9 lands at a solid 77/100 from 33 critics',
  preheader: 'Dogstar, at Hampstead, scores 64/100 from 26 critics.',
  lede: 'Cloud 9 lands at a solid 77/100, the best of a quiet week. Off West End, Dogstar trails at 64/100.',
};

test('the owner\'s score-first subject passes', () => {
  assert.deepEqual(checkCandidate(goodWe, wePool), []);
});

test('tier labels and "recommended" are rejected in subject, preheader and lede', () => {
  for (const bad of [
    { subject: 'Critics recommend Cloud 9 at the Lyttelton' },
    { subject: 'Dogstar gets a Mixed 64 at Hampstead Theatre' },
    { lede: 'Cloud 9 (77) opened at the Lyttelton Theatre on Tuesday, and is Recommended from 33 reviews. Dogstar opened on Monday.' },
    { preheader: 'Cloud 9 is Worth Seeing and Dogstar is Mixed at 64' },
    { lede: 'Cloud 9 opened on Tuesday with a Critical Gold score of 77. Dogstar (64) opened Monday.' },
  ]) {
    assert.ok(checkCandidate({ ...goodWe, ...bad }, wePool).some(p => /tier label|recommend/.test(p)), JSON.stringify(bad));
  }
});

test('a show named in the subject must carry its Critic Score; a title with a label word in it is fine', () => {
  assert.match(checkCandidate({ ...goodWe, subject: 'Cloud 9 lands at the Lyttelton on Tuesday' }, wePool).join(), /must state that show's Critic Score/);
  // group subjects that name no show are exempt
  assert.ok(!checkCandidate({ ...goodWe, subject: 'Two London openings, one standout score' }, wePool).some(p => /Critic Score number/.test(p)));
  const mixed = buildPool({ ...weFacts, lines: ['Opening: Mixed Feelings, West End. Critic Score 70/100 from 12 critics.'], titles: [{ id: 'm', slug: 'm', title: 'Mixed Feelings' }], leadTitles: [], knownTitles: [] });
  assert.deepEqual(checkCandidate({ angle: 'x', subject: 'Mixed Feelings scores 70/100 from 12 critics', preheader: 'Critics were warm on the opening night at the theatre.', lede: 'Mixed Feelings scores 70/100, and the notices were warm across the board for a small show.' }, mixed), []);
});

test('the opening paragraph\'s first sentence gives the lead show\'s score', () => {
  const noScore = { ...goodWe, lede: 'Cloud 9 got warm notices from critics across the board this week. Dogstar (64) trails it by a little.' };
  assert.match(checkCandidate(noScore, wePool).join(), /first sentence names a show, so it must give that show's Critic Score/);
});

test('the fact sheet gives scores as N/100 and the writer is told the score is the star', () => {
  assert.ok(wePool.scoreNumbers.has('77') && wePool.scoreNumbers.has('64'));
  const prompt = writerPrompt(wePool);
  assert.match(prompt, /THE CRITIC SCORE IS THE STAR/);
  assert.match(prompt, /77\/100 from 33 critics/);
  assert.match(prompt, /Never use our tier labels/);
});

test('an abbreviation in the first sentence does not cut it before the Critic Score (ship-check, 2026-11-15)', () => {
  const lede = "The Bridge opened at St. Ann's Warehouse on Tuesday and scores 76/100. The Revlon Girl (83) closes Saturday.";
  assert.equal(firstSentence(lede), "The Bridge opened at St. Ann's Warehouse on Tuesday and scores 76/100.");
  assert.equal(firstSentence('Ms. Blakk for President opens at 70/100. More.'), 'Ms. Blakk for President opens at 70/100.');
  assert.equal(firstSentence('Cloud 9 opened Tuesday. It scores 77/100.'), 'Cloud 9 opened Tuesday.');
  assert.deepEqual(checkCandidate({ ...good, lede: "The Bridge scores 76/100 at St. Ann's, and The Revlon Girl (83) closes Saturday." }, pool), []);
});

test('tier-label and "recommend" bans cover the inflected and lowercase forms', () => {
  for (const bad of ['Critics are recommending The Bridge at 76/100', 'A strong recommendation: The Bridge, 76/100', 'The Bridge scores a mixed 76/100', 'The Bridge lands at Mixed (76)', 'The Bridge gets a mixed 76']) {
    const p = checkCandidate({ ...good, subject: bad }, pool).join('|');
    assert.ok(/tier label|recommend/.test(p), `${bad} should be rejected, got: ${p}`);
  }
});

test('the writer prompt never asks for a recommendation angle while the checker bans the word', () => {
  assert.doesNotMatch(writerPrompt(pool), /\ba recommendation\b/);
});

test('plain English about mixed reviews or worth seeing is not a banned tier label', () => {
  for (const ok of ['Reviews were mixed (5 critics) but The Bridge hits 76/100', 'A critical miss for the Old Vic, and The Bridge at 76/100']) {
    const p = checkCandidate({ ...good, subject: ok }, pool).filter(x => /tier label/.test(x));
    assert.deepEqual(p, [], ok);
  }
});

test('the lede does not repeat what the cards show: venue, opening date, critic quote (owner, 2026-11-15)', () => {
  const bad = 'Here There Are Blueberries opened at the Ethel Barrymore Theatre on Monday and scores 82/100 from 24 critics. Frank Scheck of New York Stage Review gave it 98 out of 100.';
  assert.equal(cardDetailRepeats(bad).length, 4);
  assert.match(cardDetailRepeats(bad).join(), /review or critic count/);
  assert.match(cardDetailRepeats('Nero scores 13/100, which a critic gave 13 out of 100.').join(), /critics do not give one/);
  assert.match(cardDetailRepeats('Cloud 9 lands at 77/100 from 36 critics.').join(), /review or critic count/);
  assert.deepEqual(cardDetailRepeats('Cloud 9 lands at a solid 77/100, the best of a quiet week. Dogstar trails at 64.'), []);
  // closings and previews may still name a weekday; only an opening's venue/date is banned
  assert.deepEqual(cardDetailRepeats('The Revlon Girl (83) closes Saturday.'), []);
  const withDetail = { ...goodWe, lede: 'Cloud 9 opened at the Lyttelton Theatre on Tuesday and scores 77/100. Off West End, Dogstar trails at 64/100.' };
  assert.match(checkCandidate(withDetail, wePool).join(), /lede says where or when a show opened/);
  assert.match(writerPrompt(wePool), /NEVER repeat venues, opening dates/);
});

test('cardDetailRepeats: score and upcoming phrasing are not card detail; facts-named venues and critics are (ship-check review, 2026-11-15)', () => {
  const f = { edition: 'broadway', titles: [{ id: 'd', slug: 'd', title: 'Dogstar' }], knownTitles: [], lines: [
    'Opening: Dogstar, Off West End, play at Hampstead Theatre, opened this week, on Monday, Nov 9. Critic Score 64/100 from 26 critics.',
    'Opening: Cats, Broadway, musical at Winter Garden, opened this week, on Tuesday, Nov 10. Critic Score 80/100 from 20 critics.',
    "Rave of the week: our score for Mike Wells (The Reviews Hub)'s review of Dogstar is 99 out of 100."] };
  const p = buildPool(f);
  assert.deepEqual(p.venueNames, ['Hampstead Theatre', 'Winter Garden']);
  assert.deepEqual(p.criticNames, ['Mike Wells', 'The Reviews Hub']);
  const n = (l) => cardDetailRepeats(l, { venues: p.venueNames, critics: p.criticNames }).length;
  for (const ok of ['Cats opens at 70/100.', 'The Fantasticks opens on Monday.', 'Cloud 9 lands at 77/100.', 'Cats closes Saturday.']) assert.equal(n(ok), 0, ok);
  for (const bad of ['Dogstar opened at Hampstead Theatre.', 'Cats opened to praise at the Winter Garden.', 'Dogstar opened Nov 9 at Hampstead.', 'Mike Wells gave Dogstar 99 out of 100.', 'Dogstar opened Tues.', 'Dogstar was praised by The Reviews Hub.']) assert.ok(n(bad) > 0, bad);
});

test('the lede and subject lead with a West End opening, never an off-market one (owner, 2026-11-15)', () => {
  const pool = { ...wePool, topLeadTitles: ['Cloud 9'] };
  const offFirst = { ...goodWe, subject: 'Dogstar scores 64/100, the week\'s low', lede: 'Dogstar scores 64/100, the lowest of the week. Cloud 9 did better at 77/100.' };
  const r = checkCandidate(offFirst, pool).join();
  assert.match(r, /must lead with a West End opening/);
  assert.match(r, /subject that names an opening must name a West End one/);
  assert.deepEqual(checkCandidate(goodWe, pool), []);
  // no main-market opening this week: an off-market lead is fine
  assert.deepEqual(checkCandidate(offFirst, { ...wePool, topLeadTitles: [] }).filter(x => /West End opening/.test(x)), []);
});

test('the "gave a score" guard does not reject our own wording or critic praise (ship-check, BRO-7570)', () => {
  const n = (l) => cardDetailRepeats(l).filter(x => /critics do not give one/.test(x)).length;
  for (const ok of ['Cloud 9 rates a solid 77/100.', 'The top-rated Cloud 9 lands at 77/100.', 'Critics gave Cloud 9 a warm welcome.', 'Critics rated the cast highly.']) assert.equal(n(ok), 0, ok);
  for (const bad of ['Nero, which a critic gave 13 out of 100.', 'Critics rated it 64.', 'One reviewer awarded it 98/100.']) assert.equal(n(bad), 1, bad);
  // a missing critic name must not turn "a critic" into a banned phrase
  const p = buildPool({ ...weFacts, lines: [...weFacts.lines, "Rave of the week: our score for a critic (The Stage)'s review of Dogstar is 99 out of 100."] });
  assert.ok(!p.criticNames.includes('a critic'));
});

// ── Reception (owner, 2026-11-22) ──────────────────────────────────────────
// Real 2026-11-16 scores: Eurotrash 23 of 26 reviews at 70+, one pan at 16.
const EUROTRASH = [16, 56, 62, 71, 73, 74, 76, 76, 78, 79, 79, 80, 81, 82, 82, 84, 85, 87, 88, 88, 90, 90, 92, 94, 96, 100];
const DOGSTAR = [35, 37, 39, 44, 55, 55, 58, 59, 60, 60, 62, 62, 65, 66, 68, 68, 73, 74, 75, 75, 78, 81, 82, 82, 84, 84, 89];

test('receptionOf: one pan does not make a split; a real two-sided spread does', () => {
  assert.equal(receptionOf(EUROTRASH).verdict, 'liked');
  assert.equal(receptionOf(DOGSTAR).verdict, 'mixed');
  assert.equal(receptionOf([20, 30, 40, 85, 90, 95]).verdict, 'split');
  assert.equal(receptionOf([20, 30, 35, 40, 45]).verdict, 'disliked');
  assert.equal(receptionOf([90, 20]), null, 'too few reviews to say');
  assert.match(receptionLine('Eurotrash', EUROTRASH), /broadly liked it.*not split/);
  assert.doesNotMatch(receptionLine('Eurotrash', EUROTRASH), /\d/, 'words only, so no stray numbers reach the writer');
});

const rxFacts = {
  edition: 'west-end',
  lines: [
    'The email covers the week of Monday, Nov 16 to Sunday, Nov 22.',
    'Opening: Eurotrash, Off West End, play at Soho Theatre, opened this week, on Tuesday, Nov 17. Critic Score 77/100 from 26 critics.',
    'Opening: Goblin, Off West End, play at Bush Theatre, opened this week, on Wednesday, Nov 18. Critic Score 70/100 from 9 critics.',
    "Rave of the week: our score for Jane Critic (The Paper)'s review of Eurotrash is 100 out of 100.",
    "Pan of the week: our score for John Critic (The Other Paper)'s review of Eurotrash is 16 out of 100.",
    receptionLine('Eurotrash', EUROTRASH),
    receptionLine('Goblin', [60, 65, 70, 72, 75, 78, 80, 82, 85]),
  ],
  reception: [{ title: 'Eurotrash', verdict: 'liked' }, { title: 'Goblin', verdict: 'liked' }],
  titles: [{ id: 'e', slug: 'e', title: 'Eurotrash' }, { id: 'g', slug: 'g', title: 'Goblin' }],
  leadTitles: ['Eurotrash', 'Goblin'],
};
const rxPool = buildPool(rxFacts);
const rxGood = {
  angle: 'best-reviewed opening',
  subject: 'Eurotrash lands at a solid 77/100 from 26 critics',
  preheader: 'Goblin also opened and sits at 70. Critics were won over by both.',
  lede: 'Eurotrash lands at a solid 77/100 on the back of warm reviews. Goblin (70) is the other London opening of the week.',
};

test('a well-liked show with one pan passes when written straight', () => {
  assert.deepEqual(checkCandidate(rxGood, rxPool), []);
});

test('the 2026-11-16 West End and Broadway outputs are rejected', () => {
  // West End, as drafted.
  const we = {
    angle: 'split verdict',
    subject: 'Eurotrash splits the room at 77/100 from 26 critics',
    preheader: 'Our review scores for it run from a 100 rave to a 16 pan. Goblin and Florence also opened.',
    lede: 'Eurotrash settles at 77/100, but the reviews behind that number are far from settled. Our scores for individual write-ups run all the way from 100 down to 16, so this is one to read up on before you book.',
  };
  const p = checkCandidate(we, rxPool).join('\n');
  assert.match(p, /subject says critics were split/);
  assert.match(p, /preheader (?:says critics were split|uses one review's score \(16\))/);
  assert.match(p, /lede says critics were split/);
  // Broadway pattern: lead the preview with the pan, "not every critic was on board".
  assert.match(checkCandidate({ ...rxGood, preheader: 'It also drew the harshest review of the week, which we score at 16/100.' }, rxPool).join(), /one review's score \(16\)/);
  assert.match(checkCandidate({ ...rxGood, lede: `${rxGood.lede} It also drew the pan of the week, so not every critic was on board.` }, rxPool).join(), /lede says critics were split/);
});

test('split language is allowed about a show whose reception was split', () => {
  const f = { ...rxFacts, reception: [{ title: 'Eurotrash', verdict: 'split' }, { title: 'Goblin', verdict: 'liked' }] };
  const c = { ...rxGood, subject: 'Eurotrash splits critics at 77/100 from 26' };
  assert.ok(!checkCandidate(c, buildPool(f)).some(x => /split/.test(x)), checkCandidate(c, buildPool(f)).join());
  // Still wrong about the other show.
  assert.match(checkCandidate({ ...c, preheader: 'Goblin divided critics too and sits at 70.' }, buildPool(f)).join(), /preheader says critics were split/);
});

test('subject and preview text may not credit a critic with a score (Nov 9: "Frank Scheck gave it 98 out of 100")', () => {
  assert.match(checkCandidate({ ...rxGood, preheader: 'Jane Critic gave it 100 out of 100. Goblin also opened at 70.' }, rxPool).join(), /preheader says a critic gave a score/);
  assert.match(checkCandidate({ ...rxGood, preheader: 'Jane Critic called it the best of the year. Goblin sits at 70.' }, rxPool).join(), /preheader names a critic or outlet \(Jane Critic\)/);
});

test('the writer prompt offers the split angle only when a show was split', () => {
  assert.doesNotMatch(writerPrompt(rxPool), /the split verdict/);
  assert.match(writerPrompt(buildPool({ ...rxFacts, reception: [{ title: 'Eurotrash', verdict: 'split' }] })), /the split verdict/);
  assert.match(writerPrompt(rxPool), /Reception/);
});

test('second-opinion cases: honest copy passes, other split phrasings are caught, one outlier keeps a consensus', () => {
  // One pan among six reviews is still a show critics liked.
  assert.equal(receptionOf([90, 90, 90, 90, 90, 30]).verdict, 'liked');
  assert.equal(receptionOf([80, 80, 40, 40]).verdict, 'split');
  assert.doesNotMatch(receptionLine('X', [75, 75, 72, 60, 60, 40, 30]), /middling/);
  const check = (field, text) => checkCandidate({ ...rxGood, [field]: text }, rxPool).filter(x => /split/.test(x));
  for (const ok of ['Eurotrash, a family divided by war, lands at a solid 77/100', 'Goblin sits at 70. Not everyone will want three hours.', 'Goblin sits at 70, a split-level set and all.']) {
    assert.deepEqual(check('preheader', ok), [], ok);
  }
  for (const bad of ['Critics disagreed on Goblin, which sits at 70.', 'Goblin is a love it or loathe it show at 70.', 'Critics at odds over Goblin at 70.', 'Goblin divides critics and sits at 70.', 'Goblin was not unanimous and sits at 70.']) {
    assert.ok(check('preheader', bad).length, bad);
  }
  // A real Critic Score that equals the pan's number is not the pan.
  const f = { ...rxFacts, lines: [...rxFacts.lines, 'Opening: Gloom, Off West End, play, opened this week, on Friday, Nov 20. Critic Score 16/100 from 5 critics.'], titles: [...rxFacts.titles, { id: 'gl', slug: 'gl', title: 'Gloom' }] };
  assert.ok(!checkCandidate({ ...rxGood, preheader: 'Goblin sits at 70 and Gloom sinks to 16/100.' }, buildPool(f)).some(x => /one review/.test(x)));
});

test('ship-check cases (2026-11-22)', () => {
  // Star bands: 70 is three stars, 50 is two.
  assert.notEqual(receptionOf([70, 70, 50]).verdict, 'liked');
  assert.equal(receptionOf([null, '', 90, 90, 90]).verdict, 'liked', 'null and blank are not pans');
  assert.match(receptionLine('X', [80, 40, 60]), /reviews were mixed/);
  assert.match(receptionLine('X', [60, 60, 65, 80, 45]), /mostly middling/);
  // One split show does not license split talk about another in the same field.
  const f = { ...rxFacts, reception: [{ title: 'Eurotrash', verdict: 'split' }, { title: 'Goblin', verdict: 'liked' }] };
  const fp = buildPool(f);
  assert.match(checkCandidate({ ...rxGood, lede: 'Eurotrash lands at 77/100 and splits the room. Goblin divided critics at 70.' }, fp).join(), /lede says critics were split/);
  assert.match(checkCandidate({ ...rxGood, lede: 'Eurotrash and Goblin both divided critics, at 77/100 and 70.' }, fp).join(), /lede says critics were split/);
  for (const bad of ["Critics weren't unanimous on Goblin at 70.", 'Some critics loved Goblin, others did not.', 'Critics are at loggerheads over Goblin at 70.', 'Reviews ran hot and cold for Goblin at 70.']) {
    assert.ok(checkCandidate({ ...rxGood, preheader: bad }, rxPool).some(x => /split/.test(x)), bad);
  }
  for (const ok of ['Goblin, about a polarizing figure, sits at 70.', 'Goblin, a contentious history play, sits at 70.']) {
    assert.ok(!checkCandidate({ ...rxGood, preheader: ok }, rxPool).some(x => /split/.test(x)), ok);
  }
  // The rave of a disliked show is 100: "42/100" elsewhere is not that rave.
  const d = {
    ...rxFacts,
    lines: [rxFacts.lines[0], 'Opening: Dud, Off West End, play, opened this week, on Friday, Nov 20. Critic Score 42/100 from 20 critics.',
      "Rave of the week: our score for Jane Critic (The Paper)'s review of Dud is 100 out of 100.",
      "Pan of the week: our score for John Critic (The Other Paper)'s review of Goblin is 20 out of 100."],
    reception: [{ title: 'Dud', verdict: 'disliked' }, { title: 'Goblin', verdict: 'liked' }],
    titles: [{ id: 'd', slug: 'd', title: 'Dud' }, { id: 'g', slug: 'g', title: 'Goblin' }],
    leadTitles: ['Dud'],
  };
  const dp = buildPool(d);
  const ok = { angle: 'a', subject: 'Dud stumbles to a weak 42/100 from 20 critics', preheader: 'Goblin fares better. Critics were won over there.', lede: 'Dud lands at a weak 42/100, a cold reception all round. Goblin did better.' };
  assert.ok(!checkCandidate(ok, dp).some(x => /one review/.test(x)), checkCandidate(ok, dp).join());
  assert.match(checkCandidate({ ...ok, preheader: 'One critic scored Dud a perfect 100 anyway.' }, dp).join(), /one review's score \(100\)/);
});

// BRO-8053: the Sunday refresh of 2026-11-16 told West End readers Top Gunchained's
// "final performance is Saturday, Nov 21" on Sunday the 22nd.
const tgFacts = {
  ...rxFacts,
  lines: [
    ...rxFacts.lines,
    'Opening: Top Gunchained, Off West End, play at Some Theatre, opened this week, on Tuesday, Nov 17. Critic Score 79/100 from 6 critics. It has already closed: its final performance was Saturday, Nov 21. Never write that readers can still see it or that it is closing.',
    closedFactLine('Top Gunchained'),
  ],
  titles: [...rxFacts.titles, { id: 't', slug: 't', title: 'Top Gunchained' }],
  leadTitles: [...rxFacts.leadTitles, 'Top Gunchained'],
};
const tgPool = buildPool(tgFacts);
const tgGood = {
  angle: 'best-reviewed opening',
  subject: 'Top Gunchained hits 79/100 from 6 critics',
  preheader: 'It was the week\'s best London score. Eurotrash is close behind at 77.',
  lede: 'Top Gunchained was the best-scoring London opening this week at a solid 79/100. Eurotrash is close behind at 77, and Goblin lands at 70.',
};

test('a show that already closed may be praised but never called still on or closing (BRO-8053)', () => {
  assert.deepEqual(tgPool.closedTitles, ['Top Gunchained']);
  // Only the closed-show rule here; tgGood leads with a thin show on purpose (see BRO-8064 tests).
  assert.doesNotMatch(checkCandidate(tgGood, tgPool).join(), /already closed/);
  // The live 2026-11-22 preheader.
  assert.match(checkCandidate({ ...tgGood, preheader: "It's the week's best London score, and its final performance is Saturday, Nov 21." }, tgPool).join(), /preheader talks about a show that has already closed/);
  assert.match(checkCandidate({ ...tgGood, subject: 'Last chance: Top Gunchained hits 79/100' }, tgPool).join(), /subject talks about a show that has already closed/);
  assert.match(checkCandidate({ ...tgGood, lede: 'Top Gunchained scores 79/100 and closes Saturday. Eurotrash sits at 77, Goblin at 70.' }, tgPool).join(), /lede talks about a show that has already closed/);
  // Closing words about a show still running stay allowed.
  assert.doesNotMatch(checkCandidate({ ...tgGood, preheader: 'Eurotrash is close behind at 77 and still running.' }, tgPool).join(), /already closed/);
  // Nothing closed: the check is off (base fixture says "ends Wednesday" of a running show).
  assert.deepEqual(pool.closedTitles, []);
});

test('closed-show check: review cases (comma titles, follow-on sentences, phrasings, other shows, alternates)', () => {
  const NOT_ON = ' Never write that readers can still see it or that it is closing.';
  const f = {
    ...rxFacts,
    lines: [...rxFacts.lines, `Opening: Oh, Mary!, Off West End, play at Some Theatre, opened this week, on Tuesday, Nov 17. Critic Score 79/100 from 6 critics. It has already closed: its final performance was Saturday, Nov 21.${NOT_ON}`, closedFactLine('Oh, Mary!')],
    titles: [...rxFacts.titles, { id: 'o', slug: 'o', title: 'Oh, Mary!' }],
    leadTitles: [...rxFacts.leadTitles, 'Oh, Mary!'],
  };
  const fp = buildPool(f);
  assert.ok(fp.closedTitles.includes('Oh, Mary!'), 'a comma in the title does not cut it short');
  const ok = { angle: 'best-reviewed opening', subject: 'Oh, Mary! hits 79/100 from 6 critics', preheader: 'It topped London this week. Eurotrash sits at 77.', lede: 'Oh, Mary! was the best-scoring London opening at a solid 79/100. Eurotrash is close behind at 77, and Goblin lands at 70.' };
  assert.doesNotMatch(checkCandidate(ok, fp).join(), /already closed/);
  const bad = (field, text) => assert.match(checkCandidate({ ...ok, [field]: text }, fp).join(), /already closed/, text);
  bad('subject', 'Last chance: Oh, Mary! hits 79/100');
  // A follow-on sentence that names no show is about the show named before it.
  bad('lede', 'Eurotrash sits at 77. Oh, Mary! scored 79/100. Its final performance is Saturday, Nov 21.');
  for (const t of ['Its final performance Saturday, Nov 21.', 'Final performances end Saturday.', 'It is in its final weekend.', 'It ends Nov 21.', "Don't miss it.", 'Hurry, it wraps up Saturday.', 'You have until Saturday.', 'Its final performance takes place Saturday.']) bad('preheader', t);
  // Not about the run continuing, or about another show.
  const fine = (field, text) => assert.doesNotMatch(checkCandidate({ ...ok, [field]: text }, fp).join(), /already closed/, text);
  fine('preheader', 'It opened last week to strong reviews. Eurotrash sits at 77.');
  fine('preheader', 'Its final performance was Saturday. Eurotrash sits at 77.');
  fine('lede', 'Oh, Mary! led London at a solid 79/100, and Eurotrash is closing Saturday, Nov 28. Goblin lands at 70.');
});

test('a reused subject drops saved alternates that today\'s checks reject (BRO-8053)', () => {
  const prev = { ...rxGood, subject: 'Three London openings, with Eurotrash at 77/100', alternates: [
    { subject: 'Top Gunchained hits 79/100, final performance Saturday', preheader: 'Eurotrash is close behind and sits at 77.', angle: 'last chance' },
    { subject: 'Three openings in London, Eurotrash at 77/100', preheader: 'Goblin also opened this week and sits at 70.', angle: 'the week as a group' },
  ] };
  const r = reusable(prev, tgFacts);
  assert.ok(r, 'the kept candidate still passes: ' + checkCandidate(prev, tgPool).join(' | '));
  assert.deepEqual(r.alternates.map(a => a.subject), ['Three openings in London, Eurotrash at 77/100']);
});

test('closed-show check: second review round (attribution by position, phrasings, titles ending in "!", any fact line)', () => {
  const f = {
    ...rxFacts,
    lines: [...rxFacts.lines, 'Rave of the week: our score for A Critic (Outlet)\'s review of Oh, Mary! is 95 out of 100.', closedFactLine('Oh, Mary!')],
    titles: [...rxFacts.titles, { id: 'o', slug: 'o', title: 'Oh, Mary!' }],
    leadTitles: [...rxFacts.leadTitles, 'Oh, Mary!'],
  };
  const fp = buildPool(f);
  assert.ok(fp.closedTitles.includes('Oh, Mary!'), 'a closed show named only by a rave line still counts');
  const ok = { angle: 'best-reviewed opening', subject: 'Eurotrash lands at 77/100 from 26 critics', preheader: 'Goblin also opened this week and sits at 70.', lede: 'Eurotrash was the best-scoring London opening at a solid 77/100. Goblin lands at 70.' };
  assert.deepEqual(checkCandidate(ok, fp), []);
  const bad = (field, text) => assert.match(checkCandidate({ ...ok, [field]: text }, fp).join(), /already closed/, text);
  const fine = (field, text) => assert.doesNotMatch(checkCandidate({ ...ok, [field]: text }, fp).join(), /already closed/, text);
  // Closing words go with the show named just before them.
  bad('preheader', 'Eurotrash sits at 77 and Oh, Mary! closes Saturday.');
  fine('preheader', 'Oh, Mary! drew a rave and Eurotrash closes Saturday, Nov 28.');
  bad('preheader', 'One rave is closing Saturday: Oh, Mary!');
  bad('lede', 'Eurotrash sits at 77 and Oh, Mary! drew a rave; both are still running.');
  for (const t of ['Oh, Mary! ends its West End run Saturday.', 'Oh, Mary! is leaving Saturday.', 'Oh, Mary! is currently playing.', 'Oh, Mary! was extended.', 'Oh, Mary! is wrapping up.', 'Catch Oh, Mary! now.']) bad('preheader', t);
  for (const t of ['Oh, Mary! played its final performance Saturday.', 'Oh, Mary! had a strong run.', 'The show ends darkly in Oh, Mary!', 'A gag running through Oh, Mary! won critics over.', 'Eurotrash is the closest thing to a hit.']) fine('preheader', t);
  // A title ending in "!" does not end the lede's first sentence.
  assert.equal(firstSentence('Oh, Mary! (95) drew a rave. Goblin sits at 70.', ['Oh, Mary!']), 'Oh, Mary! (95) drew a rave.');
});

test('a title shared by a running and a closed show is never treated as closed', () => {
  const f = { ...rxFacts, lines: [...rxFacts.lines, closedFactLine('Goblin: The Return')], titles: [...rxFacts.titles, { id: 'g2', slug: 'g2', title: 'Goblin: The Return' }] };
  const fp = buildPool(f);
  assert.ok(fp.closedTitles.includes('Goblin: The Return'));
  assert.ok(!fp.closedTitles.includes('Goblin'), 'short form "Goblin" belongs to the running show too');
});

// BRO-8064 (owner, 2026-11-22). West End 2026-11-16 went out as "Goblin posts a
// solid 75/100 from 5 critics": one thinly reviewed show, not the top score, in a
// week of seven openings, with numbers that had gone stale (Goblin was 77 from 6).
// The New York lede said The Good Thief "tops every New York opening at 82" with a
// 91 card in the same email.
const W16 = (t, rest) => `Opening: ${t}, Off West End, play at Some Theatre, opened this week, on Tuesday, Nov 17. ${rest}`;
const we16Facts = {
  edition: 'west-end',
  lines: [
    'The email covers the week of Monday, Nov 16 to Sunday, Nov 22.',
    W16('Eurotrash', 'Critic Score 78/100 from 28 critics.'),
    W16('Top Gunchained', 'Critic Score 79/100 from 6 critics. It has already closed: its final performance was Saturday, Nov 21.'),
    W16('Goblin', 'Critic Score 77/100 from 6 critics.'),
    W16('Florence', 'Critic Score 71/100 from 10 critics. It has already closed: its final performance was Saturday, Nov 21.'),
    W16('The Ugly One', 'Critic Score 70/100 from 7 critics.'),
    W16('A Homo Alone 2: Yikes, We Did It Again!', 'Critic Score 68/100 from 12 critics.'),
    W16('Cinderella', 'Critic Score 67/100 from 8 critics.'),
    'Opening: Cranford, Off West End, play at Orange Tree Theatre, opened recently, on Tuesday, Nov 3. Critic Score 87/100 from 25 critics.',
    'Opening: Nero, Off West End, play at Southwark Playhouse, opened recently, on Friday, Nov 6. Critic Score 39/100 from 25 critics.',
    closedFactLine('Top Gunchained'), closedFactLine('Florence'),
  ],
  titles: ['Eurotrash', 'Top Gunchained', 'Goblin', 'Florence', 'The Ugly One', 'A Homo Alone 2: Yikes, We Did It Again!', 'Cinderella', 'Cranford', 'Nero'].map((title, i) => ({ id: `w${i}`, slug: `w${i}`, title })),
  leadTitles: ['Eurotrash', 'Top Gunchained', 'Goblin', 'Florence', 'The Ugly One', 'A Homo Alone 2: Yikes, We Did It Again!', 'Cinderella'],
  topLeadTitles: [],
};
const we16Pool = buildPool(we16Facts);
const we16Good = {
  angle: 'the week as a group',
  subject: 'Seven London openings, with Eurotrash at 78/100',
  preheader: 'Florence and Top Gunchained have already closed; Cranford is still the one to beat.',
  lede: 'Eurotrash lands at a solid 78/100, the most reviewed of seven London openings. A Homo Alone 2 (68) and Cinderella (67) round out a warm week.',
};
const we16Live = {
  angle: 'the surprise',
  subject: 'Goblin posts a solid 75/100 from 5 critics',
  preheader: 'No negative reviews among them. Eurotrash is close behind.',
  lede: "Goblin scores a solid 75/100, and critics broadly liked it without a single negative review. It sits just behind Eurotrash (77), the week's most reviewed London opening.",
};

test('BRO-8064: the roundup leads with the best-supported opening, never a thinly reviewed one', () => {
  assert.deepEqual(we16Pool.leadShows, ['Eurotrash'], 'closed and thin shows never lead; Eurotrash has 28 critics');
  assert.ok(we16Pool.thinTitles.includes('Goblin') && we16Pool.thinTitles.includes('Top Gunchained'));
  assert.match(we16Pool.sheet, /Lead opening: Eurotrash\./);
  assert.match(we16Pool.sheet, /Openings this week: 7 London productions/);
  assert.deepEqual(checkCandidate(we16Good, we16Pool), []);
  const live = checkCandidate(we16Live, we16Pool).join(' | ');
  assert.match(live, /7 shows opened this week, so the subject must cover the week/);
  assert.match(live, /subject names Goblin first; the lead opening is Eurotrash/);
  assert.match(live, /too few critics/);
  assert.match(live, /opening paragraph must start with the lead opening \(Eurotrash\), not Goblin/);
  // Leading with Eurotrash alone still fails: seven shows opened.
  assert.match(checkCandidate({ ...we16Good, subject: 'Eurotrash lands at a solid 78/100 from 28 critics' }, we16Pool).join(), /must cover the week/);
  // Naming two openings, the lead first, is a week subject.
  assert.ok(!checkCandidate({ ...we16Good, subject: 'Eurotrash at 78/100, A Homo Alone 2 at 68' }, we16Pool).some(x => /cover the week|names .* first/.test(x)));
});

test('BRO-8064: every score and critic count sits with its own show, so stale numbers are rewritten, not reused', () => {
  assert.match(checkCandidate({ ...we16Good, subject: 'Seven London openings, with Eurotrash at 75/100' }, we16Pool).join(), /gives Eurotrash a score of 75; its Critic Score is 78/);
  assert.match(checkCandidate({ ...we16Good, lede: 'Eurotrash lands at a solid 78/100 from 27 critics, the pick of seven London openings. Cinderella (67) is warm too.' }, we16Pool).join(), /gives Eurotrash 27 critics; it has 28/);
  assert.match(checkCandidate({ ...we16Good, lede: 'Eurotrash lands at a solid 78/100, the most reviewed of seven London openings. Cinderella (68) is warm too.' }, we16Pool).join(), /Cinderella a score of 68/);
  // A number that belongs to another show (Goblin's stale 75 was Ilford Boy's real score) no longer slips through.
  assert.equal(reusable({ ...we16Live, alternates: [] }, we16Facts), null);
  assert.ok(reusable({ ...we16Good, alternates: [] }, we16Facts));
});

test('BRO-8064: a show is called the top or bottom only when it holds that score among every show listed', () => {
  const bad = (field, text) => assert.match(checkCandidate({ ...we16Good, [field]: text }, we16Pool).join(), /as the (top|bottom)/, text);
  const fine = (field, text) => assert.doesNotMatch(checkCandidate({ ...we16Good, [field]: text }, we16Pool).join(), /as the (top|bottom)/, text);
  bad('subject', 'Eurotrash tops seven London openings at 78/100');
  bad('subject', 'Seven London openings, led by Eurotrash at 78/100');
  bad('lede', 'Eurotrash is the best of seven London openings at a solid 78/100. Cinderella (67) trails.');
  fine('lede', 'Eurotrash lands at a solid 78/100, the most reviewed of seven London openings. Nero (39) trails the field.');
  fine('lede', 'Cranford still leads London at 87, and Eurotrash lands at a solid 78/100 among seven London openings.');
  // Review gaps (BRO-8064): bare "top", "the week's high", a show called "it", plain words.
  bad('lede', "Eurotrash is the week's top opening at 78/100.");
  bad('lede', "Eurotrash lands at 78/100, the week's high.");
  bad('lede', 'Eurotrash lands at 78/100 among seven London openings. It tops the week, ahead of A Homo Alone 2 (68) and Cinderella (67).');
  fine('lede', 'Eurotrash, led by a starry cast, lands at a solid 78/100. Critics say it is at its best in the second act.');
  fine('lede', 'Eurotrash lands at 78/100 and trails only Cranford (87).');
  assert.match(checkCandidate({ ...we16Good, lede: 'Eurotrash lands at 78/100 among seven London openings. Critics put it at 75, ahead of A Homo Alone 2 (68) and Cinderella (67).' }, we16Pool).join(), /score of 75/);
  assert.doesNotMatch(checkCandidate({ ...we16Good, preheader: 'Two shows close Saturday, and Eurotrash lands at a solid 78/100.' }, we16Pool).join(), /openings this week/);
  // New York, 2026-11-16: 82 called the top with a 91 (three reviews) in the email.
  const ny = {
    edition: 'broadway',
    lines: [
      'Opening: The Fantasticks, Broadway, musical at Helen Hayes Theater, opened this week, on Monday, Nov 16. Critic Score 79/100 from 29 critics.',
      'Opening: Much Ado About Nothing, Broadway, play at Winter Garden Theatre, opened this week, on Thursday, Nov 19. Critic Score 79/100 from 23 critics.',
      'Opening: Blue Man Group, Broadway, special at Lunt-Fontanne Theatre, opened this week, on Tuesday, Nov 17. Critic Score 48/100 from 9 critics.',
      'Opening: The Good Thief, Off-Broadway, play at Some Theatre, opened this week, on Tuesday, Nov 17. Critic Score 82/100 from 12 critics.',
      'Opening: The Charioteer, Off-Broadway, play at cell, opened recently, on Sunday, Nov 8. Critic Score 91/100 from 3 critics.',
    ],
    titles: ['The Fantasticks', 'Much Ado About Nothing', 'Blue Man Group', 'The Good Thief', 'The Charioteer'].map((title, i) => ({ id: `n${i}`, slug: `n${i}`, title })),
    leadTitles: ['The Fantasticks', 'Much Ado About Nothing', 'Blue Man Group', 'The Good Thief'],
    topLeadTitles: ['The Fantasticks', 'Much Ado About Nothing', 'Blue Man Group'],
  };
  const np = buildPool(ny);
  assert.deepEqual(np.leadShows, ['The Good Thief'], 'New York roundups cover every NYC opening: Broadway gets no first claim (owner, 2026-11-23)');
  assert.deepEqual(buildPool({ ...ny, edition: 'west-end' }).leadShows, ['The Fantasticks', 'Much Ado About Nothing'], 'London keeps its main market first; a tie keeps both');
  const nyLive = { angle: 'the week as a group', subject: "How New York's four openings scored", preheader: 'Grosses climbed 10% week-over-week at the box office.', lede: "The Fantasticks and Much Ado About Nothing share the Broadway high at a solid 79/100. The Good Thief tops every New York opening at 82 Off-Broadway, while Blue Man Group trails at 48." };
  // One ranking problem is reported per field: the first sentence, then the live second one alone.
  assert.match(checkCandidate(nyLive, np).join(), /ranks The Fantasticks \(79\) as the top \("the Broadway high"\), but the email lists a show at 91/);
  assert.match(checkCandidate({ ...nyLive, lede: 'The Fantasticks lands at a solid 79/100 on Broadway. The Good Thief tops every New York opening at 82 Off-Broadway, while Blue Man Group trails at 48.' }, np).join(), /ranks The Good Thief \(82\) as the top/);
  const nyOk = { ...nyLive, preheader: 'Off-Broadway, The Good Thief lands at 82. Blue Man Group sits at 48.', lede: 'Off-Broadway, The Good Thief scores 82. On Broadway, The Fantasticks and Much Ado About Nothing both land at a solid 79/100, and Blue Man Group sits at 48.' };
  assert.doesNotMatch(checkCandidate(nyOk, np).join(), /as the (top|bottom)|lead opening|cover the week/);
  assert.match(checkCandidate({ ...nyOk, subject: "How New York's six openings scored" }, np).join(), /says "six openings", but the facts count/);
});

test('BRO-8064 follow-up (owner 2026-11-23): editorial not recap, bare-verb scores, plain words, NYC example', () => {
  const recap = "Six shows opened in New York this week. Off-Broadway, The Good Thief scored 82/100 and Elektra 64. On Broadway, The Fantasticks and Much Ado About Nothing both landed at 79, Now You See Me Live at 60 and Blue Man Group's holiday show at 48.";
  assert.match(roundupProblems({ subject: 'x', preheader: 'x', lede: recap }, we16Pool).join(), /editorial, not a recap/);
  assert.doesNotMatch(roundupProblems(we16Good, we16Pool).join(), /recap/);
  // A stale score written with a bare verb is caught.
  assert.match(roundupProblems({ ...we16Good, lede: 'Eurotrash scores 75 among seven London openings.' }, we16Pool).join(), /score of 75/);
  // "It" at the start of a clause is the show before it, even when another show is named later.
  assert.match(roundupProblems({ ...we16Good, lede: 'Eurotrash lands at 78/100. It tops the week, ahead of Cinderella (67).' }, we16Pool).join(), /ranks Eurotrash \(78\)/);
  assert.doesNotMatch(roundupProblems({ ...we16Good, lede: 'Eurotrash lands at 78/100. It tops the week, ahead of Cinderella (67).' }, we16Pool).join(), /ranks Cinderella/);
  for (const ok of ['Eurotrash, led by Sarah Snook, lands at a solid 78/100.', 'Eurotrash lands at 78/100 with two leads in top form.', 'Eurotrash lands at 78/100 on its standout cast and comic beats.']) {
    assert.doesNotMatch(roundupProblems({ ...we16Good, lede: ok }, we16Pool).join(), /as the (top|bottom)/, ok);
  }
  assert.match(roundupProblems({ ...we16Good, lede: '78/100 for Eurotrash leads a seven-show Off West End slate.' }, we16Pool).join(), /ranks Eurotrash/);
  assert.doesNotMatch(roundupProblems({ ...we16Good, preheader: "New York's two shows close Saturday; Eurotrash lands at 78/100." }, we16Pool).join(), /openings this week/);
  assert.doesNotMatch(roundupProblems({ ...we16Good, subject: 'How the seven London openings scored' }, we16Pool).join(), /openings this week|cover the week/);
  // The NYC example the prompt gives would itself pass the subject rules.
  const m = writerPrompt(buildPool({ ...we16Facts, edition: 'broadway' })).match(/Good subject: "([^"]+)"/);
  assert.ok(m && m[1].length <= 60 && !/with critics/i.test(m[1]), m && m[1]);
});

test('BRO-8064: the template fallback subject covers a roundup week, never one show', () => {
  const s = weekSubject(we16Pool);
  assert.equal(s, "How London's seven openings scored this week, from 67 to 87".replace('87', String(Math.max(...we16Pool.weekOpenings.map(t => we16Pool.showStats.get(t).score)))));
  assert.ok(s.length <= 60);
  assert.deepEqual(roundupProblems({ ...we16Good, subject: s }, we16Pool).filter(x => /subject/.test(x)), []);
  assert.equal(weekSubject({ ...we16Pool, weekOpenings: we16Pool.weekOpenings.slice(0, 2) }), null, 'two openings: the per-show template stays');
});

test('BRO-8064: the writer and judge are told to cover the week and use the lead', () => {
  const w = writerPrompt(we16Pool);
  assert.match(w, /7 shows opened this week, so every subject covers the WEEK/);
  assert.doesNotMatch(w, /the surprise/);
  assert.match(w, /RANKINGS: never call a show the top/);
  assert.match(judgePrompt(we16Pool, [we16Good]), /prefer a subject about the week as a whole/);
});

test('market scope rejects a mismatched show in a saved lede and accepts explicit switches (BRO-8532)', () => {
  const f = { edition: 'broadway', titles: [{ title: 'Other Bodies' }, { title: 'It’s A Wonderful Life: A Live Radio Play' }], lines: [
    'Opening: Other Bodies, Off-Broadway, play, opened this week. Critic Score 78/100 from 10 critics.',
    'Opening: It’s A Wonderful Life: A Live Radio Play, Broadway (secondary section), play, opened this week. Critic Score 66/100 from 10 critics.',
  ] };
  const candidate = { subject: 'New York openings this week', preheader: 'A look at the latest shows', lede: "Off-Broadway, Other Bodies (78) earned praise, while It's A Wonderful Life: A Live Radio Play (66) left critics divided." };
  assert.match(checkCandidate(candidate, buildPool(f)).join(), /wrong market label/);
  assert.equal(reusable(candidate, f), null);
  const good = { ...candidate, lede: 'Off-Broadway, Other Bodies (78) earned praise. On Broadway, It’s A Wonderful Life: A Live Radio Play (66) drew a different response.' };
  assert.doesNotMatch(checkCandidate(good, buildPool(f)).join(), /wrong market label/);
});

// BRO-8855 (owner, 2026-12-06): "critics broadly liked" in the subject and
// twice per lede, two weeks running, in both editions. The writer copied the
// Reception line. These are the real drafts.
test('BRO-8855: the 2026-11-29 and 2026-12-06 ledes that parroted the Reception line are rejected', () => {
  const jungle = { subject: 'Six London openings, five of them broadly liked', preheader: 'The odd one out is Fourteen Again, where critics had real reservations.', lede: "The Jungle Book lands at a middling 68/100, and critics broadly liked it. It's one of six London openings in a quieter week than usual, and critics broadly liked five of them. The odd one out is Fourteen Again (66), where critics leaned positive with real reservations." };
  const jp = checkCandidate(jungle, rxPool).join(' | ');
  assert.match(jp, /subject contains the fact sheet's stock phrase "broadly liked"/);
  assert.match(jp, /lede contains the fact sheet's stock phrase "broadly liked"/);
  assert.match(jp, /repeats a phrase \(.*"critics broadly liked"/);
  const inter = "Inter Alia lands at a solid 74/100, and critics broadly liked it. They broadly liked A Kidman Carol (69) too, with more than half its reviews positive and a few negative.";
  assert.match(checkCandidate({ ...rxGood, lede: inter }, rxPool).join(), /stock phrase "broadly liked"/);
  const guitars = "Seven Guitars is the story of the week at 86/100, without a single negative review. Off-Broadway, critics also broadly liked Other Bodies (78), while It's A Wonderful Life (66) left them leaning positive with real reservations.";
  assert.deepEqual(repeatedPhrases([guitars], ['Seven Guitars', 'Other Bodies', "It's A Wonderful Life"]), []);
  // Copying the Reception line in other words it gives is caught too.
  const leanPool = buildPool({ ...rxFacts, lines: [...rxFacts.lines.slice(0, 5), receptionLine('Eurotrash', [75, 80, 82, 85, 88, 90, 60, 62, 40, 45]), receptionLine('Goblin', [60, 65, 70, 72, 75, 78, 80, 82, 85])] });
  assert.match(receptionLine('Eurotrash', [75, 80, 82, 85, 88, 90, 60, 62, 40, 45]), /leaned positive with real reservations/);
  assert.deepEqual(copiedReception('Eurotrash lands at 77/100, and critics leaned positive with real reservations.', leanPool), ['critics leaned positive with', 'leaned positive with real', 'positive with real reservations']);
  assert.deepEqual(copiedReception('Eurotrash lands at 77/100; critics warmed to it, with some doubts.', leanPool), []);
});

test('BRO-8855: a phrase about how critics felt may appear once; restating the subject is fine', () => {
  assert.deepEqual(repeatedPhrases(['Seven London openings, with Eurotrash at 78/100', 'Eurotrash lands at a solid 78/100, the most reviewed of seven London openings.']), []);
  assert.deepEqual(repeatedPhrases(['Critics were won over by Goblin.', 'Eurotrash at 77/100, and critics were won over again.']), ['critics were won', 'were won over']);
  assert.deepEqual(repeatedPhrases(['Oh, Mary! returns. Oh, Mary! still sells.'], ['Oh, Mary!']), []);
  assert.match(writerPrompt(rxPool), /never write "broadly liked"/);
});

test('BRO-8855: a lede may not open the way a recent one did ("lands at a" four weeks running)', () => {
  const recentLedes = ['Inter Alia lands at a solid 74/100, and critics liked it.', 'The Jungle Book lands at a middling 68/100.'];
  assert.match(checkCandidate(rxGood, rxPool, [], recentLedes).join(), /opening paragraph starts like a recent one \("lands at"/);
  const fresh = { ...rxGood, lede: 'Eurotrash earns a solid 77/100 on the back of warm reviews. Goblin (70) is the other London opening of the week.' };
  assert.deepEqual(checkCandidate(fresh, rxPool, [], recentLedes), []);
  assert.match(writerPrompt(rxPool, { recentLedes }), /Recent opening paragraphs\. Do not open the same way[\s\S]*Inter Alia lands at/);
});

test('BRO-8855: share-of-reviews phrasing and place names are not flagged as copying or repetition', () => {
  assert.deepEqual(copiedReception('More than half the reviews were positive for Eurotrash.', rxPool), []);
  assert.deepEqual(copiedReception('Eurotrash at 77/100, and critics broadly liked it.', rxPool), ['critics broadly liked it']);
  assert.deepEqual(repeatedPhrases(['Two Off West End openings led, and another Off West End opening trailed.']), []);
});

test('BRO-8855: a saved draft faces the opener check; titles the email does not show are still removed', () => {
  const prev = { ...rxGood, alternates: [] };
  assert.ok(reusable(prev, rxFacts));
  assert.equal(reusable(prev, rxFacts, ['Inter Alia lands at a solid 74/100.']), null);
  const pool = { ...rxPool, otherTitles: ['The Phantom of the Opera'] };
  assert.match(checkCandidate(rxGood, pool, [], ['The Phantom of the Opera lands at a strong 85/100.']).join(), /starts like a recent one \("lands at"/);
});

test('BRO-8855: a writer reply cut off before its JSON costs one round, not the issue', async () => {
  let calls = 0;
  const r = await writeSubject(facts, { deps: {
    writer: async () => { if (++calls === 1) throw new Error('Claude: no JSON in reply (stop_reason max_tokens)'); return { candidates: [good] }; },
    checker: async () => ({ supported: true, problems: [] }),
  } });
  assert.equal(calls, 2);
  assert.equal(r && r.subject, good.subject);
  let n = 0;
  assert.equal(await writeSubject(facts, { deps: { writer: async () => { n++; throw new Error('Claude: no JSON in reply (stop_reason max_tokens)'); } } }), null);
  assert.equal(n, 3, 'gives up after MAX_ROUNDS');
});

test('BRO-8855: a writer call that times out also costs one round', async () => {
  let calls = 0;
  const r = await writeSubject(facts, { deps: {
    writer: async () => { if (++calls === 1) throw new Error('The operation was aborted due to timeout'); return { candidates: [good] }; },
    checker: async () => ({ supported: true, problems: [] }),
  } });
  assert.equal(calls, 2);
  assert.equal(r && r.subject, good.subject);
});

test('the email talking about itself, and "hearing" for a reception, are rejected (owner, 2026-12-21)', () => {
  const bad = [
    'The Revlon Girl (83) closes Saturday, and The Bridge holds the lowest score in this email at 76.',
    'The Revlon Girl (83) closes Saturday, and The Bridge (76) got a far cooler and more torn hearing.',
  ];
  for (const lede of bad) assert.ok(checkCandidate({ ...good, lede }, pool).length, lede);
  // Tom's own wording passes.
  assert.deepEqual(checkCandidate({ ...good, lede: 'The Revlon Girl (83) closes Saturday. The Bridge (76) got a far cooler reception, and it closes Wednesday.' }, pool), []);
});
