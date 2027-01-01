// LIVE-DATA-LANE: holds the live awards file to the list of real Pulitzer results.
/**
 * Every Pulitzer credit in data/awards.json names a play that really won or was a finalist that year
 * (BRO-10430). Stereophonic was called a 2024 finalist, and a check of all 75 credits found seven more wrong.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (f) => JSON.parse(readFileSync(new URL(`../../data/${f}`, import.meta.url), 'utf8'));
const { years } = read('pulitzer-drama.json');
const { shows } = read('awards.json');
const key = (s) => s.toLowerCase().normalize('NFD').replace(/[^a-z0-9]/g, '');
const fromId = (id) => key(id.replace(/-(?:off-broadway-|west-end-|off-west-end-|regional-)?\d{4}$/, ''));

// "doubt-2005" is Doubt: A Parable. "broadway-1987" is not Broadway Bound, so only a subtitle may be missing.
const names = (play, id) => {
  const b = fromId(id);
  return b === key(play) || b === key(play.split(/[:(]/)[0]) || (b.startsWith('angelsinamerica') && key(play).startsWith('angelsinamerica'));
};

export function wrongPulitzerCredits(rows, table) {
  const wrong = [];
  for (const [id, row] of Object.entries(rows)) {
    if (row.pulitzerFinalist) wrong.push(`${id}: uses the old pulitzerFinalist field, which the Award Score counts a second time`);
    const p = row.pulitzer;
    if (!p) continue;
    const year = table[p.year];
    const plays = p.wins?.length ? [year?.winner] : year?.finalists ?? [];
    if (!plays.some((play) => play && names(play, id))) wrong.push(`${id}: not a ${p.year} Pulitzer ${p.wins?.length ? 'winner' : 'finalist'}`);
  }
  return wrong;
}

test('every Pulitzer credit is a real one', () => {
  assert.deepEqual(wrongPulitzerCredits(shows, years), []);
});

test('the mistakes this check was written for are caught', () => {
  const bad = {
    'stereophonic-2024': { pulitzerFinalist: { year: 2024 } },
    'the-last-night-of-ballyhoo-1997': { pulitzer: { wins: ['Drama'], finalist: [], year: 1997 } },
    'broadway-1987': { pulitzer: { wins: [], finalist: ['Drama'], year: 1987 } },
    'seven-guitars-1996': { pulitzer: { wins: [], finalist: ['Drama'], year: 1996 } },
  };
  assert.equal(wrongPulitzerCredits(bad, years).length, 4);
});
