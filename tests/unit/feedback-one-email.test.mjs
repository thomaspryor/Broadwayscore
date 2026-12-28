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
const { workPath } = require('../../scripts/lib/feedback-needs-work.js');
    const { shouldSendThankYouNow } = require('../../scripts/lib/feedback-thank-you-gate.js');
    for (const needsWork of [true, false]) {
      const item = { category: 'Feature Request', needsWork, nothingToDo: needsWork ? null : 'praise' };
      assert.equal(shouldSendThankYouNow(item), workPath(item) === 'none');
    }
    // Wiring: the script collects replies only past that gate.
    assert.match(read('scripts/process-feedback.js'), /if \(!shouldSendThankYouNow\(cat\)\) continue;[\s\S]{0,120}pendingReplies\.push/);
    assert.equal(read('scripts/process-feedback.js').match(/pendingReplies\.push/g).length, 1);
  });
});

// The owner, 2026-12-27: #1254 asked for one UK tour, that tour was added, and a
// rule kept every other UK tour off the site. A report ends when the same fault
// has been looked for elsewhere and its cause fixed, and his email says so.
describe('no reader report ends without a wider check', () => {
  const WC = require('../../scripts/lib/wider-check.js');
  const { buildEscalationCard } = require('../../scripts/lib/plan-refusal-escalation.js');
  const { cardOptsFromIssue, mayStartNow } = require('../../scripts/lib/feedback-card-filer.js');
  const { buildFixedFollowupEmail, outcomeNote } = require('../../scripts/lib/fixed-followup.js');
  const { reopenForWiderCheck } = require('../../scripts/draft-fixed-replies.js');
  const say = (body, more = {}) => ({ body, author_association: 'OWNER', user: { login: 'x', type: 'User' }, ...more });
  const CHECK = 'WIDER-CHECK: Searched every UK tour since 2023; 44 others were missing and all 44 are now added.';
  const CAUSE = 'CAUSE-FIXED: The weekly UK search skipped anything called a tour; it now keeps them, with a test.';

  it('replays #1254: a fix note alone does not count, both lines do', () => {
    assert.equal(WC.widerCheckFrom([say('Fixed: the Hamilton UK tour is on the site.')]).ok, false);
    assert.equal(WC.widerCheckFrom([say(CHECK)]).ok, false);
    assert.equal(WC.widerCheckFrom([say(CHECK), say(CAUSE)]).ok, false, 'two rounds do not pair up');
    assert.equal(WC.widerCheckFrom([say(`${CHECK}\n${CAUSE}`, { created_at: '2027-01-01T00:00:00Z' })], '2027-03-01T00:00:00Z').ok, false, 'an old round');
    assert.equal(WC.widerCheckFrom([say(`Fixed.\n\n${CHECK}\n**CAUSE-FIXED**: ${CAUSE.slice(13)}`)]).ok, true);
  });
  it('the pasted instructions, a bare "none", a missing count, a bot or a stranger do not count', () => {
    for (const c of [say(WC.HOW_TO), say(WC.REOPEN_COMMENT), say(`WIDER-CHECK: none\n${CAUSE}`),
      say(`WIDER-CHECK: I looked at every other show since 2023 and they all seem fine to me\n${CAUSE}`),
      say(`${CHECK}\n${CAUSE}`, { user: { login: 'github-actions[bot]', type: 'Bot' } }),
      say(`${CHECK}\n${CAUSE}`, { author_association: 'NONE' })]) assert.equal(WC.widerCheckFrom([c]).ok, false, c.body);
  });
  it('is not asked for when nothing was wrong', () => {
    assert.equal(WC.needsWiderCheck({ labels: [] }, 'fixed'), true);
    assert.equal(WC.needsWiderCheck({ labels: [] }, 'unchanged'), true);
    assert.equal(WC.needsWiderCheck({ labels: [] }, 'already'), false);
    assert.equal(WC.needsWiderCheck({ labels: [{ name: 'not-a-bug' }] }, 'unchanged'), false);
    assert.equal(WC.needsWiderCheck({ labels: [], state_reason: 'duplicate' }, 'unchanged'), false);
  });
  it('the worker card asks for it and cannot be finished without it', () => {
    const card = buildEscalationCard({ issueNumber: 7, contentRequest: true, diagnosis: { summary: 'x' } });
    assert.match(card.notes, /WIDER-CHECK:/);
    assert.match(card.notes, /CAUSE-FIXED:/);
    assert.match(card.notes, /--report-closed=7/);
  });
  it('a report closed without it is reopened once, labelled first, and gets a card that starts now', async () => {
    const calls = [];
    await reopenForWiderCheck({ number: 7, labels: [{ name: 'feedback-digest' }, { name: 'carded' }] }, 't', async (m, p, b) => { calls.push([m, p, b]); });
    // One request, so the once-only label can never sit on a report that stayed closed.
    assert.deepEqual(calls[0], ['PATCH', '/issues/7', { state: 'open', labels: ['feedback-digest', WC.NEEDED_LABEL, 'needs-review'] }]);
    const issue = { number: 7, state: 'open', title: 'x', body: '', created_at: '2027-01-01T00:00:00Z', labels: ['feedback-digest', WC.NEEDED_LABEL, 'needs-review'].map((name) => ({ name })) };
    assert.equal(selectParkedIssues([issue], now).length, 1);
    assert.equal(mayStartNow(issue, { now }), true);
    assert.match(buildEscalationCard(cardOptsFromIssue(issue)).notes, /closed once already/);
    const src = read('scripts/draft-fixed-replies.js');
    assert.ok(src.indexOf('await reopenForWiderCheck(') < src.indexOf('await createGmailDraft('));
  });
  it("the owner's email says what the check found, or that nobody did one; the reader's note never carries it", () => {
    const base = { issueNumber: 7, reader: {}, live: true, reply: { subject: '', text: '' } };
    const done = buildFixedFollowupEmail({ ...base, wider: WC.widerCheckFrom([say(`${CHECK}\n${CAUSE}`)]) });
    for (const t of [done.text, done.html]) assert.match(t, /Same problem elsewhere: Searched every UK tour/);
    assert.match(buildFixedFollowupEmail({ ...base, wider: WC.widerCheckFrom([]) }).text, /nobody recorded a check/);
    assert.doesNotMatch(buildFixedFollowupEmail({ ...base, wider: null }).text, /elsewhere/);
    // Second round: the comment with only the two lines must not hide what was fixed.
    const note = outcomeNote(WC.withoutWiderCheckLines([say('Fixed it in abc.'), say(`${CHECK}\n${CAUSE}`)]), null);
    assert.equal(note, 'Fixed it in abc.');
  });
  it('is sent back once and only when the check is missing; the run that sends it back emails nothing', () => {
    const missing = WC.widerCheckFrom([]);
    assert.equal(WC.shouldReopen({ labels: [] }, 'fixed', '', missing), true);
    assert.equal(WC.shouldReopen({ labels: [{ name: 'wontfix' }] }, 'unchanged', '', missing), true);
    assert.equal(WC.shouldReopen({ labels: [{ name: 'duplicate' }], state_reason: 'not_planned' }, 'unchanged', '', missing), false);
    assert.equal(WC.shouldReopen({ labels: [{ name: WC.NEEDED_LABEL }] }, 'fixed', '', missing), false);
    assert.equal(WC.shouldReopen({ labels: [] }, 'fixed', '', { ok: true }), false);
    assert.match(read('scripts/draft-fixed-replies.js'), /WC\.shouldReopen\([^\n]*\n[^\n]*\n\s*if \(!dryRun\) await reopenForWiderCheck\(issue, token\);\n\s*continue;/);
  });
  it('a card already open for the report is told about the check', () => {
    const { fileFeedbackCard } = require('../../scripts/lib/plan-refusal-escalation.js');
    const calls = [];
    const run = (a) => { calls.push(a); return a[0] === 'find' ? JSON.stringify({ identifier: 'BRO-1', title: 'Feedback #7: x' }) : ''; };
    fileFeedbackCard({ issueNumber: 7, diagnosis: {}, widerCheckOnly: true }, { run });
    assert.equal(calls[1][0], 'update');
    assert.match(calls[1][3], /WIDER-CHECK:/);
    calls.length = 0;
    fileFeedbackCard({ issueNumber: 7, diagnosis: {} }, { run });
    assert.equal(calls.length, 1);
  });
  it('the card check and the email make the same decision', () => {
    const { reportWiderCheck } = require('../../scripts/check-review-item-resolved.js');
    const closed = (more = {}) => ({ state: 'closed', state_reason: 'completed', closed_at: null, labels: [], ...more });
    assert.equal(reportWiderCheck(closed(), [say('Fixed.')]).ok, false);
    assert.equal(reportWiderCheck(closed(), [say(`Fixed.\n${CHECK}\n${CAUSE}`)]).ok, true);
    assert.equal(reportWiderCheck(closed({ state_reason: 'not_planned', labels: [{ name: 'not-a-bug' }] }), [say('The score is right.')]).ok, true);
    assert.equal(reportWiderCheck(closed(), null).ok, false);
  });
});
