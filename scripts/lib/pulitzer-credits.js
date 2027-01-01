'use strict';
/**
 * Holds every stored Pulitzer credit to the real list, data/precursors/pulitzer.json (BRO-10430).
 * The enricher only ever added credits, so eight false ones (Stereophonic, The Dresser, As Is...) stayed for good.
 */
const key = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
const fromId = (id) => key(id.replace(/-(?:off-broadway-|west-end-|off-west-end-|regional-)?\d{4}$/, ''));

/** "doubt-2005" is Doubt: A Parable. "broadway-1987" is not Broadway Bound, so only a subtitle may be missing. */
function namesPlay(play, id) {
  const base = fromId(id);
  return base === key(play) || base === key(play.split(/[:(]/)[0])
    || (base.startsWith('angelsinamerica') && key(play).startsWith('angelsinamerica'));
}

/** What the show's credit should be by the list: 'win', 'finalist' or null. Undefined when the list lacks that year. */
function realCredit(id, year, table) {
  const row = table.find((e) => e.year === year);
  if (!row) return undefined;
  if (row.winner && namesPlay(row.winner, id)) return 'win';
  return (row.finalists || []).some((f) => namesPlay(f, id)) ? 'finalist' : null;
}

function wrongPulitzerCredits(shows, table) {
  const wrong = [];
  for (const [id, row] of Object.entries(shows)) {
    if (row.pulitzerFinalist) wrong.push(`${id}: uses the old pulitzerFinalist field, which the Award Score counts a second time`);
    const p = row.pulitzer;
    if (!p) continue;
    const has = p.wins?.length ? 'win' : 'finalist';
    const real = realCredit(id, p.year, table);
    if (real !== undefined && real !== has) wrong.push(`${id}: stored as a ${p.year} ${has}, the list says ${real || 'neither'}`);
  }
  return wrong;
}

/** Drops credits the list does not have and turns a false win into the finalist spot it was. Returns what changed. */
function settlePulitzerCredits(shows, table) {
  const wrong = wrongPulitzerCredits(shows, table);
  for (const [id, row] of Object.entries(shows)) {
    delete row.pulitzerFinalist;
    const p = row.pulitzer;
    if (!p) continue;
    const real = realCredit(id, p.year, table);
    if (real === undefined) continue;
    if (!real) delete row.pulitzer;
    else if (real !== (p.wins?.length ? 'win' : 'finalist')) {
      row.pulitzer = { wins: real === 'win' ? ['Drama'] : [], finalist: real === 'win' ? [] : ['Drama'], year: p.year };
    }
  }
  return wrong;
}

module.exports = { wrongPulitzerCredits, settlePulitzerCredits };
