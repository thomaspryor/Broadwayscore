/**
 * One page filed under several productions of a title: which production does it belong to? Used by
 * cleanup-dedup-comprehensive.js, which hides the other copies. BRO-10036.
 */
const { isTiedToRun } = require('./run-tied-clear');
const { firstPathYearExcludingTitle } = require('./show-title-years');

const year = (d) => (d ? parseInt(String(d).substring(0, 4), 10) : null);

function ownerScore({ data, file }, dates, normUrl) {
  let score = 0;
  if (isTiedToRun(data)) score += 1000; // its text or address names this run; years are only a guess
  const inDate = String(data.publishDate || '').match(/\b(19|20)\d{2}\b/);
  const inUrl = firstPathYearExcludingTitle(normUrl, dates); // "/1984/" can be the title
  const written = (inDate && +inDate[0]) || inUrl || null;
  const opened = year(dates.openingDate) || year(dates.previewsDate);
  if (written && opened) {
    const off = Math.abs(written - opened);
    score += off === 0 ? 100 : off === 1 ? 50 : off === 2 ? 20 : -50;
  }
  if (data.fullText && data.fullText.length > 100) score += 10;
  const critic = String(file).replace(/\.json$/, '').split('--')[1];
  if (critic && critic !== 'unknown') score += 5;
  return score;
}

/** @returns {{showId: string|null, score: number}} the first best-scoring show among the copies */
function pickOwner(entries, showDates, normUrl) {
  let best = { showId: null, score: -1 };
  for (const entry of entries) {
    const dates = showDates[entry.showId];
    if (!dates) continue;
    const score = ownerScore(entry, dates, normUrl);
    if (score > best.score) best = { showId: entry.showId, score };
  }
  return best;
}

module.exports = { pickOwner };
