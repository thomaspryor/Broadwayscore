// BRO-5684: mid-article publisher chrome (Postmedia register modal, Third Coast
// Review newsletter signup) must not make a full article tier `invalid`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isGarbageContent, stripMidTextChromeBlocks, classifyContentTier } = require('./content-quality.js');

const PROSE = 'The cast sings with real conviction and the orchestra drives the score through every number. '.repeat(30);
const POSTMEDIA = 'THIS CONTENT IS RESERVED FOR SUBSCRIBERS ONLY Subscribe now to read the latest news. SUBSCRIBE TO UNLOCK MORE ARTICLES Subscribe now. REGISTER / SIGN IN TO UNLOCK MORE ARTICLES Create an account or sign in to continue with your reading experience. THIS ARTICLE IS FREE TO READ REGISTER TO UNLOCK. Sign In or Create an Account Email Address Continue or View more offers If you are a Home delivery print subscriber, online access is included in your subscription. Activate your Online Access Now';
const TCR = "Never Miss a Moment in Chicago Culture Subscribe to Third Coast Review's weekly highlights for the latest and best in arts and culture around the city. In your inbox every Friday afternoon. Enter your email address Subscribe";

test('Postmedia register modal mid-article is not garbage', () => {
  const t = `Review: Clue Article content ${PROSE} Article content ${POSTMEDIA} Article content ${PROSE}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/sign in to continue/i.test(stripMidTextChromeBlocks(t)));
});

test('Third Coast Review newsletter signup mid-article is not garbage', () => {
  const t = `Review: Hamilton ${PROSE} ${TCR} ${PROSE}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/Enter your email/i.test(stripMidTextChromeBlocks(t)));
});

test('block is replaced by a newline, sentences stay separate', () => {
  const out = stripMidTextChromeBlocks(`${PROSE}${TCR}${PROSE}`);
  assert.ok(out.includes('\n'));
});

test('classifyContentTier does not tier a full article with the block invalid', () => {
  const r = classifyContentTier({ fullText: `Review: Clue ${PROSE} ${POSTMEDIA} ${PROSE}`, url: 'https://example.com/a' });
  assert.notEqual(r.contentTier, 'invalid', r.tierReason);
});

test('negatives: start phrase without end phrase is left alone', () => {
  const t = `${PROSE} THIS CONTENT IS RESERVED FOR SUBSCRIBERS ONLY Subscribe now to read more.`;
  assert.equal(stripMidTextChromeBlocks(t), t);
});

test('negatives: gap beyond maxGap is left alone', () => {
  const t = `${PROSE} THIS CONTENT IS RESERVED FOR SUBSCRIBERS ONLY ${'x '.repeat(2500)} Activate your Online Access Now`;
  assert.equal(stripMidTextChromeBlocks(t), t);
});

test('negatives: paywall stub (block with almost no article) stays garbage', () => {
  const t = `Review: Clue ${POSTMEDIA}`;
  assert.equal(stripMidTextChromeBlocks(t), t);
  assert.equal(isGarbageContent(t).isGarbage, true);
});

test('negatives: teaser followed by the block at the end (paywall stub) is not stripped', () => {
  const t = `Review: Clue ${PROSE} ${POSTMEDIA}`;
  assert.equal(stripMidTextChromeBlocks(t), t);
  // Left intact: pre-existing trailing-junk handling decides, not this strip.
});

// BRO-5383: The Independent bookmark popover ("Already a member? Log in") sits ahead of the body.
const INDEP = 'Bookmark popover Removed from bookmarks Close popover Become an Independent member to bookmark this article Want to bookmark your favourite articles and stories to read or reference later? Start your Independent Membership today. Join today Already a member? Log in';

test('Independent bookmark popover before the body is not garbage', () => {
  const t = `Who’s Afraid of Virginia Woolf? review Alice Saville ${INDEP} ${PROSE}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/already a member/i.test(stripMidTextChromeBlocks(t)));
  const r = classifyContentTier({ fullText: t, url: 'https://www.independent.co.uk/arts-entertainment/theatre-dance/reviews/x.html' });
  assert.equal(r.contentTier, 'complete', r.tierReason);
});

test('negatives: Independent popover followed by a short teaser (<300 chars) is not stripped', () => {
  const t = `Review ${INDEP} Edward Albee's play opens with a bang and then`;
  assert.equal(stripMidTextChromeBlocks(t), t);
});

test('negatives: Independent popover as the whole text (paywall stub) stays garbage', () => {
  const t = `Review ${INDEP}`;
  assert.equal(isGarbageContent(t).isGarbage, true);
});

// BRO-6212: Daily Express Reach plc email signup inlined mid-article (Benjamin Button West End review).
const EXPRESS = 'Get the latest news and gossip from the Royal Family plus selected offers and competitions I would like to receive emails from the Daily Express featuring our latest products, services, offers, and promotions from across the Reach Plc family . Subscribe Invalid email You agree you are 18 or over. We use your sign-up to provide content in ways you\'ve consented to and to improve our understanding of you. This may include adverts from us and third parties based on our knowledge of you. You can unsubscribe at any time. More Info .';

