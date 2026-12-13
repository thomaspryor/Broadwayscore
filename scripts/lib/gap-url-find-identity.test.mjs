// BRO-9267: a found url (URL_FIND / rediscovery) must be the critic's own review of this
// production, not a page that merely names the critic or quotes the review. The 2026-12-12
// audit of 540 URL_FIND recoveries found 14 wrong articles that passed every check; these
// fixtures are short synthetic stand-ins for them (no publisher text in this public repo).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const gate = require('./gap-acceptance.js');

const filler = 'The staging moves briskly and the performances land with real force across the evening. '.repeat(6);

const show = { id: 'tarzan-2006', title: 'Tarzan', openingDate: '2006-05-10', closingDate: '2007-07-08', status: 'closed', venue: 'Richard Rodgers Theatre' };

function ctxFor(outletDomains) {
  return { showId: show.id, show, outletDomains, crossShowOwners: [], llmIdentityVerified: true, urlChangeRefusal: null };
}
const record = (over = {}) => ({ showId: show.id, outletId: 'nydailynews', criticName: 'Joe Dziemianowicz', url: null, fullText: '', contentTier: 'stub', ...over });

// ---- critic named as a whole word (the "Als" / "Greenwich" substring bug) ----
test('nameWordIn: whole words only, accents and case ignored', () => {
  assert.equal(gate.nameWordIn('a season of new musicals', 'Als'), false);
  assert.equal(gate.nameWordIn('at the Greenwich House Theater', 'Green'), false);
  assert.equal(gate.nameWordIn('By Hilton Als.', 'Als'), true);
  assert.equal(gate.nameWordIn('Review by Fintan O’Toole', 'O’Toole'), true);
  assert.equal(gate.nameWordIn('par Hélène Blanc', 'Helene'), true);
});

test('proveIdentity: a surname found only inside other words does not name the critic', () => {
  const text = `Oklahoma! returns with its musicals and festivals of song. ${filler}`;
  const r = gate.proveIdentity(record({ outletId: 'newyorker', criticName: 'Hilton Als' }), text, 'https://www.newyorker.com/magazine/2019/06/24/feature', ctxFor(['newyorker.com']));
  assert.equal(r.proven, false);
  assert.match(r.missing.join('; '), /critic "Als" not in text/);
});

// ---- the critic must be the author, not a name the page quotes ----
test('criticAuthorship: page byline decides when present', () => {
  assert.equal(gate.criticAuthorship(filler, 'Geier', 'Thom Geier').ok, true);
  const other = gate.criticAuthorship(filler, 'Geier', 'Jason Clark');
  assert.equal(other.ok, false);
  assert.match(other.why, /page byline "Jason Clark" is not the critic/);
  // a desk credit names no person: fall through to the text
  assert.equal(gate.criticAuthorship(`By Thom Geier. ${filler}`, 'Geier', 'Editorial Staff').ok, true);
});

test('criticAuthorship: text credits at the head or foot count, mentions do not', () => {
  assert.equal(gate.criticAuthorship(`Abigail's Party | Review By Jonathan Marshall / September 14, 2024 ${filler}`, 'Marshall', null).ok, true);
  assert.equal(gate.criticAuthorship(`${filler} Share Author Jodie Jacobs Posted on June 20, 2023`, 'Jacobs', null).ok, true);
  assert.equal(gate.criticAuthorship(`${filler} Don Aucoin can be reached at aucoin@globe.com.`, 'Aucoin', null).ok, true);
  assert.equal(gate.criticAuthorship(`${filler} By Time Out reader Camilla Summerfield, for our reader takeover issue.`, 'Summerfield', null).ok, true);
  // quoted, greeted or tweeted: not authorship
  assert.equal(gate.criticAuthorship(`Did senior editor Thom Geier think it swam? ${filler}`, 'Geier', null).ok, false);
  assert.equal(gate.criticAuthorship(`Hello Mark Kennedy, theater critic for the AP. ${filler}`, 'Kennedy', null).ok, false);
  assert.equal(gate.criticAuthorship(`${filler} pic.twitter.com/x — Jonathan Mandell (@NewYorkTheater) September 22, 2015 ${filler}`, 'Mandell', null).ok, false);
});

