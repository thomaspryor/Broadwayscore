// BRO-9515: a URL_FIND candidate whose only "gain" is page chrome + a teaser of the review
// already stored (NY Daily News, Dziemianowicz) used to reach the paid LLM identity check,
// which refused the junk and logged identity_unproven for a real link. The free no-new-prose
// refusal must come first: no LLM call, and the true code (not_materially_longer).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gap-llm-refusal-')));
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
fs.writeFileSync(path.join(TMP, 'shows.json'), JSON.stringify([
  { id: 'venus-off-broadway-2017', title: 'Venus', venue: 'Signature Center', openingDate: '2017-05-15' },
]));
process.env.SHOWS_JSON_PATH = path.join(TMP, 'shows.json');
process.env.REVIEW_TEXTS_LOCK_PATH = path.join(TMP, 'review-texts.lock');

const gate = require('./gap-acceptance.js');
const cv = require('./content-verifier.js');

const STORED = "She's been called the 19th century Kim Kardashian, and nearly 200 years before the selfie-obsessed reality star's big butt broke the Internet, Saartjie Baartman's enormous posterior was peddled freakshow-style. Sicko stuff. True, too. Playwright Suzan-Lori Parks puts her own fictionalized and stylized spin on actual events in her 1996 play, \"Venus,\" back now in an absorbing revival at Signature Center. The story traces the exploitation of Baartman, a black woman from South Africa, by whites. First it's carnival creeps who lured her to England and spectators who got their carnal kicks gawking at and pawing her anatomy. Then it's a French scientist who appeared to be keen on rescuing the so-called Venus Hottentot. He wasn't. As Parks imagines this tale of race, power and sex, Venus wasn't above cashing in on her situation herself.";
const TEASER_PAGE = `All Sections Subscribe Now Daily News e-Edition Home Page Subscriber Services News Crime Politics Sports Entertainment Things To Do Theater Suzan-Lori Parks' 'Venus' theater review Share this: Share on Facebook (Opens in new window) By Joe Dziemianowicz PUBLISHED: May 15, 2017 at 9:00 PM EDT She's been called the 19th century Kim Kardashian, and nearly 200 years before the selfie-obsessed reality star's big butt broke the Internet, Saartjie Baartman's enormous posterior was peddled freakshow-style. Sicko stuff. True, too. Playwright Suzan-Lori Parks puts her own fictionalized and stylized spin on actual events in her 1996 play, "Venus," back now in [...] Share this: Share on Facebook Most Popular Subscriber Terms and Conditions Terms of Service Cookie Policy Privacy Policy Accessibility Site Map Subscriber Services Archives Media Kit Place an ad Contact Us About Us Careers Newsletters Photos and Videos Obituaries Weather Horoscopes Lottery Crosswords Games Podcasts Contests Coupons Jobs Real Estate Autos Classifieds Help Center Terms Do Not Sell My Personal Information California Notice at Collection ${'Share this: Share on Facebook (Opens in new window) Facebook Share on X (Opens in new window) Share on Bluesky Subscribe newsletter sign up log in comments tags related articles '.repeat(8)}`;

function candidate() {
  const dir = path.join(TMP, 'venus-off-broadway-2017');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'nydailynews--joe-dziemianowicz.json');
  fs.writeFileSync(filePath, JSON.stringify({
    showId: 'venus-off-broadway-2017', outletId: 'nydailynews', outlet: 'New York Daily News', criticName: 'Joe Dziemianowicz',
    url: 'http://www.nydailynews.com/entertainment/theater-arts/venus-conjures-19th-century-kim-kardashian-theater-review-article-1.3160185',
    publishDate: '2017-05-15', fullText: STORED, contentTier: 'truncated',
  }, null, 2));
  return filePath;
}

test('teaser-plus-chrome page for a stored review: LLM never asked, code is not_materially_longer', async () => {
  const filePath = candidate();
  let asked = 0;
  const orig = cv.verifyContent;
  cv.verifyContent = async () => { asked++; return { isValid: false, confidence: 'high', verifiedBy: 'llm:test' }; };
  try {
    const r = await gate.recoverReviewTextVerified({
      filePath, rawText: TEASER_PAGE, url: 'https://www.nydailynews.com/2017/05/15/suzan-lori-parks-venus-theater-review/',
      expectUrl: JSON.parse(fs.readFileSync(filePath, 'utf8')).url, labels: { sourceMethod: 'test', reasonPrefix: 'test' }, dryRun: false,
    });
    assert.equal(asked, 0, 'paid LLM identity check must not run on a candidate with no new prose');
    assert.equal(r.llmAsked, false);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'not_materially_longer');
  } finally { cv.verifyContent = orig; }
});

test('noNewProseRefusal: null when the stored record has no text/url (first-url exemption) or the page adds real prose', () => {
  const filePath = candidate();
  assert.ok(gate.noNewProseRefusal(filePath, TEASER_PAGE));
  const fresh = ' The director guides a fine ensemble through a staging that moves from sideshow to salon with unnerving ease, and the cast commits to every grim joke. '.repeat(6);
  assert.equal(gate.noNewProseRefusal(filePath, `${STORED} ${fresh}`), null);
  const d = JSON.parse(fs.readFileSync(filePath, 'utf8')); d.url = null;
  fs.writeFileSync(filePath, JSON.stringify(d));
  assert.equal(gate.noNewProseRefusal(filePath, TEASER_PAGE), null);
});
