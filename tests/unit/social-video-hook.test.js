// BRO-9117: hook-first score video. Real functions from hook-plan.js, hook-render.js, audio.js and config.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const HP = require('../../scripts/video-proto/hook-plan');
const HR = require('../../scripts/video-proto/hook-render');
const { checkFraming } = require('../../scripts/video-proto/script-rules');
const { synth } = require('../../scripts/video-proto/audio');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');

const H = {
  score: 87, label: 'Critical Gold', rc: 34, grade: 'A-', counts: { rave: 21, positive: 12, mixed: 1, negative: 0 },
  pool: { numbers: new Set(['87', '34', '21', '12', '1', '8', '9', '2026']) },
};
const good = {
  lead: 'top-tier critics',
  script: 'Downstate scored an eighty-seven, Critical Gold, and eight of nine top-tier critics raved. None of its thirty-four reviews was negative, and audiences give it an A-minus. Would you go knowing the subject first?',
  chip: '8 of 9 top-tier raved',
  caption: 'Downstate has a Critic Score of 87, Critical Gold, with 8 of 9 top-tier critics raving and no negative reviews.',
};

test('opener picks a or an from the spoken number', () => {
  assert.equal(HP.opener('Downstate', 87), 'Downstate scored an eighty-seven');
  assert.equal(HP.opener('Galileo', 45), 'Galileo scored a forty-five');
  assert.equal(HP.opener('Wanted', 11), 'Wanted scored an eleven');
});

test('checkDraft passes a draft that follows every rule', () => {
  assert.deepEqual(HP.checkDraft(good, H, 'Downstate'), []);
});

test('checkDraft rejects numbers outside the fact pool, digits in the voice and a late verdict', () => {
  const p1 = HP.checkDraft({ ...good, script: good.script.replace('eight of nine', 'five of nine') }, H, 'Downstate');
  assert.ok(p1.some(p => /not in the facts: 5/.test(p)), p1.join('; '));
  const p2 = HP.checkDraft({ ...good, script: good.script.replace('eight of nine', '8 of 9') }, H, 'Downstate');
  assert.ok(p2.some(p => /spell every number/.test(p)), p2.join('; '));
  const p3 = HP.checkDraft({ ...good, script: `It is a hit. ${good.script}` }, H, 'Downstate');
  assert.ok(p3.some(p => /first sentence must say/.test(p)), p3.join('; '));
});

test('checkDraft wants the plain title and the score in digits in the caption (the duplicate guard reads both)', () => {
  const p1 = HP.checkDraft({ ...good, caption: "Downstate (Broadway)'s Critic Score is 87, Critical Gold." }, H, 'Downstate');
  assert.ok(p1.some(p => /title alone/.test(p)), p1.join('; '));
  const p2 = HP.checkDraft({ ...good, caption: 'Downstate has a Critic Score in the high eighties, Critical Gold.' }, H, 'Downstate');
  assert.ok(p2.some(p => /in digits \(87\)/.test(p)), p2.join('; '));
});

test('every template variant passes the draft rules and the framing rule once planned', () => {
  for (const counts of [H.counts, { rave: 6, positive: 3, mixed: 2, negative: 9 }, { rave: 0, positive: 5, mixed: 2, negative: 4 }]) {
    const pool = { numbers: new Set([...H.pool.numbers, ...Object.values(counts).map(String), '64', '20']) };
    const h = { ...H, counts, pool, score: counts.negative ? 64 : 87, rc: counts.negative ? 20 : 34 };
    for (let v = 0; v < 3; v++) {
      const d = HP.templateDraft(h, 'A Few Good Men', v);
      // the template may run shorter than an AI draft (a shorter video is fine), never longer
      assert.deepEqual(HP.checkDraft(d, h, 'A Few Good Men').filter(p => !/words; it must be/.test(p)), [], `variant ${v}: ${d.script}`);
      assert.ok(d.script.split(/\s+/).length <= HP.MAX_WORDS);
      const plan = HP.buildPlan({ id: 'x-2026', title: 'A Few Good Men', category: 'broadway' }, h, d, [], 'broadwayscorecard.com');
      assert.deepEqual(checkFraming(plan), [], plan.prompt);
      assert.equal(plan.style, 'hook');
    }
  }
});

