'use strict';

const { splitSurge } = require('./surge-drain');

// Keep each unattended sweep bounded while allowing a backlog to drain.
function selectMisattributionClears(files, forceBulk) {
  return splitSurge(files, 25, forceBulk);
}

module.exports = { selectMisattributionClears };
