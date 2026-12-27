#!/usr/bin/env node
'use strict';

const { graphql } = require('./lib/linear-client');
const { buildOpenIssuesQuery } = require('./lib/linear-dispatch');
const { checkMissingShowCards, listOpenBoard } = require('./lib/check-missing-show-cards');

checkMissingShowCards(() => listOpenBoard(graphql, buildOpenIssuesQuery())).then(code => { process.exitCode = code; }).catch(error => {
  console.error(`Could not check missing-show cards: ${error.message}`);
  process.exitCode = 1;
});