const heard = [['Downstate', 0, 0.5], ['scored', 0.5, 0.8], ['an', 0.8, 0.9], ['87,', 0.9, 1.5], ['Critical', 1.6, 2.0], ['Gold.', 2.0, 2.4],
  ['Would', 3.0, 3.2], ['you', 3.2, 3.3], ['go?', 3.3, 3.8]].map(([word, start, end]) => ({ word, start, end }));

test('alignWords times every script word, matching a spoken number to its digits', () => {
  const w = HR.alignWords('[excited] Downstate scored an eighty-seven, Critical Gold. Would you go?', heard, 1);
  assert.equal(w.length, 9);
  assert.equal(w[3].w, 'eighty-seven,');
  assert.equal(w[3].a, 0.9);
  assert.ok(w[5].end && !w[4].end);
  assert.equal(w[8].b, 3.8);
});

test('alignWords shares time across words the transcript missed and divides the tempo', () => {
  const w = HR.alignWords('Downstate scored an eighty-seven, Critical Gold, truly. Would you go?', heard, 2);
  const truly = w.find(x => x.w === 'truly.');
  assert.ok(truly.a >= w[5].b && truly.b <= w[7].a, JSON.stringify(truly));
  assert.equal(w[0].b, 0.25);
});

test('timeline lands the count when the score is said and the question card with the question', () => {
  const words = HR.alignWords('Downstate scored an eighty-seven, Critical Gold. Would you go?', heard, 1);
  const { T, ev } = HR.timeline({ words, score: 87, question: 'Would you go?', nQuotes: 3, hasAud: true, gold: true });
  assert.equal(T.land, 0.85);
  assert.equal(T.qT, 3.0);
  assert.equal(T.dur, 3.8 + 1.8);
  assert.equal(ev.filter(e => e.k === 'tick').length, 14);
  assert.equal(ev.filter(e => e.k === 'chime').length, 1);
  assert.throws(() => HR.timeline({ words, score: 74, question: 'Would you go?', nQuotes: 3, hasAud: true, gold: false }), /never says the score/);
});

