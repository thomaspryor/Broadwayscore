// BRO-7994: pins owner-steps-stop.mjs. The incident instruction blocks once; a recipe-rendered closing, a reply-only
// ask, the bypass and the kill switch allow; ordinary local Claude sessions are never judged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { stopHookDecision, main, blockBudget } from './owner-steps-stop.mjs';
const require = createRequire(import.meta.url);
const { render } = require('./owner-steps.js');

const ENV = { CLAUDE_CODE_REMOTE: 'true' };
const INCIDENT = "Shipped.\nStill running: nothing.\nYou need to: In the Google console, add both broadwayscorecard.com addresses as authorized JavaScript origins on the web client starting 1084460721483-0vvpc, then tell me when you've saved.\n\nACTION NEEDED FROM YOU — add the two addresses in Google's console";

test('the incident closing blocks with the recipe pointer', () => {
  const d = stopHookDecision({ lastMessage: INCIDENT, env: ENV });
  assert.equal(d.decision, 'block');
  assert.match(d.message, /google-js-origins/);
  assert.match(d.message, /direct link/);
});

test('a closing built from the recipe passes', () => {
  const msg = `Shipped.\nStill running: nothing.\n${render('google-js-origins')}\n\nACTION NEEDED FROM YOU — follow the steps above, then reply "done"`;
  assert.equal(stopHookDecision({ lastMessage: msg, env: ENV }).decision, 'allow');
});

test('reply-only, bypass, kill switch and local sessions allow', () => {
  assert.equal(stopHookDecision({ lastMessage: 'You need to: reply "yes" on the preview.', env: ENV }).decision, 'allow');
  assert.equal(stopHookDecision({ lastMessage: `${INCIDENT}\nNO-OWNER-STEPS: Google gives no direct page for this setting`, env: ENV }).decision, 'allow');
  assert.equal(stopHookDecision({ lastMessage: INCIDENT, env: { ...ENV, OWNER_STEPS_STOP_DISABLE: '1' } }).decision, 'allow');
  assert.equal(stopHookDecision({ lastMessage: INCIDENT, env: {} }).decision, 'allow');
});

test('main: nudges once per distinct owner block before the blocking date, then fails open', () => {
  const stdin = JSON.stringify({ last_assistant_message: INCIDENT, transcript_path: `/tmp/os-test-${process.pid}-${Date.now()}` });
  const now = new Date('2026-11-21T12:00:00Z');
  assert.equal(blockBudget(now), 1);
  assert.equal(blockBudget(new Date('2026-11-28T00:00:00Z')), 2);
  const err = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.equal(main(['--stop-hook'], { env: ENV, now, stdin }), 2);
    assert.equal(main(['--stop-hook'], { env: ENV, now, stdin }), 0);
  } finally { process.stderr.write = err; }
});

test('main: rewriting the owner block does not reset the budget forever (per-session cap)', async () => {
  const { SESSION_BUDGET } = await import('./owner-steps-stop.mjs');
  const tp = `/tmp/os-cap-${process.pid}-${Date.now()}`;
  const now = new Date('2026-11-21T12:00:00Z');
  const err = process.stderr.write;
  process.stderr.write = () => true;
  let blocks = 0;
  try {
    for (let i = 0; i < SESSION_BUDGET + 3; i++) {
      const msg = INCIDENT.replace('then tell me', `then (try ${i}) tell me`);
      if (main(['--stop-hook'], { env: ENV, now, stdin: JSON.stringify({ last_assistant_message: msg, transcript_path: tp }) }) === 2) blocks++;
    }
  } finally { process.stderr.write = err; }
  assert.equal(blocks, SESSION_BUDGET);
});

test('the extra Codex owner checks require the whole interactive project Stop context', () => {
  const context = { CODEX_HOOK_ADAPTER: '1', CODEX_HOOK_EVENT: 'Stop', BSC_CODEX_OWNER_STOP: '1' };
  const check = (lastMessage, env) => stopHookDecision({ lastMessage, env }).decision;
  assert.equal(check(INCIDENT, context), 'block');
  assert.equal(check('You need to: move the Linear card to Done.', context), 'block');
  assert.equal(check('You need to: reply "yes" on the preview.', context), 'allow');
  assert.equal(check(render('google-js-origins'), context), 'allow');
  assert.equal(check(INCIDENT, { ...context, OWNER_STEPS_STOP_DISABLE: '1' }), 'allow');
  for (const k of Object.keys(context)) {
    for (const v of [undefined, '0', 'true', 'StopNow']) {
      assert.equal(check(INCIDENT, { ...context, [k]: v }), 'allow', k);
    }
  }
});

