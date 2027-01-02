import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/linear-recheck-source');

const DAY = 86400000;
const NOW = Date.parse('2027-01-02T00:00:00Z');
const day = (offset) => new Date(NOW + offset * DAY).toISOString().slice(0, 10);
const node = (identifier, archived, stampDay) => ({
  identifier,
  title: identifier,
  description: stampDay === null ? 'mentions RECHECK-AFTER only' : `RECHECK-AFTER: ${day(stampDay)}`,
  completedAt: new Date(NOW - 30 * DAY).toISOString(),
  archivedAt: archived ? new Date(NOW - 28 * DAY).toISOString() : null,
  state: { name: 'Done', type: 'completed' },
  comments: { nodes: [] },
});

// Models Linear: archived issues come back only when the query asks for them.
const client = (nodes) => ({
  graphql: async (query) => {
    const done = query.includes('eq: "completed"');
    const seen = done ? nodes.filter((n) => !n.archivedAt || query.includes('includeArchived: true')) : [];
    return { issues: { nodes: seen, pageInfo: { hasNextPage: false } } };
  },
});

test('BRO-10394: an archived stamped Done card is fetched while its date is ahead or recent', async () => {
  const nodes = [node('BRO-1', true, 5), node('BRO-2', true, -3), node('BRO-3', true, -60), node('BRO-4', true, null), node('BRO-5', false, -60)];
  const { cards, error } = await S.fetchLinearRecheckCandidates(client(nodes), { teamKey: 'BRO', now: () => NOW });
  assert.equal(error, null);
  assert.deepEqual(cards.map((c) => c.id), ['BRO-1', 'BRO-2', 'BRO-5']);
});

test('the stamped pass stays bounded by completion date and the open pass skips archived cards', () => {
  assert.match(S.buildRecheckCandidatesQuery('stamped-done'), /completedAt: \{ gte: "-P120D" \}/);
  assert.doesNotMatch(S.buildRecheckCandidatesQuery('open'), /includeArchived/);
});
