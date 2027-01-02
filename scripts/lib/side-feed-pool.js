'use strict';
/**
 * BRO-10444: a side feed that is mostly about something else (NYT's Music feed: concerts, albums, news) may only file
 * an item to a production of the feed's types (item.showTypes) whose house the headline, standfirst or address names. Type alone
 * let "Tosca at the Salzburg Festival" and a new Tosca recording file to the Met's Tosca.
 */
const fold = (s) => `-${String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-`;
// How a headline or slug writes a house, when it is not the stored venue name itself.
const HOUSE_NAMES = {
  'Metropolitan Opera House': ['metropolitan opera', 'metropolitan operas', 'met opera', 'met operas', 'the met'], // "the Met's", "at the Met"
  'Royal Opera House': ['royal opera'],
  'London Coliseum': ['english national opera', 'london coliseum'],
  'BAM Harvey Theater': ['bam'],
  'La MaMa, Ellen Stewart Theatre': ['la mama'],
  'NYU Skirball': ['skirball'],
  'The Space at Irondale': ['irondale'],
  HERE: ['here arts center'], // never the bare word "here"
};
// The Metropolitan Museum stages its own concerts: "the Met Museum" is not the opera house.
const MUSEUM_RE = /-(?:the-)?met-(?:museum|cloisters)(?=-)/g;
function namesShowHouse(item, show) {
  let path = '';
  try { path = new URL(item.url).pathname; } catch { /* no address: the headline alone */ }
  const text = `${fold(item.headline)}${fold(item.description)}${fold(path)}`.replace(MUSEUM_RE, '');
  // "Constitution Hall, Washington, DC" is written as its first part.
  const names = HOUSE_NAMES[show.venue] || (show.venue ? [show.venue.split(',')[0]] : []);
  return names.some((n) => text.includes(fold(n)));
}
/** The shows an item can be about: all of them, unless its feed carries showTypes. */
function showsForItem(shows, item) {
  if (!item || !item.showTypes) return shows;
  return (shows || []).filter((s) => item.showTypes.includes(s.type) && namesShowHouse(item, s));
}
module.exports = { showsForItem };
