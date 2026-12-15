// Unit tests for the recoupment reconciler's pure decision functions.
// Per feedback_test_extraction_pattern.md — tests the real module via require(),
// not a re-implemented copy.

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const {
  MAX_VERIFY_ATTEMPTS,
  normalizeRecoupedDate,
  isStaleDuplicate,
  shouldAttemptVerification,
  isConfirmingVerdict,
  buildVerifiedOverlay,
} = require('../../scripts/lib/recoupment-reconcile-gate');
const { TRUSTED_RECOUPMENT_HOSTS } = require('../../scripts/lib/trusted-recoupment-domains');
const { resolveSlug, buildQueries } = require('../../scripts/reconcile-recoupment-claims');

describe('recoupment-reconcile-gate', () => {
  describe('normalizeRecoupedDate', () => {
    it('truncates a full YYYY-MM-DD date to YYYY-MM', () => {
      // The real bug this guards: recoupment-classify.js's prompt asks for
      // YYYY-MM-DD, but validate-data.js only accepts YYYY/YYYY-MM. A raw
      // full date written to commercial.json fails validation.
      assert.equal(normalizeRecoupedDate('2004-12-21'), '2004-12');
    });
    it('passes through a clean YYYY-MM or YYYY date', () => {
      assert.equal(normalizeRecoupedDate('2026-05'), '2026-05');
      assert.equal(normalizeRecoupedDate('2026'), '2026');
    });
    it('rejects garbage / unparseable dates', () => {
      assert.equal(normalizeRecoupedDate('May 2026'), null);
      assert.equal(normalizeRecoupedDate('null'), null);
      assert.equal(normalizeRecoupedDate(''), null);
      assert.equal(normalizeRecoupedDate(null), null);
      assert.equal(normalizeRecoupedDate(undefined), null);
    });
  });

  describe('isStaleDuplicate', () => {
    it('does not discard a possible earlier month in the same year', () => {
      const existing = { recouped: true, recoupedDate: '2022-11', sources: [{ url: 'https://example.com/report' }] };
      assert.equal(isStaleDuplicate(existing, { recoupedDate: '2022-10' }), false);
    });
    it('true when commercial.json already has recouped:true + a sources[].url', () => {
      assert.equal(isStaleDuplicate({
        recouped: true,
        sources: [{ type: 'trade', url: 'https://variety.com/x' }],
      }), true);
    });

    it('false when no existing entry', () => {
      assert.equal(isStaleDuplicate(null), false);
      assert.equal(isStaleDuplicate(undefined), false);
    });

    it('false when existing entry is not recouped', () => {
      assert.equal(isStaleDuplicate({ recouped: false, recoupedSource: 'Variety' }), false);
      assert.equal(isStaleDuplicate({}), false);
    });

    it('false with prose-only recoupedSource and no sources[].url (stricter than isUnsourcedRecouped)', () => {
      // audit-commercial-data.js's isUnsourcedRecouped treats a prose
      // recoupedSource as "cited enough" not to flag; the reconciler's
      // stale-dup shortcut deliberately requires a real URL before skipping
      // its own verification pass.
      assert.equal(isStaleDuplicate({ recouped: true, recoupedSource: 'Industry interviews (confirmed by 2005)' }), false);
    });

    it('false when recouped:true but uncited (real gap, not stale-dup-safe)', () => {
      assert.equal(isStaleDuplicate({ recouped: true }), false);
      assert.equal(isStaleDuplicate({ recouped: true, sources: [] }), false);
      assert.equal(isStaleDuplicate({ recouped: true, sources: [{ type: 'trade' }] }), false);
    });

    it('true when the pending entry has no recoupedDate to conflict with', () => {
      const existing = { recouped: true, recoupedDate: '2026-05', sources: [{ url: 'https://variety.com/x' }] };
      assert.equal(isStaleDuplicate(existing, { recouped: true }), true);
    });

    it('true when pending and existing recoupedDate agree on year', () => {
      const existing = { recouped: true, recoupedDate: '2026-05', sources: [{ url: 'https://variety.com/x' }] };
      assert.equal(isStaleDuplicate(existing, { recouped: true, recoupedDate: '2026' }), true);
    });

    it('false when pending recoupedDate names a DIFFERENT year — could be a correction, not a duplicate', () => {
      const existing = { recouped: true, recoupedDate: '2016-03', sources: [{ url: 'https://nytimes.com/x' }] };
      assert.equal(isStaleDuplicate(existing, { recouped: true, recoupedDate: '2024-11' }), false);
    });
  });

  describe('shouldAttemptVerification', () => {
    it('true when verifyAttempts is unset', () => {
      assert.equal(shouldAttemptVerification({}), true);
    });
    it('true below the cap', () => {
      assert.equal(shouldAttemptVerification({ verifyAttempts: 1 }), true);
    });
    it('false at or above the cap', () => {
      assert.equal(shouldAttemptVerification({ verifyAttempts: MAX_VERIFY_ATTEMPTS }), false);
      assert.equal(shouldAttemptVerification({ verifyAttempts: MAX_VERIFY_ATTEMPTS + 1 }), false);
    });
    it('respects a custom cap override', () => {
      assert.equal(shouldAttemptVerification({ verifyAttempts: 3 }, 5), true);
      assert.equal(shouldAttemptVerification({ verifyAttempts: 5 }, 5), false);
    });
  });

  describe('isConfirmingVerdict', () => {
    const goodVerdict = { recouped: true, productionMatch: 'exact', confidence: 'high', recoupedDate: '2026-05' };

    it('true for exact + high-confidence + trusted host + clean date', () => {
      assert.equal(isConfirmingVerdict(goodVerdict, 'variety.com'), true);
    });

    it('false when recouped is not true', () => {
      assert.equal(isConfirmingVerdict({ ...goodVerdict, recouped: false }, 'variety.com'), false);
    });

    it('false for same-title-different-year (revival collision guard)', () => {
      assert.equal(isConfirmingVerdict({ ...goodVerdict, productionMatch: 'same-title-different-year' }, 'variety.com'), false);
    });

    it('false below high confidence', () => {
      assert.equal(isConfirmingVerdict({ ...goodVerdict, confidence: 'medium' }, 'variety.com'), false);
    });

    it('false for an untrusted host', () => {
      assert.equal(isConfirmingVerdict(goodVerdict, 'random-blog.com'), false);
    });

    it('false with no host', () => {
      assert.equal(isConfirmingVerdict(goodVerdict, ''), false);
      assert.equal(isConfirmingVerdict(goodVerdict, null), false);
    });

    it('false with no verdict', () => {
      assert.equal(isConfirmingVerdict(null, 'variety.com'), false);
    });

    it('false when recoupedDate is missing or unparseable — mirrors isAutoApplyableClaim', () => {
      assert.equal(isConfirmingVerdict({ ...goodVerdict, recoupedDate: null }, 'variety.com'), false);
      assert.equal(isConfirmingVerdict({ ...goodVerdict, recoupedDate: 'null' }, 'variety.com'), false);
      assert.equal(isConfirmingVerdict({ ...goodVerdict, recoupedDate: 'May 2026' }, 'variety.com'), false);
    });

    it('true even when recoupedDate needs truncation (full YYYY-MM-DD still confirms)', () => {
      assert.equal(isConfirmingVerdict({ ...goodVerdict, recoupedDate: '2026-05-19' }, 'variety.com'), true);
    });

    it('accepts every host in TRUSTED_RECOUPMENT_HOSTS', () => {
      for (const host of TRUSTED_RECOUPMENT_HOSTS) {
        assert.equal(isConfirmingVerdict(goodVerdict, host), true, `trusted host ${host} should pass`);
      }
    });
  });

  describe('buildVerifiedOverlay', () => {
    it('shapes a scraper-compatible pending overlay', () => {
      const verdict = { recouped: true, recoupedDate: '2026-05', confidence: 'high', evidence: 'quote', articleDate: '2026-05-19' };
      const overlay = buildVerifiedOverlay({}, verdict, 'https://variety.com/x', 'variety.com');
      assert.equal(overlay.recouped, true);
      assert.equal(overlay._recoupedClaim, true);
      assert.equal(overlay.recoupedDate, '2026-05');
      assert.equal(overlay.recoupedSource, 'https://variety.com/x');
      assert.equal(overlay.sourceHost, 'variety.com');
      assert.equal(overlay.detectedBy, 'recoupment-reconciler');
      assert.equal(overlay.confidence, 'high');
      assert.equal(overlay.sources.length, 1);
      assert.equal(overlay.sources[0].url, 'https://variety.com/x');
      assert.equal(overlay.sources[0].date, '2026-05-19');
    });

    it('truncates a full YYYY-MM-DD verdict date to YYYY-MM (ship-check P0 fix)', () => {
      const overlay = buildVerifiedOverlay({}, { recouped: true, recoupedDate: '2004-12-21', confidence: 'high' }, 'https://playbill.com/x', 'playbill.com');
      assert.equal(overlay.recoupedDate, '2004-12');
    });

    it('falls back to null recoupedDate when the verdict lacks one', () => {
      const overlay = buildVerifiedOverlay({}, { confidence: 'high' }, 'https://deadline.com/x', 'deadline.com');
      assert.equal(overlay.recoupedDate, null);
    });
  });
});

