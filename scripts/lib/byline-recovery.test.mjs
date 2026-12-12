import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isPlausiblePersonName, pickRecoveredName, recoverBylineForEntry, recoverBylinesForShow, recoverDisplayBylinesForShow, nameCorroboratedBy, resolveCriticName } = require('./byline-recovery.js');

test('isPlausiblePersonName accepts real two/three-token bylines', () => {
  for (const n of ['Charles Isherwood', 'Ben Brantley', 'Andrzej Lukowski', 'Alexis Soloski', 'J. Kelly Nestruck']) {
    assert.equal(isPlausiblePersonName(n), true, `${n} should be plausible`);
  }
});

test('isPlausiblePersonName rejects outlet names, chrome, date labels, truncations', () => {
  for (const n of ['The Standard', 'Reviewed by', 'Updated November', "Holly O'", 'LynGardner', 'Unknown', '', null, 'Staff Writer']) {
    assert.equal(isPlausiblePersonName(n), false, `${JSON.stringify(n)} should be rejected`);
  }
});

test('pickRecoveredName returns the sole plausible name', () => {
  assert.equal(pickRecoveredName(['Unknown', 'Charles Isherwood']), 'Charles Isherwood');
  assert.equal(pickRecoveredName(['The Standard', 'Nick Curtis']), 'Nick Curtis');
});

test('pickRecoveredName returns null when plausible names disagree (byline explosion)', () => {
  assert.equal(pickRecoveredName(['Ben Brantley', 'Jesse Green']), null);
});

test('pickRecoveredName returns null when no plausible name exists', () => {
  assert.equal(pickRecoveredName(['Unknown', 'The Standard', 'Reviewed by']), null);
});

test('recoverBylineForEntry copies a same-URL sibling name onto an Unknown entry', () => {
  const entry = { criticName: 'Unknown', url: 'https://www.wsj.com/articles/giant-review-42d226b9?gaa_at=x' };
  const siblings = [
    { criticName: 'Charles Isherwood', url: 'https://www.wsj.com/articles/giant-review-42d226b9' },
    { criticName: 'Someone Else', url: 'https://www.wsj.com/articles/a-different-article' },
  ];
  assert.equal(recoverBylineForEntry(entry, siblings), 'Charles Isherwood');
});

test('recoverBylineForEntry ignores siblings at a different URL', () => {
  const entry = { criticName: 'Unknown', url: 'https://x.com/a' };
  const siblings = [{ criticName: 'Jane Critic', url: 'https://x.com/b' }];
  assert.equal(recoverBylineForEntry(entry, siblings), null);
});

test('recoverBylineForEntry leaves an already-named entry alone', () => {
  const entry = { criticName: 'Real Name', url: 'https://x.com/a' };
  const siblings = [{ criticName: 'Other Name', url: 'https://x.com/a' }];
  assert.equal(recoverBylineForEntry(entry, siblings), null);
});

test('recoverBylineForEntry returns null when the entry has no URL', () => {
  assert.equal(recoverBylineForEntry({ criticName: 'Unknown', url: '' }, [{ criticName: 'X Y', url: '' }]), null);
});

test('recoverBylinesForShow recovers a clean same-URL pair (body-corroborated)', () => {
  const out = recoverBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a?t=1', criticName: 'Unknown', fullText: 'By Charles Isherwood. A fine show.' },
    { file: 'wsj--charles-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood' },
  ]);
  assert.deepEqual(out, [{ file: 'wsj--unknown.json', recoveredName: 'Charles Isherwood' }]);
});

test('recoverBylinesForShow corroborates from the SIBLING body when the Unknown has none', () => {
  const out = recoverBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: '' },
    { file: 'wsj--charles-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood', fullText: 'Review by Charles Isherwood.' },
  ]);
  assert.deepEqual(out, [{ file: 'wsj--unknown.json', recoveredName: 'Charles Isherwood' }]);
});

test('recoverBylinesForShow REJECTS a single-outlet mis-extraction not in the body (Christopher vs Charles)', () => {
  const out = recoverBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: 'By Charles Isherwood. The play works.' },
    { file: 'wsj--christopher-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Christopher Isherwood', fullText: 'By Charles Isherwood. The play works.' },
  ]);
  assert.deepEqual(out, [], 'hallucinated first name is not in the body → rejected');
});

