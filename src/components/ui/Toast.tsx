'use client';

import { useState, useEffect, useCallback, createContext, useContext, type ReactNode } from 'react';
import { ACCOUNT_GONE_EVENT, ACCOUNT_GONE_MESSAGE } from '@/lib/supabase-rest';

type ToastType = 'success' | 'error' | 'info';

interface ToastMessage {
  id: number;
  type: ToastType;
  message: string | ReactNode;
  group?: string;
}

interface ToastContextValue {
  /** A toast with a `group` takes the place of the one before it in that group, so fast taps never stack outdated messages. */
  showToast: (message: string | ReactNode, type?: ToastType, group?: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

let toastId = 0;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const showToast = useCallback((message: string | ReactNode, type: ToastType = 'success', group?: string) => {
    const id = ++toastId;
    setToasts(prev => [...prev.filter(t => !group || t.group !== group), { id, type, message, group }]);
  }, []);

  const removeToast = useCallback((id: number) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  }, []);

  useEffect(() => {
    const onAccountGone = () => showToast(ACCOUNT_GONE_MESSAGE, 'error');
    window.addEventListener(ACCOUNT_GONE_EVENT, onAccountGone);
    return () => window.removeEventListener(ACCOUNT_GONE_EVENT, onAccountGone);
  }, [showToast]);

  return (
    <ToastContext.Provider value={{ showToast }}>
      {children}
      {/* Toast container */}
      <div className="fixed bottom-4 inset-x-4 sm:inset-x-auto sm:right-4 z-[100] flex flex-col items-stretch sm:items-end gap-2 pointer-events-none">
        {toasts.map(toast => (
          <ToastItem key={toast.id} toast={toast} onDismiss={removeToast} />
        ))}
      </div>
    </ToastContext.Provider>
  );
}

function ToastItem({ toast, onDismiss }: { toast: ToastMessage; onDismiss: (id: number) => void }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    // Animate in
    requestAnimationFrame(() => setVisible(true));

    // Auto-dismiss after 5s
    const timer = setTimeout(() => {
      setVisible(false);
      setTimeout(() => onDismiss(toast.id), 300);
    }, 5000);

    return () => clearTimeout(timer);
  }, [toast.id, onDismiss]);

  // Light bar with dark ink (BRO-9700): the owner found the old green/red/blue
  // pills hard to see. Errors keep a red alert icon; the bar itself never changes color.
  const icon = toast.type === 'error' ? (
    <svg viewBox="0 0 24 24" className="w-4 h-4 shrink-0 text-toast-error" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" aria-hidden="true">
      <path d="M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zm0 4.5v6m0 3.2v.3" />
    </svg>
  ) : (
    <svg viewBox="0 0 24 24" className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" strokeWidth={2.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );

  return (
    <div
      className={`pointer-events-auto flex items-center gap-2 px-4 py-3 rounded-[14px] bg-toast text-toast-ink text-sm font-semibold shadow-lg shadow-black/40 transition-all duration-300 ${
        visible ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
      }`}
    >
      {icon}
      {/* Links and buttons inside a message take the action color here, so callers cannot drift (BRO-9700). */}
      <span className="flex-1 min-w-0 [&_a]:!text-toast-action [&_button]:!text-toast-action [&_a:hover]:opacity-80 [&_button:hover]:opacity-80">{toast.message}</span>
      <button
        onClick={() => {
          setVisible(false);
          setTimeout(() => onDismiss(toast.id), 300);
        }}
        className="ml-2 shrink-0 -m-1 p-1 text-toast-ink/70 hover:text-toast-ink transition-colors text-sm"
        aria-label="Dismiss"
      >
        ✕
      </button>
    </div>
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}

const NOOP_TOAST = { showToast: () => {} };

/** Safe version that returns a no-op when outside ToastProvider */
export function useToastSafe() {
  const context = useContext(ToastContext);
  return context || NOOP_TOAST;
}
