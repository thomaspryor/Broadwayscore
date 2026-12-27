'use strict';
/**
 * BRO-9733: "no results yet" must not be remembered for a show inside its press-night window.
 *
 * The 24h SERP cache stores empty answers for emptyAuthoritative callers (routine gather-reviews, audit-show-review-gap,
 * collect-review-texts, ...). For a show whose reviews are about to drop, a cached empty written before Google indexed a
 * review would be served for up to a day. emptyAuthoritative:false callers (the poller, opening-night gathers) were
 * already exempt (BRO-5914); this closes the same hole for every other caller, keyed on the show the spend is tagged
 * with. The empty is still accepted as this call's answer (no extra Bright Data/ScrapingBee spend); it is only not
 * written to, or served from, the 24h cache. Off switch: SERP_PRESS_WINDOW_EMPTY_GUARD_DISABLED=1.
 */
const path = require('path');
const fs = require('fs');
const { pressNightPurposeForShow } = require('./spend-purpose');
const { isInOpeningWindow } = require('./opening-window-backoff');

let _shows = null;
function _loadShows() {
  if (_shows) return _shows;
  _shows = new Map();
  try {
    const local = path.join(__dirname, '..', '..', 'data', 'shows.json');
    // A worktree may lack data/: fall back to the canonical checkout, as url-discovery.js does for the outlet registry.
    const p = process.env.SERP_PRESS_WINDOW_SHOWS_PATH
      || (process.env.SHOWS_JSON_PATH && require('./shows-json-path').showsJsonPath()) // test fixtures (BRO-8107)
      || (fs.existsSync(local) ? local : path.join(require('./repo-root').MAIN_REPO_ROOT, 'data', 'shows.json'));
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const s of Array.isArray(raw) ? raw : raw.shows || []) if (s && s.id) _shows.set(s.id, s);
  } catch (e) {
    // Fail loud: without shows the opening-week guard is off and empties can be cached for 24h.
    console.warn(`  ⚠️ press-window empty guard: shows.json unreadable (${e.code || e.message}); guard off this run (BRO-9733)`);
  }
  return _shows;
}

/**
 * Pure given `show`: is this show where reviews may be appearing now? Its press-night window, or the wider opening
 * window (opening day minus 1 to plus 3: Talkin' Broadway can publish a day early, second-wave reviews land days
 * later). A show with no stored opening date never counts, so routine caching of undated shows is unchanged.
 */
function showInPressWindow(show, nowMs = Date.now()) {
  if (process.env.SERP_PRESS_WINDOW_EMPTY_GUARD_DISABLED === '1') return false;
  if (!show || !show.openingDate) return false;
  return pressNightPurposeForShow(show, nowMs) !== '' || isInOpeningWindow(show, new Date(nowMs));
}

/** Same, by show id (the spend-tagged show). Unknown id or no id: false (behaviour unchanged). */
function showIdInPressWindow(showId, nowMs = Date.now()) {
  if (!showId) return false;
  return showInPressWindow(_loadShows().get(showId), nowMs);
}

function _resetForTests() { _shows = null; }

module.exports = { showInPressWindow, showIdInPressWindow, _resetForTests };
