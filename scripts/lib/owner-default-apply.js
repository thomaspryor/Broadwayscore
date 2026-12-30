'use strict';

// Advisory only: a description's age is not proof of when it was sent, and
// neither free text nor a recommendation proves that an action is safe.
const { parseDecisionBlock } = require('../../src/lib/owner-decision-link.js');
const WEEK = 7 * 24 * 60 * 60 * 1000;

function findOverdueDefaults(issues, now = new Date()) {
  const time = now.getTime();
  return issues.flatMap((issue) => {
    const description = String(issue.description || '');
    const updated = Date.parse(issue.updatedAt);
    if (!Number.isFinite(time) || !Number.isFinite(updated) || time - updated < WEEK) return [];
    if (!/^\s*DECISION NEEDED\s*:/im.test(description)) return [];
    if (!issue.comments || !Array.isArray(issue.comments.nodes)) return [];
    const history = [description, ...issue.comments.nodes.map((c) => c.body || '')].join('\n');
    if (/\b(?:ANSWERED by the owner|OWNER ANSWER\s*:|Owner decision\s*\(|OWNER-CLEARED\s*:|DEFAULT-APPLIED\s*:)/i.test(history)) return [];
    const { recommendation, defaultText } = parseDecisionBlock(description);
    if (!recommendation || !defaultText) return [];
    return [{ identifier: issue.identifier, title: issue.title, priority: issue.priority,
      state: issue.state && issue.state.name, why: 'possible overdue default; review question date, answers and safety before acting' }];
  });
}

module.exports = { findOverdueDefaults };
