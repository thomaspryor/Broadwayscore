// BRO-5489: syndication-portal reprints of held reviews are not review gaps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { syndicatedReprintOf, slugTokens } = require('./syndicated-reprint-match.js');
const { classifyGapCandidateUrl } = require('./non-review-url-patterns.js');

const GUARDIAN = {
  url: 'https://www.theguardian.com/stage/2026/oct/04/antigone-exits-review-minerva-theatre-chichester-nina-segal-jeff-james',
  fullText: 'Review Antigone Exits review – emotions run high in experimental reworking of Greek tragedy Minerva theatre, Chichester Nina Segal’s revisiting of the Sophoclean story is pleasingly innovative',
};
const STAGE = {
  url: 'https://www.thestage.co.uk/reviews/antigone-exits-review-chichester-festival-theatre-nina-segal',
  fullText: 'Antigone Exits review at Chichester Festival Theatre: Nina Segal reworks Sophocles with a cast that keeps stepping out of the story',
};
const TELEGRAPH = {
  url: 'https://www.telegraph.co.uk/theatre/what-to-see/antigone-exits-review/',
  fullText: 'Antigone Exits, Chichester: a bracing and strangely funny retelling that never loses its nerve',
};
const AOL = 'https://www.aol.co.uk/articles/antigone-exits-review-emotions-run-104342000.html';

test('AOL reprint of the held Guardian review is a dup (Antigone Exits, real case)', () => {
  const v = syndicatedReprintOf({ candidateUrl: AOL, heldFiles: [STAGE, GUARDIAN, TELEGRAPH], showTitle: 'Antigone Exits', venue: 'Chichester Festival Theatre, Chichester' });
  assert.equal(v.dup, true);
  assert.equal(v.matchedUrl, GUARDIAN.url);
  assert.equal(v.reason, 'syndicated-reprint');
});

test('reprint of a review we do not hold stays a gap', () => {
  const v = syndicatedReprintOf({ candidateUrl: AOL, heldFiles: [STAGE], showTitle: 'Antigone Exits' });
  assert.equal(v.dup, false);
});

test('a slug of title + venue words never matches, even with no venue given (King Lear, real case)', () => {
  const heads = [
    'Review King Lear review – David Threlfall makes a moving Lear Royal Exchange theatre, Manchester',
    'REVIEW: KING LEAR | ROYAL EXCHANGE THEATRE | 8/10/2026 Sarah Monaghan',
    'King Lear at the Royal Exchange Theatre review: David Threlfall delivers a performance to remember',
    'King Lear at Royal Exchange, Manchester Review Reviews 10 Oct Written By Eleanor Bywater',
  ];
  const held = heads.map((fullText, i) => ({ url: `https://outlet${i}.example/king-lear-review`, fullText }));
  const url = 'https://uk.news.yahoo.com/review-king-lear-royal-exchange-170000344.html';
  assert.equal(syndicatedReprintOf({ candidateUrl: url, heldFiles: held, showTitle: 'King Lear' }).dup, false);
  assert.equal(syndicatedReprintOf({ candidateUrl: url, heldFiles: held, showTitle: 'King Lear', venue: 'Royal Exchange, Manchester' }).dup, false);
});

test('non-syndication URLs and short slugs are never deduped here', () => {
  assert.equal(syndicatedReprintOf({ candidateUrl: GUARDIAN.url, heldFiles: [GUARDIAN], showTitle: 'Antigone Exits' }).dup, false);
  assert.equal(syndicatedReprintOf({ candidateUrl: 'https://www.aol.com/emotions-run-1234.html', heldFiles: [GUARDIAN] }).dup, false);
  assert.equal(syndicatedReprintOf({ candidateUrl: AOL, heldFiles: [], showTitle: 'Antigone Exits' }).dup, false);
});

test('slugTokens drops the numeric portal id and .html', () => {
  assert.deepEqual(slugTokens(AOL), ['antigone', 'exits', 'review', 'emotions', 'run']);
});

test('fullhouse.me show-diary pages are not gap candidates', () => {
  assert.deepEqual(classifyGapCandidateUrl('https://fullhouse.me/dc-production/antigone-exits-2026'), { ok: false, reason: 'census-junk-host' });
});

