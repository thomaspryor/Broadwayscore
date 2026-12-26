// DIAGNOSIS_JSON (process-feedback.yml) -> reader contact + their words.
// The "Fixed: ..." owner email that lived here is gone (BRO-10023): the owner
// gets one email per report, when it closes (scripts/draft-fixed-replies.js).
function readerFromDiagnosis(diagnosis) {
  const d = diagnosis || {};
  const clean = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const name = clean(d.submitterName);
  return {
    name: name && name !== 'Anonymous' ? name : null,
    email: clean(d.submitterEmail),
    show: clean(d.submitterShow),
    message: clean(d.originalMessage),
  };
}

module.exports = { readerFromDiagnosis };