describe('reconcile-recoupment-claims helpers', () => {
  describe('resolveSlug', () => {
    const SHOWS = { shows: [
      { id: 'giant-2026', slug: 'giant' },
      { id: 'the-outsiders-2024', slug: 'the-outsiders' },
      { id: 'hadestown-2019', slug: 'hadestown' },
    ] };
    it('prefers a real entry.slug over the pending key', () => {
      assert.equal(resolveSlug('giant-2026', { slug: 'giant' }, SHOWS), 'giant');
    });
    // BRO-4623: weekly run 37151980535 logged "the-outsiders-2024 (slug:
    // the-outsiders-2024)" and wrote commercial.shows['the-outsiders-2024'].
    it('never trusts an entry.slug that is really a show ID', () => {
      assert.equal(resolveSlug('the-outsiders-2024', { slug: 'the-outsiders-2024' }, SHOWS), 'the-outsiders');
      assert.equal(resolveSlug('hadestown-2019', { slug: 'hadestown-2019' }, SHOWS), 'hadestown');
    });
    it('maps an ID key with no slug field through shows.json', () => {
      assert.equal(resolveSlug('giant-2026', {}, SHOWS), 'giant');
    });
    it('falls back to the pending key when nothing resolves', () => {
      assert.equal(resolveSlug('some-key', {}, SHOWS), 'some-key');
    });
  });

  describe('buildQueries', () => {
    it('includes both generic and BWW/Playbill site-restricted queries', () => {
      const queries = buildQueries('Wicked');
      assert.ok(queries.some(q => q.includes('site:broadwayworld.com')));
      assert.ok(queries.some(q => q.includes('site:playbill.com')));
      assert.ok(queries.some(q => q === '"Wicked" Broadway recoups'));
      assert.equal(queries.length, 5);
    });
  });
});

