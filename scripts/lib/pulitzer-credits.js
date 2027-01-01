'use strict';
/**
 * Holds every stored Pulitzer credit to the real list, data/precursors/pulitzer.json (BRO-10430).
 * The enricher only ever added credits, so eight false ones (Stereophonic, The Dresser, As Is...) stayed for good.
 */
// "and" is dropped too: a title's "&" can be "and" in our id, or missing.
const key = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/\band\b/g, '').replace(/[^a-z0-9]/g, '');
const fromId = (id) => key(id.replace(/-(?:off-broadway-|west-end-|off-west-end-|regional-)?\d{4}$/, ''));

/** "doubt-2005" is Doubt: A Parable. "broadway-1987" is not Broadway Bound, so only a subtitle may be missing. */
function namesPlay(play, id, title) {
  return samePlay(play, fromId(id)) || Boolean(title && samePlay(play, key(title)));
}

function samePlay(play, base) {
  return base === key(play) || base === key(play.split(/: | \((?=.*\)$)/)[0])
    || (base.startsWith('angelsinamerica') && key(play).startsWith('angelsinamerica'));
}

/** What the show's credit should be by the list: 'win', 'finalist' or null. Undefined for a year the list does not cover. */
function realCredit(id, year, table, title) {
  if (typeof year !== 'number') return null;
  const row = table.find((e) => e.year === year);
  if (!row) return undefined;
  if (row.winner && namesPlay(row.winner, id, title)) return 'win';
  return (row.finalists || []).some((f) => namesPlay(f, id, title)) ? 'finalist' : null;
}

/** What is stored: 'win', 'finalist', or a mix that the Award Score would misread. */
function storedCredit(p) {
  const win = (p.wins || []).includes('Drama');
  const finalist = (p.finalist || []).includes('Drama');
  return win === finalist ? (win ? 'win and a finalist at once' : 'blank credit') : (win ? 'win' : 'finalist');
}

/** titleOf gives our title for a show id: some ids carry a theater's name or differ from the title. */
function wrongPulitzerCredits(shows, table, titleOf = () => null) {
  const wrong = [];
  for (const [id, row] of Object.entries(shows)) {
    if (row.pulitzerFinalist) wrong.push(`${id}: uses the old pulitzerFinalist field, which the Award Score counts a second time`);
    const p = row.pulitzer;
    if (!p) continue;
    const has = storedCredit(p);
    const real = realCredit(id, p.year, table, titleOf(id));
    if (real !== undefined && real !== has) wrong.push(`${id}: stored as a ${p.year} ${has}, the list says ${real || 'neither'}`);
  }
  return wrong;
}

/** Drops credits the list does not have and turns a false win into the finalist spot it was. Returns what changed. */
function settlePulitzerCredits(shows, table, titleOf = () => null) {
  const wrong = wrongPulitzerCredits(shows, table, titleOf);
  for (const [id, row] of Object.entries(shows)) {
    delete row.pulitzerFinalist;
    const p = row.pulitzer;
    if (!p) continue;
    const real = realCredit(id, p.year, table, titleOf(id));
    if (real === undefined) continue;
    if (!real) delete row.pulitzer;
    else if (real !== storedCredit(p)) {
      row.pulitzer = { wins: real === 'win' ? ['Drama'] : [], finalist: real === 'win' ? [] : ['Drama'], year: p.year };
    }
  }
  return wrong;
}

module.exports = { wrongPulitzerCredits, settlePulitzerCredits };
