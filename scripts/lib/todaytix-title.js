'use strict';
const { RUN_WINDOW_SUFFIX_RE } = require('./show-title-normalize');

// TodayTix appends booking windows to listing titles. Keep a standalone
// parenthetical intact so a label can never erase the whole title.
function todayTixTitle(title) {
  const trimmed = title.trim();
  const withoutWindow = trimmed.replace(RUN_WINDOW_SUFFIX_RE, '').trim();
  const withoutSeason = withoutWindow.replace(/\s*\(\s*(?:spring|summer|fall|autumn|winter)\s*\)\s*$/i, '').trim();
  return withoutSeason || trimmed;
}
module.exports = { todayTixTitle };