// BRO-9400: an unconfirmed claim never waits for a person.
describe('BRO-9400 claims at the verify cap are settled, not held', () => {
  const { capAction, awaitsReconciler } = require('../../scripts/lib/recoupment-reconcile-gate');
  const fs = require('fs');
  it('archives a claim no trusted outlet confirmed', () => {
    assert.strictEqual(capAction({ verifyAttempts: MAX_VERIFY_ATTEMPTS }), 'archive');
  });
  it('BRO-9400: a legacy trusted-confirmed hold gets one more search instead of waiting for a person', () => {
    const { legacyVerifiedHoldRetry, shouldAttemptVerification: should } = require('../../scripts/lib/recoupment-reconcile-gate');
    const r = legacyVerifiedHoldRetry({ verifyAttempts: MAX_VERIFY_ATTEMPTS, verifiedSourceNeedsHuman: 'https://x', lastVerifyAttemptAt: '2026-12-01' });
    assert.strictEqual(r.verifiedSourceNeedsHuman, undefined);
    assert.strictEqual(r.verifyAttempts, 0, 'a full search budget');
    assert.strictEqual(r.priorConfirmedUrl, 'https://x');
    assert.strictEqual(should(r), true);
    assert.strictEqual(capAction(r), 'archive', 'a failed retry settles as unverified, never hold');
    const plain = { verifyAttempts: 1 };
    assert.strictEqual(legacyVerifiedHoldRetry(plain), plain);
    const src = fs.readFileSync('scripts/reconcile-recoupment-claims.js', 'utf8');
    assert.match(src, /const entry = legacyVerifiedHoldRetry\(storedEntry\)/);
    assert.doesNotMatch(src, /recoupClaimDesignationAction\(existing\) === 'block'/);
  });
  it('holds only a trusted-confirmed claim that contradicts a loss designation', () => {
    assert.strictEqual(capAction({ verifyAttempts: 2, verifiedSourceNeedsHuman: 'https://x' }), 'hold');
  });
  it("every recouped claim is the reconciler's to settle except a trusted-confirmed one against a loss label", () => {
    assert.strictEqual(awaitsReconciler({ verifyAttempts: 0 }), true);
    assert.strictEqual(awaitsReconciler({}), true);
    assert.strictEqual(awaitsReconciler({ verifyAttempts: MAX_VERIFY_ATTEMPTS }), true);
    assert.strictEqual(awaitsReconciler({ verifyAttempts: 0, verifiedSourceNeedsHuman: 'https://x' }), false);
    assert.strictEqual(awaitsReconciler(null), false);
  });
  it('the reconciler archives at the cap and apply leaves reconcilable claims unblocked (wiring)', () => {
    const rec = fs.readFileSync(new URL('../../scripts/reconcile-recoupment-claims.js', import.meta.url), 'utf8');
    assert.match(rec, /capAction\(entry\) === 'archive'/);
    assert.match(rec, /recordRejection\(archive,/);
    const apply = fs.readFileSync(new URL('../../scripts/apply-commercial-pending.js', import.meta.url), 'utf8');
    const waitAt = apply.indexOf('&& awaitsReconciler(entry)');
    const blockAt = apply.indexOf("noteBlocked(showId, 'recoupment claim: a person must confirm it against the cited source')");
    assert.ok(waitAt > 0 && blockAt > waitAt, 'the reconciler branch must come before the person-must-confirm block');
  });
});

describe('BRO-9400 the cap waits for the party-page vote', () => {
  const { capAction } = require('../../scripts/lib/recoupment-reconcile-gate');
  const row = { _recoupedClaim: true, recouped: true, recoupedSource: 'A co-producer: recouped. https://producer.example/show', verifyAttempts: 2 };
  it('waits while the party vote has not read the cited page', () => {
    assert.strictEqual(capAction(row), 'wait');
  });
  it('waits while a vote that lost a model is due again', () => {
    assert.strictEqual(capAction({ ...row, partyCheck: { at: '2026-12-01', reason: 'x', round: 1, retryDays: 1 } }), 'wait');
  });
  it('archives once the party vote has failed', () => {
    assert.strictEqual(capAction({ ...row, partyCheck: { at: '2026-12-01', reason: 'not-party', round: 1 } }), 'archive');
    assert.strictEqual(capAction({ ...row, partyCheck: { at: '2026-12-01', reason: 'split', round: 2 } }), 'archive');
  });
});

describe('BRO-9400 apply does not block a claim the party vote still owes', () => {
  const { awaitsReconciler } = require('../../scripts/lib/recoupment-reconcile-gate');
  it('at the cap but waiting for the party vote: not blocked for a person', () => {
    assert.strictEqual(awaitsReconciler({ _recoupedClaim: true, recouped: true, recoupedSource: 'https://producer.example/x', verifyAttempts: 2 }), true);
  });
});

describe('BRO-9400 review fixes', () => {
  const { capAction, PARTY_VOTE_WAIT_DAYS } = require('../../scripts/lib/recoupment-reconcile-gate');
  const trustedHost = [...TRUSTED_RECOUPMENT_HOSTS][0];
  it('a claim citing a trusted outlet never waits for the party vote (it never reads trusted pages)', () => {
    assert.strictEqual(capAction({ _recoupedClaim: true, recouped: true, recoupedSource: `https://${trustedHost}/a`, verifyAttempts: 2 }), 'archive');
  });
  it('the party-vote wait ends after PARTY_VOTE_WAIT_DAYS', () => {
    const now = Date.parse('2026-12-15T00:00:00Z');
    const row = { _recoupedClaim: true, recouped: true, recoupedSource: 'https://producer.example/x', verifyAttempts: 2 };
    assert.strictEqual(capAction({ ...row, lastVerifyAttemptAt: '2026-12-10T00:00:00Z' }, now), 'wait');
    assert.strictEqual(capAction({ ...row, lastVerifyAttemptAt: new Date(now - (PARTY_VOTE_WAIT_DAYS + 1) * 864e5).toISOString() }, now), 'archive');
  });
  it('a search outage is not an attempt, and the row keeps its other research (wiring)', () => {
    const fs = require('fs');
    const rec = fs.readFileSync(new URL('../../scripts/reconcile-recoupment-claims.js', import.meta.url), 'utf8');
    assert.match(rec, /if \(searchesAnswered === 0\) return \{ searchOutage: true \};/);
    assert.match(rec, /if \(result && result\.searchOutage\)/);
    assert.match(rec, /gate\.carriesNoFigures\(rest\)/);
  });
});