test('quoteShown keeps the critic words and marks cuts, and refuses words the critic did not write', () => {
  const full = 'Easily one of the finest works of the decade, “Downstate” is the best new play.';
  assert.equal(HR.quoteShown(full, 'one of the finest works of the decade'), '…one of the finest works of the decade…');
  assert.equal(HR.quoteShown('A terrific play.', 'A terrific play.'), 'A terrific play.');
  assert.throws(() => HR.quoteShown(full, 'the finest play of the year'), /not the critic's own words/);
});

test('placement keeps the scene and captions inside each app safe area', () => {
  for (const ch of ['tiktok', 'youtube']) {
    const { place, capBox } = HR.placement(ch);
    assert.ok(place.s >= 0.7 && place.s <= 1, `${ch} scale ${place.s}`);
    assert.ok(place.y + 430 * place.s <= capBox.top, `${ch}: scene overlaps captions`);
  }
});

test('sfxGain softens only the effects; 1 is the old mix', (t) => {
  const dir = makeTmpDir(t, 'sfx-');
  const ev = Array.from({ length: 10 }, (_, i) => ({ t: 0.2 + i * 0.1, k: 'tick', p: i / 10 }));
  const rms = f => { const b = fs.readFileSync(f).subarray(44); let s = 0; for (let i = 0; i < b.length; i += 2) s += b.readInt16LE(i) ** 2; return Math.sqrt(s / (b.length / 2)); };
  synth(ev, 2.5, path.join(dir, 'a.wav'), 'sfx');
  synth(ev, 2.5, path.join(dir, 'b.wav'), 'sfx', { sfxGain: 1 });
  synth(ev, 2.5, path.join(dir, 'c.wav'), 'sfx', { sfxGain: HR.SFX_GAIN });
  assert.ok(fs.readFileSync(path.join(dir, 'a.wav')).equals(fs.readFileSync(path.join(dir, 'b.wav'))));
  const ratio = rms(path.join(dir, 'c.wav')) / rms(path.join(dir, 'a.wav'));
  assert.ok(ratio > 0.5 && ratio < 0.7, `ratio ${ratio}`);
  assert.throws(() => synth(ev, 1, path.join(dir, 'd.wav'), 'sfx', { sfxGain: 5 }), /sfxGain/);
});

test('score videos default to the hook look, with an env switch back to classic', () => {
  const load = env => {
    const key = require.resolve('../../scripts/social-autopost/config');
    delete require.cache[key];
    const old = process.env.SOCIAL_VIDEO_STYLE;
    if (env === undefined) delete process.env.SOCIAL_VIDEO_STYLE; else process.env.SOCIAL_VIDEO_STYLE = env;
    try { return require(key).VIDEO.style; } finally { if (old === undefined) delete process.env.SOCIAL_VIDEO_STYLE; else process.env.SOCIAL_VIDEO_STYLE = old; delete require.cache[key]; }
  };
  assert.equal(load(undefined), 'hook');
  assert.equal(load('classic'), 'classic');
});

// ship-check findings (BRO-9117 review): each fails with its fix reverted
test('a score of 100 is found when spoken as two words or heard as digits, and takes "a"', () => {
  assert.equal(HP.opener('Hamilton', 100), 'Hamilton scored a one hundred');
  const h2 = [['Hamilton', 0, 0.5], ['scored', 0.5, 0.8], ['a', 0.8, 0.9], ['100,', 0.9, 1.6], ['Critical', 1.7, 2.1], ['Gold.', 2.1, 2.5], ['Why', 3, 3.2], ['not?', 3.2, 3.6]]
    .map(([word, start, end]) => ({ word, start, end }));
  const words = HR.alignWords('Hamilton scored a one hundred, Critical Gold. Why not?', h2, 1);
  const { T } = HR.timeline({ words, score: 100, question: 'Why not?', nQuotes: 0, hasAud: false, gold: true });
  assert.ok(T.land >= 0.85 && T.land < 1, `land ${T.land}`);
  assert.equal(T.audT, T.qT);
});

test('the count lands when a long title finally reaches the score', () => {
  const h3 = [['Harry', 0, 0.3], ['Potter', 0.3, 0.7], ['and', 0.7, 0.8], ['the', 0.8, 0.9], ['Cursed', 0.9, 1.3], ['Child', 1.3, 1.7], ['scored', 1.7, 2.0], ['an', 2.0, 2.1], ['eighty-one,', 2.1, 2.7], ['Why?', 4, 4.4]]
    .map(([word, start, end]) => ({ word, start, end }));
  const words = HR.alignWords('Harry Potter and the Cursed Child scored an eighty-one, Why?', h3, 1);
  assert.ok(Math.abs(HR.timeline({ words, score: 81, question: 'Why?', nQuotes: 0, hasAud: false, gold: false }).T.land - 2.05) < 1e-9);
});

test('checkDraft wants the title in the caption and the real audience grade everywhere', () => {
  const p1 = HP.checkDraft({ ...good, caption: 'A Critic Score of 87, Critical Gold, with 8 of 9 top-tier critics raving.' }, H, 'Downstate');
  assert.ok(p1.some(p => /caption must name the show/.test(p)), p1.join('; '));
  const p2 = HP.checkDraft({ ...good, script: good.script.replace('an A-minus', 'a B-plus') }, H, 'Downstate');
  assert.ok(p2.some(p => /audience grade B-plus/.test(p)), p2.join('; '));
  const p3 = HP.checkDraft(good, { ...H, grade: null }, 'Downstate');
  assert.ok(p3.some(p => /no audience grade yet/.test(p)), p3.join('; '));
});

test('template copy says reviews were negative, never "zero critics liked it", and "an F"', () => {
  const h = { ...H, score: 22, label: 'Critical Miss', grade: 'F', rc: 12, counts: { rave: 0, positive: 0, mixed: 3, negative: 9 }, pool: { numbers: new Set(['22', '12', '3', '9']) } };
  const d = HP.templateDraft(h, 'Flop', 0);
  assert.doesNotMatch(d.script, /zero/i);
  assert.match(d.script, /None of its twelve critics gave it a positive review\. Audiences give it an F\./);
  assert.match(d.caption, /an F\./);
  assert.deepEqual(HP.checkDraft(d, h, 'Flop').filter(p => !/words; it must be/.test(p)), []);
});

test('recheck runs the code rules and the fact check on rewritten words, and fails closed', async () => {
  const P = { lead: 'x', writer: 'ai', chip: good.chip, prompt: `[excited] ${good.script}`, caption: `${good.caption} Every review is at broadwayscorecard.com\n\nWould you go knowing the subject first?` };
  assert.deepEqual(await HP.recheck(P, H, 'Downstate', { checker: async () => ({ supported: true, problems: [] }) }), []);
  const bad = await HP.recheck(P, H, 'Downstate', { checker: async () => ({ supported: false, problems: ['London scored lower, not higher'] }) });
  assert.deepEqual(bad, ['fact check: London scored lower, not higher']);
  const down = await HP.recheck(P, H, 'Downstate', { checker: async () => { throw new Error('HTTP 503'); } });
  assert.match(down[0], /could not run/);
  const rewritten = await HP.recheck({ ...P, prompt: P.prompt.replace('eight of nine', 'seven of nine') }, H, 'Downstate', { checker: async () => ({ supported: true, problems: [] }) });
  assert.ok(rewritten.some(p => /not in the facts: 7/.test(p)), rewritten.join('; '));
});

test('titles with their own ! or . or ? pass the sentence checks and keep the closing question whole', () => {
  for (const title of ['Oh, Mary!', 'Mrs. Doubtfire', "Who's Afraid of Virginia Woolf?"]) {
    const d = { ...good, script: good.script.replace('Downstate', title), caption: good.caption.replace('Downstate', title) };
    assert.deepEqual(HP.checkDraft(d, H, title), [], title);
    const q = { ...d, script: d.script.replace('Would you go knowing the subject first?', `Would you go to ${title} knowing the subject first?`) };
    assert.deepEqual(HP.checkDraft(q, H, title), [], `${title} in the question`);
    const plan = HP.buildPlan({ id: 'x-2026', title, category: 'broadway' }, H, q, [], 'broadwayscorecard.com');
    assert.equal(plan.question, `Would you go to ${title} knowing the subject first?`);
  }
  // a real second question is still caught
  const two = { ...good, script: good.script.replace('Critical Gold,', 'Critical Gold? Yes,') };
  assert.ok(HP.checkDraft(two, H, 'Downstate').some(p => /exactly one question/.test(p)));
});

test('quote cards stay in order when the middle of the video is short', () => {
  const words = HR.alignWords('Downstate scored an eighty-seven, Critical Gold. Would you go?', heard, 1);
  const { T } = HR.timeline({ words, score: 87, question: 'Would you go?', nQuotes: 3, hasAud: true, gold: true });
  for (let i = 1; i < T.qs.length; i++) assert.ok(T.qs[i] > T.qs[i - 1], JSON.stringify(T.qs));
});

test('alignWords keeps aligning after a garbled stretch the transcript got wrong', () => {
  const h = [['Downstate', 0, 0.5], ['scored', 0.5, 0.8], ['an', 0.8, 0.9], ['87,', 0.9, 1.5], ['Critical', 1.6, 2.0], ['Gold.', 2.0, 2.4],
    ['blah', 2.5, 2.6], ['blah', 2.6, 2.7], ['blah', 2.7, 2.8], ['blah', 2.8, 2.9], ['blah', 2.9, 3.0], ['blah', 3.0, 3.1],
    ['and', 4.0, 4.2], ['audiences', 4.2, 4.8], ['loved', 4.8, 5.2], ['it.', 5.2, 5.5], ['Would', 6.0, 6.2], ['you', 6.2, 6.3], ['go?', 6.3, 6.8]].map(([word, start, end]) => ({ word, start, end }));
  const w = HR.alignWords('Downstate scored an eighty-seven, Critical Gold. Eight of nine top critics raved, and audiences loved it. Would you go?', h, 1);
  assert.equal(w.find(x => x.w === 'audiences').a, 4.2);
  assert.equal(w.find(x => x.w === 'Would').a, 6.0);
});

test('alignWords matches an accented script word to the plain word the transcript heard', () => {
  const w = HR.alignWords('Les Misérables scored', [{ word: 'Les', start: 0, end: 0.3 }, { word: 'Miserables', start: 0.3, end: 1 }, { word: 'scored', start: 1, end: 1.4 }], 1);
  assert.deepEqual(w.map(x => x.a), [0, 0.3, 1]);
});
