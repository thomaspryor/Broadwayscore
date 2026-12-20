// The shared "title names a musical" rule (BRO-4398 follow-up). Real catalog
// titles: the six that were typed play, plus the play that must stay a play.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { titleSaysMusical, descriptionSaysMusical } = require('./title-says-musical.js');

test('titles ending in "musical" are musicals; a leading "Musical" is not', () => {
  for (const t of ['Death Note The Musical', 'Trainspotting the musical', 'GOD IS A WOMAN THE MUSICAL', 'Copperfield! The New Musical',
    'Shamilton! The Improvised Hip-Hop Musical', "We've Been Here Before: A One Woman Musical", 'Monsters A Killer New Musical Comedy',
    'Dog Man - The Musical', 'Show: A New Musical', 'Heathers the Musical', 'Singfeld! A Musical About Nothing',
    'Friends The Musical Parody', 'Kinky Boots The Musical - UK Tour', 'Death Note The Musical in Concert', 'Musical',
    'Musical Hell: A New Musical', 'The Musical of Musicals (The Musical!)', 'Our Sinatra: A Musical Celebration',
    'Midnight - A New Original Musical by Todrick Hall', 'Heated Rivalry: The Unauthorized Musical Parody', 'Grayson the Musical: A First Look',
    'Dog Man - The Musical Live', 'Hadestown: A Musical Experience']) {
    assert.equal(titleSaysMusical(t), true, t);
  }
  for (const t of ['The Musical Comedy Murders of 1940', 'Jimmy', 'Musical Chairs at Midnight', 'An Evening of Musical Theatre',
    'The Best of Musical Theatre', 'A West End Musical Christmas', 'Murder at the Musical Society',
    'Twelfth Night, with Musical Interludes', '', null]) {
    assert.equal(titleSaysMusical(t), false, String(t));
  }
});

test('showTypeFor: venue genre label first, then the title', () => {
  const { showTypeFor } = require('./title-says-musical.js');
  assert.equal(showTypeFor('The Pianist', 'Musicals'), 'musical');           // Park Theatre's Spektrix genre
  assert.equal(showTypeFor('Some Show', 'Musical - star casting'), 'musical'); // Young Vic
  assert.equal(showTypeFor('Some Show', 'Opera'), 'play', 'opera labels are not mapped');
  assert.equal(showTypeFor('Jimmy', 'Drama'), 'play');
  assert.equal(showTypeFor('Father Christmas', "Christmas Shows; Children's Show"), 'play');
  assert.equal(showTypeFor('Death Note The Musical', null), 'musical');
  assert.equal(showTypeFor('The Musical Comedy Murders of 1940', undefined), 'play');
  assert.equal(showTypeFor('X', 'Non-musical drama'), 'play');
  assert.equal(showTypeFor('X', 'Non musical drama'), 'play');
  const { knownShowType } = require('./title-says-musical.js');
  assert.equal(knownShowType('Broom Play', undefined), null, 'no signal: leave the type empty');
  assert.equal(knownShowType('Broom Play', 'Drama'), 'play');
  assert.equal(knownShowType('Copperfield! The New Musical', undefined), 'musical');
  assert.equal(knownShowType('X', 'Opera'), null);
  assert.equal(knownShowType('X', 'Dance'), null);
  assert.equal(knownShowType('X', "Children's Show"), null);
  assert.equal(knownShowType('X', 'Theatre'), null, 'a bare Theatre category is not a play signal');
  assert.equal(knownShowType('Swan Lake', 'Dance; Theatre'), null);
  assert.equal(knownShowType('X', 'Opera; Theatre'), null);
  assert.equal(knownShowType('X', 'Drama; Plays/Drama'), 'play');
  assert.equal(knownShowType('X', 'Musicals'), 'musical');
});

// BRO-7146: "Revival" says a show is a revival, not whether it is a play.
import { createRequire as _cr } from 'node:module';
import { test as _t } from 'node:test';
import _assert from 'node:assert/strict';
_t('knownShowType: a "Revival" label alone leaves the type unknown, and a later "Musicals" label still wins', () => {
  const { knownShowType: k } = _cr(import.meta.url)('./title-says-musical.js');
  _assert.equal(k('Bluebirds', 'Revival'), null);
  _assert.equal(k('Bluebirds', 'Drama'), 'play');
  _assert.equal(k('Bluebirds', 'Musicals'), 'musical');
});

// BRO-9025: TodayTix listed new musicals under "Plays"; discovery now checks
// the show's own description. Real synopses from shows.json.
test('descriptionSaysMusical: producer copy that names the show a musical', () => {
  for (const d of [
    'The Conversation in New York City follows one unique path toward love in one unflinching musical portrait that is not to be missed.',
    'A heartwarming Christmas musical about community, kindness, and hope.',
    'Billy Bishop Goes to War is a Canadian musical, written by John MacLachlan Gray.',
    'NERO is a thrilling new musical that reimagines one of history’s most notorious emperors.',
    'An interactive musical parody with celebrity impersonators.',
    'A funny, heartfelt hip-hop musical about identity, family, and culture.',
    'Label•less is a new musical experience that gives voice to ...',
    'A new musical.',
  ]) assert.equal(descriptionSaysMusical(d), true, d);
});

test('descriptionSaysMusical: adjective uses and plays with music stay out', () => {
  for (const d of [
    'Sister Rosetta Tharpe, the godmother of rock and roll, and her musical partnership with Marie Knight.',
    'A purveyor of humour and musical prowess, who could lay claim to ...',
    'The ensemble features a cast performing elaborate musical numbers and dance routines.',
    'Frederick sets him a fiendishly difficult musical theme to improvise upon.',
    'A fun-filled, magical, musical quest for all the family.',
    'This Tony-winning imaginative and musical play, based on the best-selling novel.',
    'A play with music about two sisters.',
    'This rich musical culture crossed the Atlantic.',
    // Reviewer probes: negations and other shows named in a play's copy.
    'This is not a musical.',
    'Unlike a typical musical, this play is a drama.',
    'From the creators of the hit musical, a new drama about Salieri.',
    'Inspired by the Broadway musical, a new play.',
    '',
    null,
  ]) assert.equal(descriptionSaysMusical(d), false, String(d));
});

test('discovery uses musical descriptions despite the TodayTix Plays category', () => {
  const { detectDiscoveryType } = require('./discovery-show-type');
  assert.equal(detectDiscoveryType({
    title: 'The Conversation', todayTixCategory: 'Plays',
    description: 'One unflinching musical portrait of a relationship.',
  }).detectedType, 'musical');
  assert.equal(detectDiscoveryType({
    title: 'A Drama', todayTixCategory: 'Plays',
    description: 'A play with music about two sisters.',
  }).detectedType, 'play');
});