test('Express Reach newsletter signup mid-article is not garbage', () => {
  const t = `Benjamin Button musical review 5 / 5 stars ${PROSE} ${EXPRESS} ${PROSE}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/Royal Family/i.test(stripMidTextChromeBlocks(t)));
  const r = classifyContentTier({ fullText: t, url: 'https://www.express.co.uk/entertainment/theatre/1975202/x-review' });
  assert.equal(r.contentTier, 'complete', r.tierReason);
});

test('negatives: Express signup as the whole text stays garbage', () => {
  assert.equal(isGarbageContent(`Review ${EXPRESS}`).isGarbage, true);
});

// Older Express template: same block, ends "Read our Privacy Policy" (im-not-being-funny, romeo-and-juliet 2026).
const EXPRESS_OLD = 'Get the latest news and gossip from the Royal Family plus selected offers and competitions Subscribe Invalid email You agree you are 18 or over. We use your sign-up to provide content in ways you\'ve consented to and to improve our understanding of you. This may include adverts from us and third parties based on our knowledge of you. You can unsubscribe at any time. Read our Privacy Policy';

test('Express older signup wording (Read our Privacy Policy) mid-article is not garbage', () => {
  const t = `Romeo and Juliet review ${PROSE} ${EXPRESS_OLD} ${PROSE}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/Royal Family/i.test(stripMidTextChromeBlocks(t)));
  const r = classifyContentTier({ fullText: t, url: 'https://www.express.co.uk/entertainment/theatre/1/x-review' });
  assert.equal(r.contentTier, 'complete', r.tierReason);
});

test('negatives: Express older signup as the whole text stays garbage', () => {
  assert.equal(isGarbageContent(`Review ${EXPRESS_OLD}`).isGarbage, true);
});

// BRO-6824: Bristol24/7 membership appeal and WarwickshireWorld newsletter block, mid-article.
const BRISTOL = "Independent journalism is needed now More than ever Keep our city's journalism independent. Become a supporter member today. Become a member Community member Find out more";
const WARWICK = 'Sign up to our daily WarwickshireWorld Today newsletter Sign up Thank you for signing up! Did you know with an ad-lite subscription to WarwickshireWorld, you get 70% fewer ads while viewing the news that matters to you. Subscription Offers Sorry, there seem to be some issues. Please try again later. Submitting... This site is protected by reCAPTCHA and the Google Privacy Notice and Terms of Service apply.';

test('Bristol24/7 member appeal mid-article is not garbage', () => {
  const t = `Starter for Ten review ${PROSE} ${BRISTOL} ${PROSE}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/Become a member/i.test(stripMidTextChromeBlocks(t)));
});

test('WarwickshireWorld newsletter block mid-article is not garbage', () => {
  const t = `RSC review ${PROSE} ${WARWICK} ${PROSE}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/newsletter\s+sign/i.test(stripMidTextChromeBlocks(t)));
});

// BRO-6824 follow-up: the same National World widget on other titles (Portsmouth News,
// The Scotsman) with a different newsletter name and a "premium content" pitch.
const nwBlock = (name, pub) => `Sign up to our ${name} newsletter Sign up Thank you for signing up! Did you know with a Digital Subscription to ${pub}, you can get unlimited access to the website including our premium content, as well as benefiting from fewer ads, loyalty rewards and much more. Subscription Offers Sorry, there seem to be some issues. Please try again later. Submitting... This site is protected by reCAPTCHA and the Google Privacy Notice and Terms of Service apply.`;
const PORTSMOUTH = nwBlock('daily', 'The News');
const SCOTSMAN = nwBlock('Arts and Culture', 'The Scotsman');

for (const [label, block, url] of [
  ['Portsmouth News', PORTSMOUTH, 'https://www.portsmouth.co.uk/arts-and-culture/theatre-and-stage/review-x-4521310'],
  ['The Scotsman', SCOTSMAN, 'https://www.scotsman.com/arts-and-culture/theatre-and-stage/x-review-4521310'],
]) {
  test(`National World newsletter block (${label}) mid-article is complete, not a paywall`, () => {
    const t = `Home Review | X at Minerva Theatre ${PROSE} ${block} ${PROSE} Continue Reading Related topics: Chichester`;
    assert.equal(isGarbageContent(t).isGarbage, false);
    const stripped = stripMidTextChromeBlocks(t);
    assert.ok(!/premium content|signing up/i.test(stripped));
    const r = classifyContentTier({ fullText: t, url });
    assert.equal(r.contentTier, 'complete', r.tierReason);
  });

  test(`negatives: National World block (${label}) at the end of a teaser stays a paywall`, () => {
    assert.equal(isGarbageContent(`Review ${block}`).isGarbage, true);
    const teaser = `${PROSE} ${block}`;
    assert.equal(stripMidTextChromeBlocks(teaser), teaser);
  });
}

test('National World "Continue Reading Related topics:" tag footer is cut so the real ending counts', () => {
  const t = `${PROSE}An entertaining and relevant adaptation. Until Saturday, June 1. Continue Reading Related topics: Chichester GCSEs TikTok`;
  const out = stripMidTextChromeBlocks(t);
  assert.ok(out.endsWith('Until Saturday, June 1.'), out.slice(-60));
});

