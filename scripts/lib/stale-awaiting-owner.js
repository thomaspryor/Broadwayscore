'use strict';
/**
 * stale-awaiting-owner.js — a closed card must not carry the `awaiting-owner` label (BRO-8858).
 * Pure planning plus one query; scripts/owner-hold-sweep.js does the writes.
 */

const { TERMINAL_STATE_TYPES, TERMINAL_STATE_TYPES_GQL } = require('./linear-state-types.js');

const LABEL = 'awaiting-owner';
const CLOSED_TYPES = TERMINAL_STATE_TYPES;

const QUERY = `query($after: String) {
  issues(first: 100, after: $after, filter: { labels: { name: { eqIgnoreCase: "${LABEL}" } }, state: { type: { in: ${TERMINAL_STATE_TYPES_GQL} } } }) {
    nodes { id identifier title state { name type } labels(first: 50) { nodes { id name } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

/** PURE. Closed cards that still carry the label -> [{ id, identifier, title, labelIds (without the label) }]. */
function planStaleLabelClears(issues) {
  const out = [];
  for (const i of issues || []) {
    if (!i || !i.identifier) continue;
    if (!CLOSED_TYPES.includes(i.state && i.state.type)) continue;
    const labels = (i.labels && i.labels.nodes) || [];
    if (!labels.some((l) => String(l.name).toLowerCase() === LABEL)) continue;
    out.push({ id: i.id, identifier: i.identifier, title: i.title, labelIds: labels.filter((l) => String(l.name).toLowerCase() !== LABEL).map((l) => l.id) });
  }
  return out;
}

async function fetchClosedWithLabel(graphql) {
  const nodes = [];
  let after = null;
  for (let page = 0; page < 20; page++) {
    const d = await graphql(QUERY, { after });
    const c = d && d.issues;
    if (!c) break;
    nodes.push(...(c.nodes || []));
    if (!c.pageInfo || !c.pageInfo.hasNextPage) break;
    after = c.pageInfo.endCursor;
  }
  return nodes;
}

module.exports = { LABEL, CLOSED_TYPES, planStaleLabelClears, fetchClosedWithLabel };
