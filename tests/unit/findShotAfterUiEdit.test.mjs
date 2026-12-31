// BRO-9838: a screenshot counts as seen by the owner only when THIS session posted it and the post was delivered.
// Replays the BRO-9731 thread (Dec 21 2026): the coordinator told the thread, in its own words, that the screens were in
// the project chat, and the owner tapped "Yes, ship it" seconds later. That note names no file and no time a check can
// verify, and it is another Claude's text, so it must never stand in for a post. After the tap the session edited the UI
// again (two slips), so the block the card complained about was right.
// The relay record below keeps the shape the harness writes (read from real session logs, ids removed).
import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { walkTranscript, findShotAfterUiEdit, queryApprovalOf } from '../../scripts/lib/transcript-scan.mjs';

const { makeTmpDir } = createRequire(import.meta.url)('../../scripts/lib/tmpdir-for-tests.js');
const HASH = 'a160efdea00f0bc7';
const at = (hms) => `2026-12-21T${hms}.000Z`;
const UI_EDIT = Date.parse(at('21:45:00'));
const VERDICT = at('22:05:00');

const NOTE = `<relay from="coordinator" session="session_x" current-time="${at('21:53:42')}">
  <note>
      Your card and the four screens are now in the project chat. Looking at the screens, I saw two slips and told the owner they're being fixed.
      (1) In 4-newsletter.png, one show is tagged EVENT but sits in the wrong section. (2) In 2-events-list.png, one thumbnail is a news graphic.
  </note>
</relay>`;
const relayQueued = {
  type: 'attachment', uuid: 'r1', timestamp: at('21:53:42'), isSidechain: false,
  attachment: { type: 'queued_command', commandMode: 'prompt', isMeta: true, threadNote: true, prompt: NOTE, timestamp: at('21:53:42') },
};
const relayWake = {
  type: 'user', uuid: 'r2', timestamp: at('21:53:42'), isMeta: true, origin: { kind: 'peer' }, message: { role: 'user', content: `<coordinator-relay>\n${NOTE}\n</coordinator-relay>` },
};
const tap = {
  type: 'user', uuid: 'u1', timestamp: at('21:53:46'), projectsUserTurn: true, origin: { kind: 'human' },
  message: { role: 'user', content: `<wake reason="mention"><message trigger="true" from="human" trust="principal" id="m1">Yes, ship it</message></wake>` },
};
const post = (files) => ({
  type: 'assistant', uuid: 'a1', timestamp: at('21:53:30'),
  message: { id: 'msg1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__hearthbot__post_message', input: { text: 'Finished screens', attached_outputs: files.map((ref) => ({ kind: 'file', ref })) } }] },
});
const delivered = { type: 'user', uuid: 'a2', timestamp: at('21:53:31'), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } };

function replay(records) {
  const file = join(makeTmpDir(after, 'coord-shot-'), 't.jsonl');
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return walkTranscript(file);
}
function shotFile() {
  const f = join(makeTmpDir(after, 'coord-png-'), '2-events-list.png');
  writeFileSync(f, 'x');
  const s = Date.parse(at('21:50:00')) / 1000;
  utimesSync(f, s, s);
  return f;
}

for (const [name, relay] of [['queued mid-turn', relayQueued], ['as its own turn', relayWake]]) {
  test(`BRO-9731 replay: a coordinator's word that the screens were posted (${name}) is not a post`, () => {
    const events = replay([relay, tap]);
    const shot = findShotAfterUiEdit(events, UI_EDIT);
    assert.equal(shot, null);
    assert.equal(queryApprovalOf(events, HASH, { after: VERDICT, shot }).approved, false);
  });
}

test('the same yes counts when this session attached the screens to its own thread post', () => {
  const events = replay([post([shotFile()]), delivered, relayQueued, tap]);
  const shot = findShotAfterUiEdit(events, UI_EDIT);
  assert.equal(shot?.length, 1);
  assert.equal(queryApprovalOf(events, HASH, { after: VERDICT, shot }).approved, true);
});

test('UI edited after the yes, as happened in BRO-9731: the earlier post no longer covers it', () => {
  const events = replay([post([shotFile()]), delivered, relayQueued, tap]);
  assert.equal(findShotAfterUiEdit(events, Date.parse(at('21:55:00'))), null);
});