test('negatives: "Related topics:" followed by a sentence is not cut', () => {
  const t = `${PROSE}Related topics: the play covers grief, memory and loss. ${PROSE}`;
  assert.equal(stripMidTextChromeBlocks(t), t);
});

test('negatives: a plain "Sign up to our newsletter" footer (Time Out) is not cut as National World chrome', () => {
  const t = `${PROSE} Sign up to our newsletter to enjoy London without spending a thing. Google Privacy Notice and Terms of Service apply. ${PROSE}`;
  assert.equal(stripMidTextChromeBlocks(t), t);
});

test('negatives: Bristol/Warwickshire blocks as the whole text stay garbage', () => {
  assert.equal(isGarbageContent(`Review ${BRISTOL}`).isGarbage, true);
  assert.equal(isGarbageContent(`Review ${WARWICK}`).isGarbage, true);
});

test('Bristol24/7 footer (Become a member of Bristol24/7 ... newsletters) after the review is not garbage', () => {
  const foot = "Become a member of Bristol24/7 Share Share on Facebook Share on Twitter Tags: Reviews Our newsletters emailed directly to you I want to receive (tick as many as you want): Daily Our daily newsletter is sent out every day at 7am. Subscribe to get the latest news.";
  const t = `Malory Towers review ${PROSE} ${BRISTOL} ${PROSE} Read next: Review: Wise Children ${foot} ${'Subscribe to find out more about events. '.repeat(40)}`;
  assert.equal(isGarbageContent(t).isGarbage, false);
  assert.ok(!/Become a member/i.test(stripMidTextChromeBlocks(t)));
  assert.equal(isGarbageContent(`Review ${foot}`).isGarbage, true);
});

// BRO-10544: Bristol24/7's December 2026 adverts (gift membership, then the business network's "Become a Member
// Today") marked 8 full reviews `invalid`, so none of them counted on their show pages.
const B247_GIFT = 'Gift a Bristol24/7 membership this festive season With freebies across Bristol, magazine delivery and free tickets to Bristol24/7 events. As a Community Interest Company (CIC) 100% of our profits are reinvested into our independent journalism in Bristol. Find out more';
const B247_BUSINESS = "Join Bristol24/7's influential Better Business Network Connect and collaborate with local businesses Raise your profile across Bristol Make a positive impact on the city Free perks for all your staff Become a Member Today Be part of something bigger Grow your business. Build connections. Make Bristol better. Join Bristol24/7’s Better Business network and become part of a community of ambitious businesses working together to make a difference. Meet Bristol’s business leaders and decision-makers Get your business noticed through Bristol24/7 Build valuable partnerships and new opportunities Help shape a better future for Bristol Join Better Business";

test('Bristol24/7 gift and business-network adverts mid-article are not a paywall', () => {
  for (const advert of [`${B247_GIFT} ${B247_BUSINESS}`, B247_BUSINESS]) {
    const t = `Review: Treasure Island ${PROSE} ${advert} Jayde Adams is impressive. ${PROSE}`;
    const out = stripMidTextChromeBlocks(t);
    assert.ok(!/Become a Member|Gift a Bristol|Better Business/.test(out), out.slice(0, 200));
    assert.match(out, /Jayde Adams is impressive/);
    assert.equal(classifyContentTier({ fullText: t, url: 'https://www.bristol247.com/a' }).contentTier, 'complete');
  }
});

test('a Bristol24/7 teaser that stops at the advert keeps it, so it is still seen as cut short', () => {
  const t = `Review: Treasure Island ${PROSE} ${B247_BUSINESS}`;
  assert.equal(stripMidTextChromeBlocks(t), t);
});

// Jan 2 2027: Sleeping Beauty (Bristol Hippodrome) was marked `truncated` / paywall, because the trimmed text ended on these headlines.
test('the Bristol24/7 "Read next:" headlines before the footer go with it', () => {
  const foot = 'Read next: Bristol’s best Christmas shows 2026 Joe Sims joins cast for 2026 Bristol Hippodrome panto Become a member of Bristol24/7 Share Share on Facebook Share on Twitter Tags: Reviews Our newsletters emailed directly to you';
  const review = `Review: Sleeping Beauty ${PROSE} Visit atgtickets.com for tickets.`;
  assert.equal(stripMidTextChromeBlocks(`${review} ${foot}`), review);
  assert.equal(classifyContentTier({ fullText: `${review} ${foot}`, url: 'https://www.bristol247.com/a' }).contentTier, 'complete');
  const prose = `${PROSE} The book to read next: it is wonderful. Five stars.`;
  assert.equal(stripMidTextChromeBlocks(`${prose} ${foot.slice(foot.indexOf('Become a member'))}`), prose);
  // An earlier "Read next:" inside the article is kept.
  assert.match(stripMidTextChromeBlocks(`${PROSE} Read next: one. ${PROSE} ${foot}`), /Read next: one\./);
});