test('recoverBylinesForShow REFUSES to name from a flagged sibling (would merge-drop the scored review)', () => {
  const out = recoverBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: 'By Charles Isherwood.', flagged: false },
    { file: 'wsj--charles-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood', fullText: 'By Charles Isherwood.', flagged: true },
  ]);
  assert.deepEqual(out, [], 'the only same-URL named sibling is flagged → skip, keep the scored review');
});

test('recoverDisplayBylinesForShow recovers from a flagged-only sibling — the real giant-2026/wsj shape (card #190)', () => {
  // Same input as the REFUSES test above, but through the display-only path:
  // this is safe here specifically because the caller (rebuild-all-reviews.js)
  // never writes the name back to wsj--unknown.json, so there is no name+URL
  // collision for a dedup pass to collapse. Body only ever says "Mr. Isherwood"
  // (WSJ house style) — exercises the honorific corroboration fallback too.
  const out = recoverDisplayBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: "Mr. Isherwood is the Journal's critic.", flagged: false },
    { file: 'wsj--charles-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood', fullText: "Mr. Isherwood is the Journal's critic.", flagged: true },
  ]);
  assert.deepEqual(out, [{ file: 'wsj--unknown.json', recoveredName: 'Charles Isherwood' }]);
});

test('recoverBylinesForShow still recovers when a CLEAN sibling carries the name alongside a flagged one', () => {
  const out = recoverBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: 'By Charles Isherwood.', flagged: false },
    { file: 'wsj--charles-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood', fullText: 'By Charles Isherwood.', flagged: true },
    { file: 'wsj--charles-isherwood-2.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood', fullText: 'By Charles Isherwood.', flagged: false },
  ]);
  assert.deepEqual(out, [{ file: 'wsj--unknown.json', recoveredName: 'Charles Isherwood' }]);
});

test('recoverBylinesForShow skips when no body corroborates', () => {
  const out = recoverBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown' },
    { file: 'wsj--jane-critic.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Jane Critic' },
  ]);
  assert.deepEqual(out, [], 'no fullText anywhere → cannot corroborate → skip');
});

test('recoverBylinesForShow blocks a name claimed by 2+ outlets (Glengarry Ben Brantley contamination)', () => {
  const recs = [];
  for (const o of ['amny', 'chicagotribune', 'washpost']) {
    recs.push({ file: `${o}--unknown.json`, outletId: o, url: `https://${o}.com/g`, criticName: 'Unknown' });
    recs.push({ file: `${o}--ben-brantley.json`, outletId: o, url: `https://${o}.com/g`, criticName: 'Ben Brantley' });
  }
  assert.deepEqual(recoverBylinesForShow(recs), [], 'cross-outlet name is not propagated');
});

test('recoverBylinesForShow does not touch a group with no named sibling', () => {
  const out = recoverBylinesForShow([
    { file: 'ap--unknown.json', outletId: 'ap', url: 'https://ap.com/a', criticName: 'Unknown' },
  ]);
  assert.deepEqual(out, []);
});

test('nameCorroboratedBy requires every substantive token to appear as a word', () => {
  assert.equal(nameCorroboratedBy('Charles Isherwood', 'a review by charles isherwood today'), true);
  assert.equal(nameCorroboratedBy('Christopher Isherwood', 'a review by charles isherwood today'), false);
  assert.equal(nameCorroboratedBy('Charles Isherwood', 'isherwood is great'), false, 'first name missing');
  assert.equal(nameCorroboratedBy('J. Kelly Nestruck', 'reviewed by j. kelly nestruck'), true, 'short "J." token is not required');
  assert.equal(nameCorroboratedBy('Charles Isherwood', ''), false);
});

test('nameCorroboratedBy accepts an honorific + surname byline (WSJ house style)', () => {
  // giant-2026/wsj (card #190): the body only ever says "Mr. Isherwood", never
  // the first name, so the strict all-tokens check above would never fire.
  assert.equal(nameCorroboratedBy('Charles Isherwood', "Mr. Isherwood is the Journal's theater critic"), true);
  assert.equal(nameCorroboratedBy('Charles Isherwood', 'Ms. Isherwood declined to comment'), true, 'honorific gender need not match — surname is the signal');
  // still rejects a hallucinated name with no honorific-surname pairing in the body
  assert.equal(nameCorroboratedBy('Christopher Isherwood', 'By Charles Isherwood. The play works.'), false);
  assert.equal(nameCorroboratedBy('Charles Isherwood', 'isherwood is great'), false, 'surname alone with no honorific still rejected');
});

