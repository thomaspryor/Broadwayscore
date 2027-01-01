'use strict';
// BRO-10362: pure rule for scripts/trim-glued-sibling-text.js.
const crypto = require('crypto');
const { applyBleedTrim } = require('./page-bleed-repair');

const SOURCE = 'glued-sibling (BRO-10362)';
const sha12 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);

/** Keep record.fullText from `offset` on, only if the text is the one the offset was read from. */
function planGluedCut(record, offset, sha, at) {
  if (!record || typeof record.fullText !== 'string') return { ok: false, reason: 'no record or no text' };
  if (record._locked === true) return { ok: false, reason: 'locked' };
  if (record.pageBleedRepair && record.pageBleedRepair.source === SOURCE) return { ok: false, done: true, reason: 'already trimmed' };
  if (!sha || sha12(record.fullText) !== sha) return { ok: false, reason: 'text changed since the offset was read' };
  if (!Number.isInteger(offset) || offset <= 0 || record.fullText.length - offset < 500) {
    return { ok: false, reason: 'offset out of range or under 500 chars would remain' };
  }
  return { ok: true, record: applyBleedTrim(record, record.fullText.slice(offset), { at, source: SOURCE }) };
}

module.exports = { planGluedCut, sha12, SOURCE };
