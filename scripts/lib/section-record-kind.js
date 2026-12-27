'use strict';

/**
 * A record whose stored text is deliberately ONE show's section of a multi-show page: a split parent/child
 * (BRO-8292) or a critic-column section (contentVerification.columnSectionIsolated, BRO-6880). Its short text is
 * not a gap; any recovery that refetches the page would put every show's text back (BRO-8641: WaPo browser
 * recovery did that to The Imaginary Invalid). Every fullText recovery writer must refuse these.
 * @returns {'multi_show_split'|'column_section'|'trimmed_section'|null}
 */
function sectionRecordKind(record) {
  if (!record) return null;
  if (record.multiShowSplitParent === true || record.multiShowSplitChild === true) return 'multi_show_split';
  if (record.contentVerification && record.contentVerification.columnSectionIsolated === true) return 'column_section';
  // The other section markers deliberateTrimMarker (gap-reopen-cause.js) knows. NOT its generic fullTextTrimmed
  // (page-furniture cleanup, ~4k records incl. ~700 invalid ones that recovery must still reach).
  if (record.multiShowSectionIsolatedAt || record.multiShowTrim
      || (record.textRecoveryProvenance && record.textRecoveryProvenance.columnSectionIsolated)) return 'trimmed_section';
  return null;
}

module.exports = { sectionRecordKind };
