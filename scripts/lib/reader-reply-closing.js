'use strict';

// Owner wording 2026-11-17 (BRO-7693): every reply we write to a reader ends
// with this line, just above the sign-off. Feedback replies
// (feedback-reply-drafts.js) and review-form confirmations
// (submission-decision.js) both read it from here, so the wording lives in one
// place. Welcome emails already ask for ideas in their own words; left as is.
// Owner voice 2026-12-11 (BRO-9186): Tom wants to sound like one person running
// a labor of love, and to really ask for more ideas or problems.
const READER_REPLY_CLOSING_LINE = "If you have any other ideas, or spot anything else that looks off, I'd love to hear it.";

module.exports = { READER_REPLY_CLOSING_LINE };