test('small corpus (under 3 held files) never dedupes: a reprint of an unheld outlet keeps alerting', () => {
  const yahoo = 'https://uk.news.yahoo.com/antigone-exits-review-chichester-festival-theatre-120000.html';
  const v = syndicatedReprintOf({ candidateUrl: yahoo, heldFiles: [STAGE], showTitle: 'Antigone Exits', venue: 'Minerva Theatre' });
  assert.equal(v.dup, false);
  const lear = { url: 'https://x.example/lear', fullText: 'REVIEW: KING LEAR | ROYAL EXCHANGE THEATRE a bold staging' };
  const v2 = syndicatedReprintOf({ candidateUrl: 'https://www.yahoo.com/review-king-lear-royal-exchange-170000344.html', heldFiles: [lear], showTitle: 'King Lear' });
  assert.equal(v2.dup, false);
});

// BRO-6716: same-path copies on a sister masthead (one CMS, many sites) are the held review.
test('sister-site same-path copy dedupes against the held original (Oh, Mary! marinij = mercurynews)', () => {
  const merc = { url: 'https://www.mercurynews.com/2026/10/16/review-oh-mary-in-sf/', fullText: 'x' };
  const v = syndicatedReprintOf({ candidateUrl: 'https://www.marinij.com/2026/10/16/review-oh-mary-in-sf/', heldFiles: [merc], showTitle: 'Oh, Mary!' });
  assert.deepEqual(v, { dup: true, matchedUrl: merc.url, reason: 'sister-site-same-path' });
  // A held file with no text still vouches by URL (the held file is the counted copy).
  const tribune = { url: 'https://islingtontribune.co.uk/article/review-stuffed-at-new-diorama-theatre' };
  assert.equal(syndicatedReprintOf({ candidateUrl: 'http://www.westminsterextra.co.uk/article/review-stuffed-at-new-diorama-theatre', heldFiles: [tribune] }).dup, true);
});

test('sister-site match needs the same group AND the identical path', () => {
  const merc = { url: 'https://www.mercurynews.com/2026/10/16/review-oh-mary-in-sf/' };
  // Different path on a sister site: a different article.
  assert.equal(syndicatedReprintOf({ candidateUrl: 'https://www.marinij.com/2026/10/17/review-oh-mary-in-sf/', heldFiles: [merc] }).dup, false);
  // Same path on an unrelated host: coincidence (towleroad vs thefrontrowcenter, /2016/04/american-psycho/).
  const frc = { url: 'http://thefrontrowcenter.com/2016/04/american-psycho/' };
  assert.equal(syndicatedReprintOf({ candidateUrl: 'http://www.towleroad.com/2016/04/american-psycho/', heldFiles: [frc] }).dup, false);
  // Different groups never pair.
  assert.equal(syndicatedReprintOf({ candidateUrl: 'https://www.nwaonline.com/2026/10/16/review-oh-mary-in-sf/', heldFiles: [merc] }).dup, false);
  // A bare homepage never matches.
  assert.equal(syndicatedReprintOf({ candidateUrl: 'https://www.marinij.com/', heldFiles: [{ url: 'https://www.mercurynews.com/' }] }).dup, false);
});

// BRO-7756: Newsquest mastheads share one article store, keyed by article id.
test('a Newsquest copy of a held review is that review (Dickens: London Now = Ham & High)', () => {
  const held = { url: 'https://www.hamhigh.co.uk/news/26839775.dickens-christmas-earns-two-stars-theatre-review/' };
  const dup = (u) => syndicatedReprintOf({ candidateUrl: u, heldFiles: [held] }).dup;
  assert.equal(dup('https://www.london-now.co.uk/news/26839775.dickens-christmas-earns-two-stars-theatre-review/'), true);
  assert.equal(dup('https://www.hackneygazette.co.uk/news/26839775.dickens-christmas-earns-two-stars-theatre-review/'), true);
  assert.equal(dup('https://www.theargus.co.uk/leisure/national/26839775.dickens-review/'), true, 'section and slug may differ');
  assert.equal(dup('https://www.london-now.co.uk/news/26839776.dickens-christmas-earns-two-stars-theatre-review/'), false, 'another article');
  assert.equal(dup('https://www.example.com/news/26839775.dickens-christmas-earns-two-stars-theatre-review/'), false, 'off the network');
  // A path without an article id is not an identity, even when it is identical.
  assert.equal(syndicatedReprintOf({ candidateUrl: 'https://www.theargus.co.uk/reviews/hamlet', heldFiles: [{ url: 'https://www.oxfordmail.co.uk/reviews/hamlet' }] }).dup, false);
});