test('nameCorroboratedBy allowHonorific:false forces the full-name check even with a matching honorific', () => {
  assert.equal(
    nameCorroboratedBy('Christopher Isherwood', "Mr. Isherwood is the Journal's critic", { allowHonorific: false }),
    false,
    'surname-only evidence must not corroborate when the caller has flagged this surname as ambiguous'
  );
  assert.equal(
    nameCorroboratedBy('Charles Isherwood', 'By Charles Isherwood himself.', { allowHonorific: false }),
    true,
    'full-name match still works regardless of allowHonorific'
  );
});

test('recoverBylinesForShow refuses the honorific fallback when a competing surname spelling exists in the show (adversarial review, card #190)', () => {
  // Same surname, two DIFFERENT first names on file for this show: "Christopher
  // Isherwood" (the candidate) and "Charles Isherwood" (a distinct, real critic
  // named elsewhere in the show). Body text only ever uses honorific+surname
  // style, so without the surname-ambiguity gate the wrong first name would be
  // corroborated via the honorific fallback alone.
  const out = recoverBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: 'Mr. Isherwood is the critic.' },
    { file: 'wsj--christopher-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Christopher Isherwood', fullText: 'Mr. Isherwood is the critic.' },
    { file: 'nytimes--charles-isherwood.json', outletId: 'nytimes', url: 'https://nytimes.com/b', criticName: 'Charles Isherwood', fullText: 'A review by Charles Isherwood.' },
  ]);
  assert.deepEqual(out, [], 'ambiguous surname (two spellings on file) blocks the honorific-only corroboration path');
});

test('recoverDisplayBylinesForShow catches a same-outlet-different-URL collision WITHIN the same recovery batch', () => {
  // Two independent Unknown files at the same outlet, each with its own flagged
  // same-URL sibling that happens to carry the SAME recovered name — gate 5's
  // check against the raw `list` cannot see this since neither original
  // criticName is the recovered name; only comparing recovered results to each
  // other catches it (adversarial review finding, card #190).
  const out = recoverDisplayBylinesForShow([
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: 'By Charles Isherwood.' },
    { file: 'wsj--charles-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood', fullText: 'By Charles Isherwood.', flagged: true },
    { file: 'wsj--unknown-2.json', outletId: 'wsj', url: 'https://wsj.com/b', criticName: 'Unknown', fullText: 'By Charles Isherwood.' },
    { file: 'wsj--charles-isherwood-2.json', outletId: 'wsj', url: 'https://wsj.com/b', criticName: 'Charles Isherwood', fullText: 'By Charles Isherwood.', flagged: true },
  ]);
  assert.equal(out.length, 1, 'only the first-processed recovery is kept; the second is held back as a same-name/same-outlet collision');
  assert.equal(out[0].file, 'wsj--unknown.json', 'the FIRST record in input order wins the collision, not just "some" record — the caller (rebuild-all-reviews.js) relies on this to be deterministic, so it sorts its input by filename before calling');
});

test('recoverDisplayBylinesForShow is order-dependent on its input — proves callers MUST pass a deterministically-sorted array (code-review finding, card #190 follow-up)', () => {
  // Same fixture as above, but with the colliding pair's file order reversed.
  // This function makes no attempt to normalize input order itself — it always
  // keeps whichever record it sees first. That's fine as an internal contract,
  // but only if every caller sorts its input the same way every time; this test
  // documents the contract so a future caller that forgets to sort fails loudly
  // via a flaky/inconsistent result, not silently.
  const out = recoverDisplayBylinesForShow([
    { file: 'wsj--unknown-2.json', outletId: 'wsj', url: 'https://wsj.com/b', criticName: 'Unknown', fullText: 'By Charles Isherwood.' },
    { file: 'wsj--charles-isherwood-2.json', outletId: 'wsj', url: 'https://wsj.com/b', criticName: 'Charles Isherwood', fullText: 'By Charles Isherwood.', flagged: true },
    { file: 'wsj--unknown.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Unknown', fullText: 'By Charles Isherwood.' },
    { file: 'wsj--charles-isherwood.json', outletId: 'wsj', url: 'https://wsj.com/a', criticName: 'Charles Isherwood', fullText: 'By Charles Isherwood.', flagged: true },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].file, 'wsj--unknown-2.json', 'reversing input order flips the winner — confirms the function is order-dependent, so callers own sorting for determinism');
});

