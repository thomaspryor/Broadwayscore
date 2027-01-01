'use strict';

const { extractByline } = require('./content-quality');

// Only undo a mismatch when its recorded source is demonstrably a navigation
// item, and the stored critic is not another name in that same sidebar.
function clearSidebarBylineFlag(record, text = record.fullText) {
  if (record.outletId !== 'around-the-town-chicago' || !record.misattributedFullText ||
      record.fullTextWrongAuthor || !record.extractedByline || !record.criticName || typeof text !== 'string') return false;
  const marker = /\bPost navigation\b(?=[\s\S]{0,400}\bPrevious\b)(?=[\s\S]{0,400}\bNext\b)/i.exec(text);
  if (!marker || marker.index < text.length / 2) return false;
  const body = text.slice(0, marker.index).toLowerCase();
  const sidebar = text.slice(marker.index).toLowerCase();
  const name = record.extractedByline.toLowerCase();
  const criticSurname = record.criticName.trim().split(/\s+/).pop().toLowerCase();
  if (!sidebar.includes(name) || body.includes(name) || sidebar.includes(criticSurname) && !body.includes(criticSurname) || extractByline(text).found) return false;
  delete record.misattributedFullText;
  delete record.extractedByline;
  delete record.expectedCritic;
  return true;
}
module.exports = { clearSidebarBylineFlag };
