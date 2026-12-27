import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildProposalEmail } = require('./feedback-proposal.js');
const { buildOwnerPayload } = require('./owner-email-thread.js');

test('a proposal carries one plan approval through the threaded email', () => {
  // The December 15 Galileo plan used separate closing date and source edits.
  const plan = {
    summary: 'Update the closing information',
    steps: ['Set closingDate on galileo-2026 to 2027-01-10', 'Add a closingDateSource'],
    riskLevel: 'Low',
  };
  const { html, text } = buildProposalEmail({
    issueNumber: 1248, reader: {}, plan, approveUrl: 'https://example.test/approve',
    scan: { ran: false }, reply: {},
  });
  const payload = buildOwnerPayload({ issueNumber: 1248, subject: 'Proposal', html, text, root: true, env: { OWNER_EMAIL: 'owner@example.test' } });
  assert.equal((payload.html.match(/>Approve fix<\/a>/g) || []).length, 1);
  for (const step of plan.steps) assert.equal(payload.html.split(step).length - 1, 1);
  assert.match(payload.text, /2\. Same as the fix above\./);
  assert.equal(payload.headers['Message-ID'], '<bsc-feedback-1248@broadwayscorecard.com>');
});
