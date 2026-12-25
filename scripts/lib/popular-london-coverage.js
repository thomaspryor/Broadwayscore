'use strict';
// BRO-9879: a London run that many diary readers logged must have a show page.
// The Bridge's Guys and Dolls (2023) had none because the West End listings skip
// some houses, and nothing compared the diary catalogue with shows.json.
const DAY = 864e5;
const time = d => (d ? Date.parse(d) : NaN);

function titleKey(title) {
  return String(title || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/&/g, 'and').replace(/\b(the|a|musical)\b/g, '').replace(/[^a-z0-9]/g, '');
}

// Diary titles carry extra words ("Cinderella (Andrew Lloyd Webber)", "Stephen Sondheim's
// Old Friends"), so one title inside the other counts, as does the part before a subtitle.
function sameTitle(a, b) {
  const [x, y] = [titleKey(a), titleKey(b)];
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length < y.length ? [x, y] : [y, x];
  if (short.length >= 5 && long.includes(short)) return true;
  const head = t => titleKey(String(t).split(/[:!(—]/)[0]);
  return head(a).length >= 5 && head(a) === head(b);
}

// The diary date can be first preview or opening night, and either source can be off by
// weeks, so allow a margin. A page with no dates at all counts: it is a data gap, not a missing page.
function runCovers(show, openedAt) {
  const start = time(show.previewsStartDate || show.openingDate || show.closingDate);
  const end = time(show.closingDate);
  const o = time(openedAt);
  if (Number.isNaN(start)) return true;
  return o >= start - 200 * DAY && (Number.isNaN(end) || o <= end + 60 * DAY);
}

function popularLondonRunsWithoutPage(diaryShows, shows, { minRatings = 200, since = '2017-06', allow = {} } = {}) {
  const london = shows.filter(s => /west-end/.test(s.category || ''));
  return diaryShows
    .filter(d => d.city === 'London' && (d.audienceRatingsCount || 0) >= minRatings && d.openingDate >= since)
    .filter(d => !(d.id in allow))
    .filter(d => !london.some(s => sameTitle(s.title, d.title) && runCovers(s, d.openingDate)));
}

module.exports = { popularLondonRunsWithoutPage, sameTitle, runCovers };
