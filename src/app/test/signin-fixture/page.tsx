'use client';

import SignInModal from '@/components/auth/SignInModal';

/**
 * Visual fixture for the sign-in box (BRO-8203): the box open over a plain
 * page, so visual QA can capture it without the ?signin=1 link (which strips
 * itself from the address bar). Nothing here signs anyone in. Guarded by /test.
 */
export default function SignInFixture() {
  return (
    <main className="bg-surface min-h-screen">
      <SignInModal
        isOpen
        onClose={() => {}}
        onSignIn={() => {}}
        onSendEmailCode={async () => ({ error: 'Fixture only' })}
        onVerifyEmailCode={async () => ({ error: 'Fixture only' })}
      />
    </main>
  );
}
