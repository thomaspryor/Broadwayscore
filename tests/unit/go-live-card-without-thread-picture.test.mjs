import test from 'node:test';
import assert from 'node:assert/strict';
import { cardRefusal } from '../../scripts/lib/go-live-card-gate.mjs';
import { visualCardAnswer } from '../../scripts/lib/transcript-scan.mjs';

const card = (question) => ({ question, options: [{ label: 'Ship it' }, { label: 'Hold it' }] });
const broken = card("Put the corrected 'Running' row on compare pages live on the website?");

test('unreadable card without a thread picture is refused once with instructions', () => {
  assert.equal(visualCardAnswer(broken.question, 'Ship it'), false);
  const why = cardRefusal({ toolInput: broken, events: [] });
  assert.match(why, /Put these screens live\?/);
  assert.match(why, /post.*picture.*thread/i);
  const events = [
    { kind: 'assistant_tool_use', id: 'card', name: 'mcp__hearthbot__request_decision', input: broken },
    { kind: 'tool_result', tool_use_id: 'card', content: why },
  ];
  assert.equal(cardRefusal({ toolInput: broken, events }), null);
});

test('nonvisual and readable cards post without a picture', () => {
  for (const question of ['Put the database migration live on the site?', 'Run the backfill?', 'Put these screens live?']) {
    assert.equal(cardRefusal({ toolInput: card(question), events: [] }), null, question);
  }
});
