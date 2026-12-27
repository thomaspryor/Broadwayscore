'use strict';
/** BRO-9809: writes the snapshot. Apart from snapshot.js, which next.config.js loads and which only reads. */
const fs = require('fs');
const path = require('path');
const { REPO_ROOT, SNAPSHOT_FILE, VERSION, hashInputs } = require('./snapshot');

function writeSnapshot({ inputs, values }, { root = REPO_ROOT, env = process.env } = {}) {
  const out = path.join(root, SNAPSHOT_FILE);
  const snapshot = { version: VERSION, inputsHash: hashInputs(inputs, { root, env }), inputs, values };
  fs.writeFileSync(`${out}.${process.pid}.tmp`, JSON.stringify(snapshot));
  fs.renameSync(`${out}.${process.pid}.tmp`, out);
  return snapshot;
}

module.exports = { writeSnapshot };
