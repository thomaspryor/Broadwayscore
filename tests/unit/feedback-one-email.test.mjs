import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

// BRO-10023: the owner got two emails about reader report #1254 and neither
// fixed it; then it was closed and he heard nothing. The rule this pins: every
// reader report ends in exactly ONE owner email, sent when it closes, by one
// script, whatever labels or close reason it ended with.
const require = createRequire(import.meta.url);
const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const { selectIssuesNeedingDraft } = require('../../scripts/draft-fixed-replies.js');
const { entryNeedsOwnDraft } = require('../../scripts/lib/fixed-followup.js');
const { workerClosesIt } = require('../../scripts/verify-feedback-requests-live.js');
const { selectParkedIssues } = require('../../scripts/lib/parked-feedback.js');

const now = Date.parse('2027-01-10T12:00:00Z');
const EXTRA = [[], ['needs-review'], ['auto-dispatched'], ['carded'], ['auto-fixed'], ['auto-fixed', 'needs-manual-review'], ['not-a-bug'], ['duplicate'], ['wontfix'], ['invalid'], ['needs-manual-review', 'carded']];
const reports = [];
for (const base of ['bug-diagnosis', 'feedback-digest']) {
  for (const extra of EXTRA) {
    for (const reason of ['completed', 'not_planned', 'duplicate', null]) {
      reports.push({
        number: reports.length + 1, title: 'Content request needs review: x', state: 'closed', state_reason: reason,
        created_at: '2027-01-09T10:00:00Z', closed_at: '2027-01-10T10:00:00Z', labels: [base, ...extra].map((name) => ({ name })),
      });
    }
  }
}

describe('one owner email per reader report', () => {
  it('every way a report can close is picked up by the outcome email', () => {
    const picked = new Set(selectIssuesNeedingDraft(reports, '2026-11-17', now).map((i) => i.number));
    const missed = reports.filter((r) => !picked.has(r.number)).map((r) => `${r.labels.map((l) => l.name)}/${r.state_reason}`);
    assert.deepEqual(missed, []);
  });
  it('once emailed (reply-drafted) it is never picked again', () => {
    const done = reports.map((r) => ({ ...r, labels: [...r.labels, { name: 'reply-drafted' }] }));
    assert.deepEqual(selectIssuesNeedingDraft(done, '2026-11-17', now), []);
  });
  it('the live-check does not draft a second reply for a report that has an issue', () => {
    assert.equal(entryNeedsOwnDraft({ issueNumber: 1254, satisfiedAt: '2027-01-10T10:00:00Z' }), false);
    assert.equal(entryNeedsOwnDraft({ issueNumber: null, satisfiedAt: '2027-01-10T10:00:00Z' }), true);
  });
  it('while open, every report without a worker card gets one', () => {
    const open = reports.map((r) => ({ ...r, state: 'open' }));
    const got = new Set(selectParkedIssues(open, now).map((i) => i.number));
    const names = (r) => r.labels.map((l) => l.name);
    // auto-dispatched requests are followed by verify-feedback-requests-live.js,
    // which adds needs-review when they stall.
    const missed = open.filter((r) => !got.has(r.number) && !names(r).includes('carded') && !(names(r).includes('feedback-digest') && !names(r).includes('needs-review')));
    assert.deepEqual(missed.map(names), []);
  });
  it('a request with one part done by a workflow and one part for a worker stays open for the worker', () => {
    assert.match(read('.github/workflows/process-feedback.yml'), /dispatchable\.length < contentActions\.length \? \['needs-review'\]/);
    assert.equal(workerClosesIt({ labels: [{ name: 'auto-dispatched' }, { name: 'needs-review' }] }), true);
    assert.equal(workerClosesIt({ labels: [{ name: 'feedback-digest' }, { name: 'auto-dispatched' }] }), false);
  });
  it('a report is marked emailed only after everything that can fail before the send', () => {
    const src = read('scripts/draft-fixed-replies.js');
    const claim = src.indexOf('await markReplyDrafted(');
    assert.ok(claim > src.lastIndexOf('await createGmailDraft(') && claim < src.indexOf('await sendOwnerThreadEmail('));
  });
});

describe('nothing else in the chain emails the owner about a report', () => {
  const chain = ['auto-fix-feedback-bug.js', 'execute-approved-fix.js', 'generate-remediation-plan.js', 'file-feedback-card.js', 'card-parked-feedback.js', 'lib/feedback-card-filer.js', 'lib/plan-refusal-escalation.js'];
  for (const f of chain) {
    it(`${f} has no send path`, () => {
      const code = read(`scripts/${f}`).replace(/^\s*(?:\*|\/\/|\/\*).*$/gm, '');
      assert.doesNotMatch(code, /api\.resend\.com|RESEND_API_KEY|sendOwnerThreadEmail|sendEmail\(|createGmailDraft|resend\.emails/);
    });
  }
  it('the auto-fix and approved-fix jobs give no working step the mail key', () => {
    for (const wf of ['auto-fix-feedback-bug.yml', 'execute-approved-fix.yml']) {
      for (const step of read(`.github/workflows/${wf}`).split(/\n {6}- name: /).slice(1)) {
        if (/uses: \.\/\.github\/actions\/notify-failure/.test(step)) continue;
        assert.doesNotMatch(step, /RESEND_API_KEY|GMAIL_REFRESH_TOKEN/, `${wf}: ${step.split('\n')[0]}`);
      }
    }
  });
  it('a report that becomes an issue gets no "thanks, looking into it" draft', () => {
    assert.match(read('scripts/process-feedback.js'), /const routed = bugDiagnoses\.find\([^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*if \(routed\) continue;/);
  });
});