test('resolveCriticName prefers the recovered name only when the normalized byline is missing or Unknown (#190)', () => {
  assert.deepEqual(resolveCriticName('Unknown', 'Charles Isherwood'), { name: 'Charles Isherwood', recovered: true });
  assert.deepEqual(resolveCriticName('', 'Charles Isherwood'), { name: 'Charles Isherwood', recovered: true });
  assert.deepEqual(resolveCriticName(null, 'Charles Isherwood'), { name: 'Charles Isherwood', recovered: true });
  assert.deepEqual(resolveCriticName('Ben Brantley', 'Charles Isherwood'), { name: 'Ben Brantley', recovered: false }, 'a real byline is never overridden by a sibling recovery');
  assert.deepEqual(resolveCriticName('Unknown', undefined), { name: 'Unknown', recovered: false }, 'no recovery available keeps the literal "Unknown" string, matching prior behavior');
  assert.deepEqual(resolveCriticName(null, null), { name: null, recovered: false });
});

// BRO-7080 replay of BRO-4874: a run-dates line glued onto the surname.
test('glued "Runs" suffix is junk at display and stripped at capture (BRO-7080)', async () => {
  const { isJunkCriticName } = require('./byline-recovery.js');
  const { normalizeBylineCapture } = require('./byline-normalization.js');
  assert.equal(isJunkCriticName('Emma KaabachiRuns'), true);
  assert.equal(isJunkCriticName('Florit ShoihetRuns'), true);
  assert.equal(isJunkCriticName('Florit Shoihet'), false);
  assert.equal(isJunkCriticName('Damon Runyon'), false);
  assert.equal(normalizeBylineCapture('Florit ShoihetRuns until 12 December'), 'Florit Shoihet');
  assert.equal(normalizeBylineCapture('Emma KaabachiRuns'), 'Emma Kaabachi');
  assert.equal(normalizeBylineCapture('Jo Runs'), 'Jo Runs');
});

// BRO-9044: purpose-2025 TheaterMania. The named twin's name came from an aggregator
// listing and is not printed in the scraped body, so body corroboration (Gate 4) can
// never pass; the registry attests the critic writes for the outlet instead.
const purposeLike = (over = {}) => [
  { file: 'theatermania--unknown.json', outletId: 'theatermania', url: 'https://www.theatermania.com/news/review-purpose_1/', criticName: 'Unknown', fullText: 'Branden Jacobs-Jenkins returns to the Helen Hayes Theater.', flagged: false },
  { file: 'theatermania--zachary-stewart.json', outletId: 'theatermania', url: 'https://www.theatermania.com/news/review-purpose_1/', criticName: 'Zachary Stewart', fullText: 'Branden Jacobs-Jenkins returns to the Helen Hayes Theater.', flagged: true, wrongShowFlag: false, ...over },
];
const attests = (name, outlet) => name === 'Zachary Stewart' && outlet === 'theatermania';

test('BRO-9044: registry attestation recovers a name the body never prints', () => {
  assert.deepEqual(recoverDisplayBylinesForShow(purposeLike()), []);
  assert.deepEqual(
    recoverDisplayBylinesForShow(purposeLike(), { attestedByRegistry: attests }),
    [{ file: 'theatermania--unknown.json', recoveredName: 'Zachary Stewart' }]
  );
});

test('BRO-9044: registry attestation is outlet-specific and refuses wrong-show twins', () => {
  assert.deepEqual(recoverDisplayBylinesForShow(purposeLike(), { attestedByRegistry: () => false }), []);
  assert.deepEqual(recoverDisplayBylinesForShow(purposeLike({ wrongShowFlag: true }), { attestedByRegistry: attests }), []);
  const other = purposeLike().map(r => ({ ...r, outletId: 'variety' }));
  assert.deepEqual(recoverDisplayBylinesForShow(other, { attestedByRegistry: attests }), []);
});

test('BRO-9044: the write-path recovery never uses registry attestation', () => {
  assert.deepEqual(recoverBylinesForShow(purposeLike(), { requireCleanSource: false, attestedByRegistry: attests }).length, 1);
  assert.deepEqual(recoverBylinesForShow(purposeLike()), []);
});

// BRO-9044 review: the on-disk write path must never receive the registry callback
// (a registry-only name written onto a source file is the #27-style hazard).
test('BRO-9044: recover-unknown-bylines.js (write path) does not pass attestedByRegistry', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../recover-unknown-bylines.js', import.meta.url), 'utf8');
  assert.equal(/attestedByRegistry/.test(src), false);
});
