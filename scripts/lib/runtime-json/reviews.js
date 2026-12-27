'use strict';
// Stands in for data/reviews.json in the Node server build (BRO-9804, see index.js).
// Next's file tracing needs the path spelled out right here.
const fs = require('fs');
const path = require('path');

module.exports = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'runtime', 'reviews.min.json'), 'latin1'));
