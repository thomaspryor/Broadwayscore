/**
 * What the footer signup band shows for a visitor (BRO-9181). Pure so the
 * rule is tested: never pitch something the visitor already has.
 */
export type FooterSignupBox = 'email' | 'account';

export function footerSignupLayout(s: {
  subscribed: boolean;
  signedIn: boolean;
  accountsEnabled: boolean;
}): { boxes: FooterSignupBox[]; confirmation: boolean } {
  const boxes: FooterSignupBox[] = [];
  if (!s.subscribed) boxes.push('email');
  if (s.accountsEnabled && !s.signedIn) boxes.push('account');
  return { boxes, confirmation: s.subscribed };
}
