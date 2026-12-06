// BRO-8416 follow-up: the owner tapped a good Approve link and was told it was "not valid".
// The Confirm POST that failed its confirm check fell through to the token check with no token and said
// "Link not valid". The failure must name the real cause, and the digest must not print the signed ref tag.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { cleanOwnerText, parseDecisionDescription } = require('../../scripts/lib/decision-card-parse.js');

test('POST answers "Not confirmed" before it ever checks the token', () => {
  const src = fs.readFileSync(path.join(root, 'src/app/api/owner-decision/route.ts'), 'utf8');
  const post = src.slice(src.indexOf('export async function POST'));
  const notConfirmed = post.indexOf("notice('Not confirmed'");
  const gateCall = post.indexOf('gate(req');
  assert.ok(notConfirmed > 0 && gateCall > 0, 'POST must contain both the Not confirmed notice and the gate call');
  assert.ok(notConfirmed < gateCall, 'a request that failed the Confirm check has no token, so gate() on it reports "Link not valid" for a good link');
  assert.doesNotMatch(post, /form \? String\(form\.get\('t'\)/, 'do not pass a null token into gate()');
});

test('the digest question never shows the signed (ref ...) tag', () => {
  const ref = '7533787ae8a9770c10b3126131a400a5';
  assert.equal(cleanOwnerText(`Does the change to the My Shows rating editor loading look right? (ref ${ref})`),
    'Does the change to the My Shows rating editor loading look right?');
  const parsed = parseDecisionDescription(`DECISION NEEDED: Does the change look right? (ref ${ref})\nWhy this is your call: it changes the site.\nOption A — Approve: ships / none\nOption B — Reject: nothing / waits\nMy recommendation: Approve because fine.\nDefault: nothing ships.`);
  assert.equal(parsed.question, 'Does the change look right?');
});
