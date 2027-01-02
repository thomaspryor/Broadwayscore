'use strict';
/**
 * BRO-10444: a side feed that is mostly about something else (NYT's Music feed: concerts, albums, news) may only file
 * an item to a production of the feed's types (item.showTypes) whose house the headline or address names. Type alone
 * let "Tosca at the Salzburg Festival" and a new Tosca recording file to the Met's Tosca.
 */
const fold = (s) => `-${String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-`;
// How a headline or slug writes a house, beyond its own name.
const HOUSE_NAMES = {
  'Metropolitan Opera House': ['metropolitan opera', 'met opera', 'at the met'],
  'Royal Opera House': ['royal opera'],
  'London Coliseum': ['english national opera', 'london coliseum'],
};
function namesShowHouse(item, show) {
  let path = '';
  try { path = new URL(item.url).pathname; } catch { /* no address: the headline alone */ }
  const text = `${fold(item.headline)}${fold(path)}`;
  const names = HOUSE_NAMES[show.venue] || (show.venue ? [show.venue] : []);
  return names.some((n) => text.includes(fold(n)));
}
/** The shows an item can be about: all of them, unless its feed carries showTypes. */
function showsForItem(shows, item) {
  if (!item || !item.showTypes) return shows;
  return (shows || []).filter((s) => item.showTypes.includes(s.type) && namesShowHouse(item, s));
}
module.exports = { showsForItem };