// BRO-10043. Only direct, current choices and a bare paired recommendation.
// These are syntactic checks. A person still has to inspect the linked view.
const owner = { CODEX_HOOK_ADAPTER: '1', CODEX_HOOK_EVENT: 'Stop', BSC_CODEX_OWNER_STOP: '1' };
const page = '[Open the page](https://example.org/schedule#times)';
const a = '![First](/one.png)';
const b = '![Second](/two.png)';
const bare = 'Two separate page changes from the visual reviewer. I recommend both.';
const pair = 'May I ship both visual changes? I recommend both.';
const single = 'Can you approve this layout?';
const judge = (lastMessage, env = owner) => stopHookDecision({ lastMessage, env });

test('interactive Codex notices empty recommendations and missing visual evidence', () => {
  for (const text of [
    bare, 'There are two separate changes. I recommend both.',
    '**Step 2 of 2.** ' + bare + '\nNothing is running.\nNo action needed.',
    bare + '\n\nNext — choose an option.', 'You need to — Approve both visual changes.',
    'DECISION NEEDED — Which visual change should I ship?',
    bare + '\nNothing needed from you.\nSAFE TO ARCHIVE — Checks done.',
    '**DECISION NEEDED** — Approve both visual edits?', 'May I ship this new layout?',
    pair + ' ' + a + ' ' + page, pair + ' ' + a + ' ' + b,
    pair + ' ' + a + ' ![Other](/one.png#mobile) ' + page,
    pair + ' ' + a + ' ' + b + ' [Open](/one.png)',
    pair + ' ' + a + ' ' + page + ' \\' + b,
    pair + ' ' + page + '\n> ' + a + b,
    pair + ' ' + a + ' ' + page + ' ' + String.fromCharCode(96) + b + String.fromCharCode(96),
    single + ' ' + page, single + ' ' + a, single + ' ' + page + ' ![X]()',
    single + ' ' + a + ' [Link](#start)', single + ' ' + a + '\n> ' + page,
  ]) {
    const result = judge(text);
    assert.equal(result.decision, 'block', text);
    assert.match(result.message, /Decision preview:/);
    assert.match(result.message, /never invent/i);
    assert.doesNotMatch(result.message, /example\.org|one\.png|two\.png/);
  }
});

test('visual replies with separate links pass, as do quotes, status and ambiguous reports', () => {
  for (const text of [
    single + ' ' + a + ' ' + page, pair + '\n' + a + '\n' + b + '\n' + page,
    pair + '\n![A](</before one.png>) ![B](</after two.png>) [Full size](/compare.pdf)',
    'I recommend both tests because they catch different errors.',
    'The two changes are recoverable. I recommend both.',
    'Both approved visual changes are live. I checked the layout on two phones.',
    'Both designs are approved. I will ship both tomorrow.',
    'Can you approve this database design?', 'Should I release the design document?',
    'Can you approve access to the layout editor?', 'May I ship the design notes?',
    'May I ship both reminders?', 'May I ship the invoice? The old layout is unchanged.',
    'The review asked “' + single + '” yesterday.', '> ' + bare,
    'Example\n~~~\n' + single + '\n~~~', 'The question was "' + single + '"',
    'You already answered. No new visual approval is needed.',
    pair + ' ' + 'x'.repeat(4097), pair + ' ' + '字'.repeat(1400), pair + '\n'.repeat(210),
  ]) assert.equal(judge(text).decision, 'allow', text.slice(0, 90));
});

test('decisions keep existing scope, priorities and exemptions', () => {
  for (const env of [ENV, {}, { ...owner, OWNER_STEPS_STOP_DISABLE: '1' },
    ...Object.keys(owner).map((k) => ({ ...owner, [k]: '' }))]) {
    assert.equal(judge(bare, env).decision, 'allow');
  }
  assert.equal(judge(pair + '\nNO-OWNER-STEPS: exercise the existing bypass').decision, 'allow');
  assert.equal(judge(pair + '\nYou need to: move the Linear card to Done.').reason, 'card-close-ask');
  assert.match(judge(pair + '\n' + INCIDENT).message, /BRO-7994/);
});

