// BRO-9181: the footer's bottom stack mixed centered and left-aligned bands,
// and pitched "Your theater record, free / Go to My Shows" to people who were
// already signed in. These guard both.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { footerSignupLayout } from '../../src/lib/footer-signup-layout.ts';

describe('footerSignupLayout', () => {
  test('new signed-out visitor sees both offers', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: false, signedIn: false, accountsEnabled: true }), { boxes: ['email', 'account'], confirmation: false, pending: false });
  });
  test('on the list, signed out: confirmation plus account offer only', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: true, signedIn: false, accountsEnabled: true }), { boxes: ['account'], confirmation: true, pending: false });
  });
  test('signed in, not on the list: email offer only, never an account pitch', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: false, signedIn: true, accountsEnabled: true }), { boxes: ['email'], confirmation: false, pending: false });
  });
  test('signed in and on the list: just the confirmation line', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: true, signedIn: true, accountsEnabled: true }), { boxes: [], confirmation: true, pending: false });
  });
  test('subscription not read yet: email slot kept but pending, no confirmation (BRO-9347)', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: null, signedIn: false, accountsEnabled: true }), { boxes: ['email', 'account'], confirmation: false, pending: true });
  });
  test('accounts off: no account box', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: false, signedIn: false, accountsEnabled: false }).boxes, ['email']);
  });
});

describe('footer bands stay centered', () => {
  // Each component that draws a band in the footer's bottom stack must center
  // its own content, so one left-aligned box can't slip back in.
  const FILES = [
    'src/components/FooterSignupBand.tsx',
    'src/components/FooterEmailCapture.tsx',
    'src/components/FooterAccountBox.tsx',
  ];
  for (const f of FILES) {
    test(`${f} centers its content`, () => {
      const src = readFileSync(f, 'utf8');
      const roots = [...src.matchAll(/return \(\s*<div className="([^"]+)"/g)].map((m) => m[1]);
      assert.ok(roots.length > 0, `no root <div> found in ${f}`);
      for (const cls of roots) assert.match(cls, /\btext-center\b/, `${f} root "${cls}" is not centered`);
    });
  }
  test('the account box never shows to a signed-in visitor', () => {
    const src = readFileSync('src/components/FooterAccountBox.tsx', 'utf8');
    assert.match(src, /\(!loading && isAuthenticated\)\) return null/);
  });
});

// BRO-9347: returning subscribers saw the sign-up form (footer) and the "Join"
// button (header) flash on every page load, because subscribed state started
// as false and only became true after the effect read localStorage. Any state
// filled from isFormspreeSubscribed() after mount must start as "unknown".
describe('subscription state is unknown until read', () => {
  const walk = (d, out = []) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p, out); else if (/\.tsx?$/.test(n)) out.push(p); } return out; };
  // Reviewed exceptions: the boolean is paired with a "read for this market"
  // state that consumers must check (useFormspreeCapture.subscriptionKnown).
  const PAIRED = { 'src/hooks/useFormspreeCapture.ts': ['setIsSubscribed'] };
  test('no useState(false) is later set from isFormspreeSubscribed()', () => {
    const offenders = [];
    for (const f of walk('src')) {
      const src = readFileSync(f, 'utf8');
      // Any setter whose argument involves the storage read: direct, negated,
      // or via a local (const v = isFormspreeSubscribed(...); setX(v)).
      const locals = [...src.matchAll(/(?:const|let)\s+(\w+)\s*=\s*!*\s*isFormspreeSubscribed\(/g)].map((m) => m[1]);
      const argRe = new RegExp(`\\b(set\\w+)\\(([^;\\n]*\\b(?:isFormspreeSubscribed${locals.map((l) => '|' + l).join('')})\\b[^;\\n]*)\\)`, 'g');
      for (const m of src.matchAll(argRe)) {
        const setter = m[1];
        const decl = new RegExp(`\\[\\s*\\w+\\s*,\\s*${setter}\\s*\\]\\s*=\\s*useState(?:<[^>]*>)?\\(\\s*false\\s*\\)`);
        if (!decl.test(src)) continue;
        if ((PAIRED[f.split(/[\\/]/).join('/')] || []).includes(setter)) continue;
        offenders.push(`${f}: ${setter}`);
      }
    }
    assert.deepEqual([...new Set(offenders)], []);
  });
  test('subscriptionKnown is tied to the market it was read for', () => {
    const src = readFileSync('src/hooks/useFormspreeCapture.ts', 'utf8');
    assert.match(src, /const subscriptionKnown = checkedMarket === market;/);
    assert.match(src, /setCheckedMarket\(market\)/);
  });
  test('the header button stays hidden until the subscription is known', () => {
    const src = readFileSync('src/components/HeaderSubscribeButton.tsx', 'utf8');
    assert.match(src, /!subscriptionKnown \|\|/);
  });
});
