#!/usr/bin/env node
// BRO-8927: acceptance check. The held "reviews are in" push (BRO-8914 holds it until the live feed
// has the score) must go out right after the production deploy, not at the next hourly run.
// Exit 0 once vercel-deploy.yml runs scripts/dispatch-reviews-in-push.js after the step that
// confirms the prod deploy; exit 1 until then. Read-only. Not a unit test on purpose: it is the
// card's check and fails until the work lands, so it must not sit in a blocking suite.
'use strict';
const fs = require('fs');
const path = require('path');

const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'vercel-deploy.yml'), 'utf8');
const push = wf.indexOf('dispatch-reviews-in-push.js');
const deployed = Math.max(wf.lastIndexOf('check-prod-deploy.js'), wf.lastIndexOf('vercel deploy'), wf.lastIndexOf('vercel --prod'));
const problems = [];
if (push === -1) problems.push('vercel-deploy.yml never runs scripts/dispatch-reviews-in-push.js');
else if (deployed === -1 || push < deployed) problems.push('the push step must come after the step that confirms the prod deploy');
if (/send-opening-night-broadcast\.js/.test(wf)) problems.push('vercel-deploy.yml must not send the full broadcast');
if (problems.length) { console.log('FAIL: ' + problems.join('; ')); process.exit(1); }
console.log('OK: held reviews-in push runs after the prod deploy');