test('one empty private marker per valid session, even with concurrent stops, no shared counter', async (t) => {
  const { spawn } = require('node:child_process');
  const { fileURLToPath } = require('node:url');
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'choice-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('./owner-steps-stop.mjs', import.meta.url));
  function run(session, active = false, tmp = dir, stream = 'pipe') {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, '--stop-hook'], {
        env: { ...process.env, ...owner, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
        stdio: ['pipe', 'ignore', stream],
      });
      child.on('error', reject);
      let message = '';
      child.stderr?.on('data', (s) => { message += s; });
      child.on('close', (code) => resolve([code, message]));
      child.stdin.end(JSON.stringify({ last_assistant_message: bare, session_id: session, stop_hook_active: active }));
    });
  }
  for (const id of [null, 'bad/id', 'x'.repeat(129)]) assert.deepEqual(await run(id), [0, '']);
  assert.deepEqual(await run('session-a', true), [0, '']);
  assert.deepEqual(await run('session-a', false, path.join(dir, 'absent')), [0, '']);
  assert.deepEqual(fs.readdirSync(dir), []);
  const results = await Promise.all([run('session-a'), run('session-a'), run('session-a')]);
  assert.deepEqual(results.map(([code]) => code).sort(), [0, 0, 2]);
  assert.equal(results.filter(([, s]) => s.includes('Decision preview:')).length, 1);
  assert.deepEqual(await run('session-a'), [0, '']);
  assert.equal((await run('session-b'))[0], 2);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 2);
  for (const file of files) {
    assert.doesNotMatch(file, /session-[ab]/);
    const stat = fs.statSync(path.join(dir, file));
    assert.equal(stat.size, 0);
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o077, 0);
  }
  // Even if the output cannot be delivered, never retry on the same session.
  if (process.platform === 'linux' && fs.existsSync('/dev/full')) {
    const file = fs.openSync('/dev/full', 'w');
    try { assert.deepEqual(await run('broken', false, dir, file), [0, '']); }
    finally { fs.closeSync(file); }
    assert.deepEqual(await run('broken'), [0, '']);
  }
  assert.equal(main(['--stop-hook'], { env: owner, stdin: '{' }), 0);
});

test('distinguish actual design choices from tools, tests and Markdown samples', () => {
  const ticks = String.fromCharCode(96).repeat(2);
  for (const text of [
    'Which of the two designs should I ship?', 'Which layout should we publish?',
    'Which of the two designs should I ship? ' + a + ' ' + page,
    pair + ' ' + a + ' ' + page + ' ' + ticks + b + ticks,
    pair + ' ' + a + ' ' + page + '\n    ' + b,
    pair + ' ' + a + ' ' + page + '\n\t' + b,
    pair + '\n' + a + ' ' + page + ' ' + ticks + 'x' + ticks[0] + ' ' + b + ticks,
  ]) assert.equal(judge(text).decision, 'block', text);
  for (const text of [
    'Can you approve access to the visual editor?', 'May I ship the visual regression tests?',
    'Can you approve the screenshot test?', 'Should we release the visual QA report?',
    '    ' + single, '\t' + single, 'Example\n    ' + bare,
    'Which of the two designs should I ship? ' + a + ' ' + b + ' ' + page,
    'Can I publish this visual change? ' + a + ' ' + page,
  ]) assert.equal(judge(text).decision, 'allow', text);
});

test('match the rendered Markdown, including unequal fences, indents and parentheses', () => {
  const tick = String.fromCharCode(96);
  const long = tick.repeat(4);
  const nested = [long + 'md', 'Example', tick.repeat(3), single, long].join('\n');
  const example = ['~~~md', single, tick.repeat(3), single, '~~~~'].join('\n');
  for (const text of [
    single + ' ' + a + ' [**Open the page**](/show)',
    single + ' ' + a + ' [*Open the page*](/show)',
    single + ' ' + a + ' [' + tick + 'Open' + tick + '](/show)',
    nested, example, 'Unfinished example\n' + long + '\n' + single,
    'A stray tick ' + tick + ' inside a report.', '> Example\n' + single,
    single + ' ![Layout](https://example.org/a_(1).png) ' + page,
    pair + ' ' + a + ' ![After](</path(second).png>) ' + page,
  ]) assert.equal(judge(text).decision, 'allow', text);
  for (const text of [
    example + '\n' + single, nested + '\n' + pair,
    'Plain text and an unmatched ' + tick + '\n' + single,
    'Not an opening fence: ' + tick.repeat(3) + ' in text.\n' + single,
    pair + '\n' + a + ' ' + page + '\n' + long + '\n' + tick.repeat(3) + '\n' + b + '\n' + long,
  ]) assert.equal(judge(text).decision, 'block', text);
});

