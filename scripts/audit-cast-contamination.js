#!/usr/bin/env node
const audit = require('./lib/cast-contamination-audit');
if (require.main === module) audit.main();
module.exports = audit;
