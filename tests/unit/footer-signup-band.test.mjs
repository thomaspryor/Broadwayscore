// BRO-9181: the footer's bottom stack mixed centered and left-aligned bands,
// and pitched "Your theater record, free / Go to My Shows" to people who were
// already signed in. These guard both.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { footerSignupLayout } from '../../src/lib/footer-signup-layout.ts';

describe('footerSignupLayout', () => {
  test('new signed-out visitor sees both offers', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: false, signedIn: false, accountsEnabled: true }), { boxes: ['email', 'account'], confirmation: false });
  });
  test('on the list, signed out: confirmation plus account offer only', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: true, signedIn: false, accountsEnabled: true }), { boxes: ['account'], confirmation: true });
  });
  test('signed in, not on the list: email offer only, never an account pitch', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: false, signedIn: true, accountsEnabled: true }), { boxes: ['email'], confirmation: false });
  });
  test('signed in and on the list: just the confirmation line', () => {
    assert.deepEqual(footerSignupLayout({ subscribed: true, signedIn: true, accountsEnabled: true }), { boxes: [], confirmation: true });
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