// BRO-10074. The closing must not send a decision to another session or
// transfer the technical work while claiming there is nothing left to do.
const noAction = 'Nothing needed from you.';
const finish = 'SAFE TO ARCHIVE — The comparison is complete.';
const elsewhere = 'Choose a ticket design by opening the other session.';
const takeover = 'Go to Linear and take it from here.';
const closing = (line) => ['The release check finished.', line, 'Nothing is still running.', noAction, finish].join('\n');

test('an explicit handoff contradicts a no-action closing only in interactive web Codex', () => {
  for (const line of [
    elsewhere, takeover, 'Could you please reply in another chat?',
    '**Please choose one in the other session.**', 'Can you open Linear and take over?',
    'Please decide in the other thread.', 'Would you approve both in a separate chat?',
  ]) {
    const result = judge(closing(line));
    assert.equal(result.reason, 'decision-preview', line);
    assert.equal(result.decision, 'block', line);
    assert.match(result.message, /this chat/i);
    assert.doesNotMatch(result.message, /other session|take it from here|choose one|ticket design/i);
  }
  for (const status of ['**Nothing needed from you.**', 'No action is needed.', 'You need to: Nothing.',
    'No action needed', '**Nothing needed from you**', 'You need to: Nothing']) {
    assert.equal(judge(status + '\n\n' + takeover + '\n' + finish).decision, 'block');
  }
});

test('ordinary mentions, examples and separate updates never become handoffs', () => {
  const quote = String.fromCharCode(96);
  for (const line of [
    'The other session has the report.', 'The reviewer has two changes. I like both.',
    'Both designs are approved. The other session shipped them.', 'I will take it from here.',
    'I told the team to choose a ticket design by opening the other session.',
    'You can read another chat for background.', 'Choose a ticket design here.',
    'Please do not reply in another chat.', 'No need to open Linear and take over.',
    'Do not\nreply in another chat.', 'You no longer need to\nreply in another chat.',
    'Example:\n\n' + takeover, 'Example:\n\n' + elsewhere, 'Sample output:\n\n' + takeover,
    '“\nChoose one in another chat.\n”', '“First.\n' + takeover + '\n”',
    '"First.\n\n' + elsewhere + '\n"', '> Example:\n> ' + takeover,
    'It said “' + takeover + '” on the notice.', 'Old example:\n\n' + takeover + '\n\nEnd of example.',
    'Please open Linear and check your connection.', 'Open Linear to view the fix.',
    'Please open another session to read the report.', 'Go to Linear and take a screenshot.',
    'Reply in the other session if you want more detail.', 'The earlier message was:',
    '> ' + elsewhere, '> > ' + takeover, quote + takeover + quote,
    '~~~md\n' + elsewhere + '\n~~~', '“' + takeover + '”', '"' + elsewhere + '"',
    '[' + takeover + '](https://example.org/history)', 'Example:\n' + takeover,
    'Previous output\n\n    ' + takeover, quote + 'Do not' + quote + ' ' + takeover,
  ]) assert.equal(judge(closing(line)).decision, 'allow', line);
  for (const line of [takeover, elsewhere]) {
    assert.equal(judge(line).decision, 'allow');
    for (const split of ['\n\n---\n\n', '\n\n## Next topic\n\n', '\n' + finish + '\n']) {
      assert.equal(judge(line + split + noAction).decision, 'allow', split);
    }
  }
});

test('the same scope, switches, priority and input bounds apply to handoff hints', () => {
  for (const env of [ENV, {}, { ...owner, OWNER_STEPS_STOP_DISABLE: '1' },
    { ...owner, CARD_CLOSE_ASK_STOP_DISABLE: '1' },
    ...Object.keys(owner).map((k) => ({ ...owner, [k]: '' }))]) {
    assert.equal(judge(closing(takeover), env).decision, 'allow');
  }
  for (const suffix of [' '.repeat(4100), '\n'.repeat(210), '字'.repeat(1400),
    '\nNO-OWNER-STEPS: exercise the existing bypass']) {
    assert.equal(judge(closing(takeover) + suffix).decision, 'allow');
  }
  assert.equal(judge(closing(takeover) + '\nYou need to: move the Linear card to Done.').reason, 'card-close-ask');
});

