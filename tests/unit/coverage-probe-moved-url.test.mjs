// BRO-8830: a search result on an address a live review was corrected or merged away from is not a
// missing review. Ingest never goes back to such an address, so the probe reported it for ever.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { onDiskByUrlFor } = require('../../scripts/coverage-adversarial-probe.js');
const { classifyCandidate, reclassifyGaps, isSameArticleAddress } = require('../../scripts/lib/coverage-adversarial-probe.js');

const SHOW = { id: 'desire-under-the-elms-off-west-end-2026' };
const MANGLED = 'https://www.theguardian.com/stage/oct/desire-under-the-elms-review';
const REAL = 'https://www.theguardian.com/stage/2026/nov/18/desire-under-the-elms-review-almeida-theatre-london';
const guards = { isIncludableForRebuild: (d) => d.live === true, explainExclusion: () => 'not-live' };

function judge(files, url, pending = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8830-'));
  try {
    for (const [sub, set] of [[SHOW.id, files], [`_pending/${SHOW.id}`, pending]]) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
      for (const [name, data] of Object.entries(set)) fs.writeFileSync(path.join(dir, sub, name), JSON.stringify(data));
    }
    const onDisk = onDiskByUrlFor(SHOW.id, dir);
    const got = classifyCandidate(url, SHOW, onDisk, guards);
    const [again] = reclassifyGaps([{ url, state: 'gap', reason: null, ingestDispatchedAt: 't' }], SHOW, onDisk, guards);
    assert.equal(again.state, got.state, 'the daily recheck agrees with the weekly probe');
    return got;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the Guardian case: the address the file was corrected from is settled by the review it duplicates', () => {
  const files = {
    'guardian--unknown.json': { url: REAL, previousUrl: MANGLED, urlCorrectedFrom: MANGLED, duplicateOf: 'guardian--arifa-akbar.json' },
    'guardian--arifa-akbar.json': { url: REAL, live: true },
  };
  assert.deepEqual(judge(files, MANGLED), { url: MANGLED, state: 'excluded', reason: `url-moved: the review on file is live at ${REAL}` });
  assert.equal(judge(files, 'https://www.theguardian.com/stage/another-review').state, 'gap');
});

test('each field that records an old address counts, whatever the scheme or www', () => {
  for (const old of [{ previousUrl: MANGLED }, { urlCorrectedFrom: MANGLED }, { mergedDuplicateUrls: [MANGLED] },
    { urlUpdatedFrom: MANGLED }, { _urlChangedClear: { from: MANGLED } }, { alternateUrls: [MANGLED] }]) {
    const files = { 'guardian--a.json': { url: REAL, live: true, ...old } };
    assert.equal(judge(files, MANGLED).state, 'excluded', JSON.stringify(old));
    assert.equal(judge(files, MANGLED.replace('https://www.', 'http://')).state, 'excluded');
  }
});

test('a review that is not live settles nothing: the address stays a gap', () => {
  assert.equal(judge({ 'guardian--a.json': { url: REAL, previousUrl: MANGLED } }, MANGLED).state, 'gap');
  // Nor does a duplicate whose named file is gone.
  assert.equal(judge({ 'guardian--a.json': { url: REAL, live: true, previousUrl: MANGLED, duplicateOf: 'gone.json' } }, MANGLED).state, 'gap');
  // One live holder among several is enough, in any order.
  for (const [a, b] of [[true, false], [false, true]]) {
    const files = { 'guardian--a.json': { url: REAL, live: a, previousUrl: MANGLED }, 'guardian--b.json': { url: `${REAL}-update`, live: b, previousUrl: MANGLED } };
    assert.equal(judge(files, MANGLED).state, 'excluded');
    // The same address written with http counts as one address.
    files['guardian--b.json'].previousUrl = MANGLED.replace('https', 'http');
    assert.equal(judge(files, MANGLED).state, 'excluded');
    assert.equal(judge(files, MANGLED.replace('https', 'http')).state, 'excluded');
  }
});

test("a file's own address beats another file's old one", () => {
  const mover = { 'guardian--a.json': { url: REAL, live: true, previousUrl: MANGLED.replace('https', 'http') } };
  assert.equal(judge({ ...mover, 'guardian--b.json': { url: MANGLED, live: true } }, MANGLED.replace('https', 'http')).state, 'live');
  assert.match(judge(mover, MANGLED, { 'guardian--c.json': { url: MANGLED, pendingReason: 'no-byline' } }).reason, /^quarantined: no-byline/);
  // The page rule drops ?m=1 where the compare rule keeps it: the old address must not shadow the live file's entry.
  const files = { 'guardian--a.json': { url: REAL, live: true }, 'guardian--b.json': { url: `${REAL}-update?m=1`, live: true, previousUrl: `${REAL.replace('https', 'http')}?m=1` } };
  assert.equal(judge(files, REAL.replace('https', 'http')).state, 'live');
});