test('proveIdentity: a roundup quoting the critic under another byline is refused; a byline-only critic passes', () => {
  const roundup = `This week on stage: Tarzan swings in. Did senior editor Thom Geier think it swam? ${filler}`;
  const ew = ['ew.com'];
  const bad = gate.proveIdentity(record({ outletId: 'ew', criticName: 'Thom Geier' }), roundup, 'https://ew.com/article/2013/10/14/this-week-on-stage/', { ...ctxFor(ew), pageByline: 'Jason Clark' });
  assert.equal(bad.proven, false);
  // New Yorker bodies never print the critic: the page byline both names and credits him.
  const body = `Tarzan arrives at the Richard Rodgers. ${filler}`;
  const good = gate.proveIdentity(record({ outletId: 'newyorker', criticName: 'Hilton Als' }), body, 'https://www.newyorker.com/magazine/2006/05/22/review', { ...ctxFor(['newyorker.com']), pageByline: 'Hilton Als' });
  assert.equal(good.proven, true);
  assert.match(good.via, /critic is the author \(page byline "Hilton Als"\)/);
});

test('proveIdentity: a generic credit ("Unknown", "The Times") keeps the old rule', () => {
  assert.equal(gate.isGenericCritic('The Times'), true);
  assert.equal(gate.isGenericCritic('Uncredited'), true);
  assert.equal(gate.isGenericCritic('Hilton Als'), false);
  const r = gate.proveIdentity(record({ outletId: 'times-uk', criticName: 'The Times' }), `Tarzan review from The Times. ${filler}`, 'https://www.thetimes.com/article/x', ctxFor(['thetimes.com']));
  assert.equal(r.proven, true);
});

// ---- a page quoting the review's excerpt is not the review ----
test('excerptOnlyQuoted: quoted excerpt vs the excerpt as prose', () => {
  const ex = 'startling in its freshness and piercing in its performances parade has returned to broadway';
  const quoting = `Stars sang at the White House. The Broadway Blog review for Parade noted, "Startling in its freshness and piercing in its performances, Parade has returned to Broadway." ${filler}`;
  const prose = `Startling in its freshness and piercing in its performances, Parade has returned to Broadway. ${filler}`;
  assert.equal(gate.excerptOnlyQuoted(quoting, ex), true);
  assert.equal(gate.excerptOnlyQuoted(prose, ex), false);
  assert.equal(gate.excerptOnlyQuoted(filler, ex), false); // not found by its opening
});

test('proveIdentity: excerpt coverage from a quotation does not prove identity', () => {
  const rec = record({ outletId: 'broadway-blog', criticName: 'Billy McEntee', showScoreExcerpt: '“Startling in its freshness and piercing in its performances, ’Parade’ has returned to Broadway offering one of the season’s most sophisticated scores.”' });
  const quoting = `Stars sang at the White House. The Broadway Blog review for Parade noted, "Startling in its freshness and piercing in its performances, Parade has returned to Broadway offering one of the season’s most sophisticated scores." ${filler}`;
  const r = gate.proveIdentity(rec, quoting, 'https://thebroadwayblog.com/parade-comes-to-the-white-house/', ctxFor(['thebroadwayblog.com']));
  assert.equal(r.proven, false);
  assert.match(r.missing.join('; '), /appears only inside quotation marks/);
  const real = `Startling in its freshness and piercing in its performances, Parade has returned to Broadway offering one of the season’s most sophisticated scores. ${filler}`;
  assert.equal(gate.proveIdentity(rec, real, 'https://thebroadwayblog.com/parade-review/', ctxFor(['thebroadwayblog.com'])).proven, true);
});

// ---- preview features dated well before opening night ----
test('pageDateRefusal: over a month before opening is a preview feature; prior runs and month-only dates are not', () => {
  assert.match(gate.pageDateRefusal('March 26, 2006', record(), show), /45d before opening night 2006-05-10/);
  assert.equal(gate.pageDateRefusal('2006-05-10', record(), show), null);
  assert.equal(gate.pageDateRefusal('2006-04-20', record(), show), null); // 20 days: press preview window
  assert.equal(gate.pageDateRefusal('2006-03', record(), show), null); // no day precision
  const withPrior = { ...show, priorRuns: [{ venue: 'Stratford East', openingDate: '2006-02-01', closingDate: '2006-03-30' }] };
  assert.equal(gate.pageDateRefusal('March 26, 2006', record(), withPrior), null);
});