// A progress heading is presentation, not a change in the request.
test('an initial step label cannot hide the existing preview check', () => {
  for (const heading of [
    'Step 2 of 2. ', '**Step 1 of 2.** ', 'Step 1 of 2: ', 'Step 2 of 2 — ',
    'Preview · Step 1 of 2. ', 'Review · Step 1 of 2. ', 'Ticket previews · Step 2 of 2. ',
    '**Ticket checks · Step 1 of 2.** ', 'Visual review · Step 1 of 2. ',
    'Booking · Step 1 of 2. ', 'Visual checks · Step 1 of 2. ', 'Preview checks · Step 1 of 2. ',
    'Session checks · Step 2 of 2. ', 'Release checks\t·\tStep 1 of 2. ', 'Ticket previews · Step 1 of 2.\n\n',
  ]) {
    for (const body of [bare, pair, 'May I ship both visual changes?',
      'DECISION NEEDED — Which new design should I ship?', single + ' ' + page]) {
      assert.equal(judge(heading + body).reason, 'decision-preview', heading + body);
    }
    for (const body of [single + ' ' + a + ' ' + page, pair + ' ' + a + ' ' + b + ' ' + page,
      'I recommend both tests.', 'Should I release the design document?', 'The reviewer has two changes. I like both.',
      'Both changes are approved and live.', '“' + pair + '”', 'Do not ask: ' + pair]) {
      assert.equal(judge(heading + body).decision, 'allow', heading + body);
    }
  }
  for (const intro of ['Example · ', 'Do not · ', 'A different statement. ', 'Tickets are sold out · ',
    'Ticket previews\n· ', 'Ticket previews ·\n', 'Step 1 of 2. ', 'A'.repeat(50) + ' · ', '> ']) {
    assert.equal(judge(intro + 'Step 2 of 2. ' + pair).decision, 'allow', intro);
  }
  for (const env of [ENV, {}, { ...owner, OWNER_STEPS_STOP_DISABLE: '1' },
    ...Object.keys(owner).map(k => ({ ...owner, [k]: '' }))]) {
    assert.equal(judge('Ticket previews · Step 1 of 2. ' + pair, env).decision, 'allow');
  }
});

test('text omitted from a progress label or a qualifier cannot create a new request', () => {
  const quote = String.fromCharCode(96);
  for (const heading of ['', 'Step 1 of 2. ', 'Ticket previews · Step 2 of 2. ']) {
    for (const text of [
      '[Previous question:](/notes) May I ship both visual changes?',
      quote + 'Do not' + quote + ' approve this layout?',
      '“Do not” approve this layout?', '"Previously:" ' + pair,
      '[Example](/notes) ' + bare, '![Example](/notes.png) ' + pair,
    ]) assert.equal(judge(heading + text).decision, 'allow', heading + text);
    assert.equal(judge(heading + bare + ' ' + a + ' ' + page).reason, 'decision-preview');
    assert.equal(judge(heading + pair + ' ' + a + ' ' + page).reason, 'decision-preview');
    assert.equal(judge(heading + bare + ' ' + a + ' ' + b + ' ' + page).decision, 'allow');
  }
  for (const intro of ['[Example](/notes) ', '![Example](/note.png) ', quote + 'Example' + quote + ' ']) {
    assert.equal(judge(intro + 'Ticket previews · Step 1 of 2. ' + pair).decision, 'allow');
  }
  assert.equal(judge('## Ticket previews · Step 1 of 2.\n\n' + bare).reason, 'decision-preview');
  assert.equal(judge('Step 1 of 2. The last question was:\n> ' + pair).decision, 'allow');
});

test('omitted Markdown blocks do not hide a request in the next paragraph', () => {
  for (const separator of ['---', '***', '___', '<hr>', '<!-- note -->', '[ref]: /elsewhere',
    '> Past example', '    previous note', '~~~\nold command\n~~~']) {
    const other = 'The earlier check finished.\n\n' + separator + '\n\n';
    assert.equal(judge(other + pair).reason, 'decision-preview', separator);
    assert.equal(judge(other + single + ' ' + a + ' ' + page).decision, 'allow', separator);
    assert.equal(judge(other + '[Old question](/notes) ' + pair).decision, 'allow', separator);
  }
});

test('trailing proof does not hide a labelled imperative or create its label', () => {
  for (const heading of ['', 'Step 1 of 2. ', 'Ticket previews · Step 2 of 2. ']) {
    for (const label of ['DECISION NEEDED — ', 'You need to: ']) {
      const request = heading + label + 'Approve both visual changes ';
      for (const suffix of [page, a, a + ' ' + b, page + ' ' + a, a + ' ' + page]) {
        assert.equal(judge(request + suffix).reason, 'decision-preview');
      }
      assert.equal(judge(request + page + ' ' + a + ' ' + b).decision, 'allow');
    }
    assert.equal(judge(heading + 'Approve both visual changes ' + page).decision, 'allow');
  }
});