test("a file repointed from one critic's review to another's, or to a news page, does not hide the first", () => {
  const same = isSameArticleAddress;
  // Real pairs on file, Dec 2026.
  assert.equal(same(MANGLED, REAL), true);
  assert.equal(same('https://www.latimes.com/story/oh-mary-review-cole-esola-alaska-thunder', 'https://www.latimes.com/entertainment-arts/story/2026-11-13/oh-mary-review-cole-esola-alaska-thunder'), true);
  assert.equal(same('https://www.thetimes.com/culture/theatre-dance/article/hadestown-review-magical-folk-opera-that-touches-the-heart-wbdx0mtj0', 'https://www.thetimes.co.uk/article/hadestown-review-magical-folk-opera-that-touches-the-heart-wbdx0mtj0'), true, 'one outlet, two domains');
  for (const [old, current] of [
    ['https://theaterscene.com/reviews/garry-starr-classic-penguins/', 'https://www.theaterscene.net/plays/offbway-plays/garry-starr-classic-penguins/victor-gluck/'],
    ['https://www.theaterscene.net/plays/downstate-2/samuel-l-leiter/', 'https://www.theaterscene.net/plays/downstate-2/victor-gluck/'],
    ['https://www.wsj.com/articles/a-dolls-house-part-2-review-nora-slams-the-door-again-1491516003', 'https://www.wsj.com/articles/a-dolls-house-part-2-review-an-unneeded-sequel-1493339401'],
    ['https://www.talkinbroadway.com/page/ob/10_05_26.html', 'https://www.talkinbroadway.com/page/ob/10_05_26b.html'],
    ['https://www.nysun.com/article/second-thoughts-on-slam-frank-a-holocaust-satire-of-wokeness', 'https://www.nysun.com/article/slam-frank-mistakes-opportunism-for-bravery'],
    ['https://www.londontheatrereviews.co.uk/post.cfm?p=28359', 'https://www.londontheatrereviews.co.uk/post.cfm?p=29368'],
    ['https://www.nytimes.com/2023/11/19/theater/hells-kitchen-review-alicia-keys.html', 'https://www.nytimes.com/2024/04/20/theater/hells-kitchen-review-alicia-keys.html'],
    ['https://zzq.example/reviews/hamlet-almeida/', 'https://zzq.example/previews/hamlet-almeida/'],
    ['https://www.theaterscene.net/musicals/broadway/hells-kitchen-on-broadway/victor-gluck/', 'https://www.theaterscene.net/musicals/offbway/hells-kitchen/victor-gluck/'],
    ['https://www.theaterscene.net/musicals/offbway/hells-kitchen/samuel-l-leiter/', 'https://www.theaterscene.net/musicals/broadway/hells-kitchen-on-broadway/samuel-l-leiter/'],
    ['https://zzq.example/illinoise-broadway-review-sufjan-stevens', 'https://zzq.example/illinoise-off-broadway-review-sufjan-stevens'],
    ['https://www.timeout.com/newyork/theater/between-riverside-and-crazy-review', 'https://www.timeout.com/newyork/theater/between-riverside-and-crazy-broadway-review'],
    ['https://zzq.example/off-broadway/reviews/long-day-journey-night-review', 'https://zzq.example/broadway/reviews/long-day-journey-night-review'],
    ['https://zzq.example/2019/05/long-day-journey-night-review/', 'https://zzq.example/reviews/long-day-journey-night-review/'],
    ['https://zzq.example/under-the-elms-desire-review', 'https://zzq.example/desire-under-the-elms-review-2'],
    ['https://www.broadwayworld.com/westend/article/Review-THE-ORESTEIA-Bridge-Simon-Stones', 'https://www.broadwayworld.com/westend/article/Review-Roundup-Simon-Stones-THE-ORESTEIA-Bridge'],
    ['https://www.latimes.com/story/2023-05-01/long-day-journey-night-review', 'https://www.latimes.com/story/2026-11-13/long-day-journey-night-review-new-cast'],
    ['https://www.londonboxoffice.co.uk/news/post/review-jane-eyre', 'https://www.londonboxoffice.co.uk/news/post/jane-eyre-southwark-playhouse-elephant-review'],
    ['not a url', REAL],
  ]) assert.equal(same(old, current), false, old);
  const byCritic = ['https://zzq.example/a/mary-jane-watson/', 'https://zzq.example/b/mary-jane-watson/'];
  assert.equal(same(...byCritic, 'Mary Jane Watson'), false);
  const review = 'https://www.londontheatre1.com/reviews/jesus-christ-superstar-2026-london-palladium/';
  const news = 'https://www.londontheatre1.com/theatre-news/jesus-christ-superstar-starring-sam-ryder-to-open-uk-tour-in-2027/';
  assert.equal(same(review, news), false);
  assert.equal(judge({ 'londontheatre1--a.json': { url: news, live: true, mergedDuplicateUrls: [review] } }, review).state, 'gap');
});