// ---- news / third-party roundup headlines ----
test('newsHeadline: always-news phrasings, unless the headline also says review', () => {
  assert.equal(gate.newsHeadline('Plaza Suite run extends for Sarah Jessica Parker and Matthew Broderick'), true);
  assert.equal(gate.newsHeadline('The reviews are in for the Broadway revival of Evita'), true);
  assert.equal(gate.newsHeadline('Evita review: the run extends nobody’s patience'), false);
  assert.equal(gate.newsHeadline('Lily Allen makes her West End debut in a thriller'), false);
  assert.equal(gate.newsHeadline('The week in theatre: Hello, Dolly! review'), false);
});

// ---- end to end through acceptRecoveredText ----
test('acceptRecoveredText: refuses each wrong-article shape at a new url, accepts the real review', () => {
  const ctx = ctxFor(['nydailynews.com']);
  const preview = { rawText: `IT'S A VINE START FOR 'TARZAN' By Joe Dziemianowicz PUBLISHED: March 26, 2006. Tarzan swings into previews. ${filler}`, url: 'https://www.nydailynews.com/2006/03/26/its-a-vine-start-for-tarzan/', headline: "IT'S A VINE START FOR 'TARZAN'", pageDate: 'March 26, 2006', pageByline: 'Joe Dziemianowicz' };
  const a = gate.acceptRecoveredText(record(), preview, ctx);
  assert.equal(a.accept, false);
  assert.equal(a.code, 'date_implausible');

  const news = { rawText: `Tarzan run extends at the Richard Rodgers. By Joe Dziemianowicz. ${filler}`, url: 'https://www.nydailynews.com/2006/09/01/tarzan-run-extends/', headline: 'Tarzan run extends at the Richard Rodgers', pageDate: '2006-09-01', pageByline: 'Joe Dziemianowicz' };
  const b = gate.acceptRecoveredText(record(), news, ctx);
  assert.equal(b.accept, false);
  assert.equal(b.code, 'non_review_text');

  const real = { rawText: `'Tarzan' swings and misses. By Joe Dziemianowicz. Tarzan opened last night at the Richard Rodgers. ${filler}`, url: 'https://www.nydailynews.com/2006/05/11/tarzan-swings-and-misses/', headline: "'Tarzan' swings and misses", pageDate: 'May 11, 2006', pageByline: 'Joe Dziemianowicz' };
  const c = gate.acceptRecoveredText(record(), real, ctx);
  assert.equal(c.accept, true, c.reason);
  assert.match(c.identity.via, /critic is the author/);
});

// ---- review fixes (second opinion, 2026-12-13) ----
test('criticAuthorship: curly apostrophes, publication bylines and bare name lines', () => {
  assert.equal(gate.nameWordIn('Review by Sean O’Toole', "O'Toole"), true);
  assert.equal(gate.criticAuthorship(`By Sean O’Toole. ${filler}`, "O'Toole", null).ok, true);
  // a publication name in the byline slot is not another person: the text credit still counts
  assert.equal(gate.criticAuthorship(`By Jesse Green. ${filler}`, 'Green', 'Entertainment Weekly').ok, true);
  assert.equal(gate.criticAuthorship(`'Tarzan' swings\nJesse Green\n${filler}`, 'Green', null).ok, true);
  // a clearly different person still refuses
  assert.equal(gate.criticAuthorship(`${filler} Read the review by Jesse Green. ${filler}`, 'Green', 'Vinson Cunningham').ok, false);
});

test('isGenericCritic reuses the canonical placeholder list', () => {
  assert.equal(gate.isGenericCritic('Staff Critic'), true);
  assert.equal(gate.isGenericCritic('Unknown'), true);
  assert.equal(gate.isGenericCritic('Jesse Green'), false);
});

test('excerptOnlyQuoted: an ellipsis-led quotation is still a quotation', () => {
  const ex = 'startling in its freshness and piercing in its performances';
  assert.equal(gate.excerptOnlyQuoted(`The review noted, "...Startling in its freshness and piercing in its performances." ${filler}`, ex), true);
});

test('pageDateRefusal: no openingDate means no pre-opening refusal', () => {
  assert.equal(gate.pageDateRefusal('March 26, 2006', record(), { ...show, openingDate: null }), null);
});

test('criticAuthorship: an outlet name in the byline slot never blocks a text credit', () => {
  assert.equal(gate.criticAuthorship(`Review\nBy Arifa Akbar\n${filler}`, 'Akbar', 'The Guardian').ok, true);
  assert.equal(gate.criticAuthorship(`By Jesse Green. ${filler}`, 'Green', 'Rolling Stone').ok, true);
  assert.equal(gate.criticAuthorship(`Did senior editor Thom Geier think it swam? ${filler}`, 'Geier', 'Jason Clark').ok, false);
});
