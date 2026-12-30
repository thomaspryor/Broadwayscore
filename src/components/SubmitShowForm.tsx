'use client';

import { Suspense, useCallback, useEffect, useRef, useState, FormEvent, ReactNode } from 'react';
import { useSearchParams } from 'next/navigation';
import { getFirstInvalidField } from '@/lib/feedback-form-validation';
import { useShowThanks } from '@/hooks/useShowThanks';
import { RUN_KINDS, SHOW_SUBMISSION_FIELDS, toFeedbackFields } from '@/lib/show-submission';

type FormStatus = 'idle' | 'submitting' | 'success' | 'error';
const NAMES = ['show', 'kind', 'venue', 'when', 'link', 'email'] as const;
type FieldName = (typeof NAMES)[number];
const EMPTY = { show: '', kind: '', venue: '', when: '', link: '', email: '' };

const inputClasses = 'w-full px-4 py-3 bg-surface-overlay border border-white/10 rounded-lg text-white placeholder:text-fg-muted focus:ring-2 focus:ring-purple-500 focus:border-transparent';

/** Reads ?title= on its own, so the form itself is still in the page before scripts run. */
function TitleFromUrl({ onTitle }: { onTitle: (title: string) => void }) {
  const title = useSearchParams()?.get('title')?.trim();
  useEffect(() => { if (title) onTitle(title); }, [title, onTitle]);
  return null;
}

/** "Submit a show": asks for a show we don't list. Goes through /api/feedback, like every reader message. */
export default function SubmitShowForm() {
  const [values, setValues] = useState<Record<FieldName, string>>(EMPTY);
  const [status, setStatus] = useState<FormStatus>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  const [invalid, setInvalid] = useState<{ name: string; message: string } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const submittingRef = useRef(false);
  const thanksRef = useShowThanks(status === 'success');

  // Search links here with what the reader typed, also while this page is already open.
  const takeTitle = useCallback((title: string) => {
    setValues((v) => ({ ...v, show: title.slice(0, 150) }));
    setStatus((s) => (s === 'submitting' ? s : 'idle'));
  }, []);

  useEffect(() => {
    if (!invalid) return;
    const target = formRef.current?.querySelector<HTMLElement>(`[name="${invalid.name}"]`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target?.focus({ preventScroll: true });
  }, [invalid]);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submittingRef.current) return;
    const bad = getFirstInvalidField(values, SHOW_SUBMISSION_FIELDS);
    if (bad) {
      setInvalid({ name: bad.name, message: bad.message });
      return;
    }
    setInvalid(null);
    setErrorMessage('');
    setStatus('submitting');
    submittingRef.current = true;
    const data = new FormData();
    for (const [k, v] of Object.entries(toFeedbackFields(values))) data.set(k, v);
    data.set('_gotcha', String(new FormData(e.currentTarget).get('_gotcha') || ''));
    try {
      const res = await fetch('/api/feedback', { method: 'POST', body: data, headers: { Accept: 'application/json' } });
      if (res.ok) {
        setStatus('success');
      } else {
        const json = await res.json().catch(() => null);
        setStatus('error');
        setErrorMessage(json?.errors?.[0]?.message || 'Something went wrong. Please try again.');
      }
    } catch {
      setStatus('error');
      setErrorMessage('Network error. Please check your connection and try again.');
    } finally {
      submittingRef.current = false;
    }
  }

  // Beside the thank-you as well as the form: mounted anew there, it would put the form straight back.
  const withTitle = (view: ReactNode) => (
    <>
      <Suspense fallback={null}><TitleFromUrl onTitle={takeTitle} /></Suspense>
      {view}
    </>
  );

  if (status === 'success') {
    return withTitle(
      <div className="text-center py-8" role="status">
        <h2 ref={thanksRef} tabIndex={-1} className="text-2xl font-bold text-white mb-2 outline-none">Thank you!</h2>
        <p className="text-gray-400 mb-6">
          We&apos;ll check {values.show.trim()} and add it if we can confirm it.
        </p>
        <button
          type="button"
          onClick={() => { setValues({ ...EMPTY, email: values.email }); setStatus('idle'); }}
          className="text-brand hover:text-brand-hover font-medium"
        >
          Submit another show
        </button>
      </div>
    );
  }

  const field = (name: FieldName) => ({
    id: name,
    name,
    value: values[name],
    onChange: (e: { target: { value: string } }) => {
      const { value } = e.target;
      setValues((v) => ({ ...v, [name]: value }));
      setInvalid((i) => (i?.name === name ? null : i));
    },
    className: `${inputClasses} ${invalid?.name === name ? 'border-red-500 ring-2 ring-red-500/50' : ''}`,
    'aria-invalid': invalid?.name === name ? true : undefined,
    'aria-describedby': `${name}-error`,
  });
  const error = (name: FieldName) => (
    <p id={`${name}-error`} role="alert" className="mt-1.5 text-sm text-red-400 empty:hidden">
      {invalid?.name === name ? invalid.message : ''}
    </p>
  );
  const label = 'block text-sm font-semibold text-gray-200 mb-2';
  const star = <span className="text-red-500">*</span>;
  const optional = <span className="text-fg-muted font-normal">(optional)</span>;

  return withTitle(
    <form ref={formRef} onSubmit={handleSubmit} noValidate className="space-y-6">
      <div>
        <label htmlFor="show" className={label}>Show name {star}</label>
        <input type="text" required maxLength={150} autoComplete="off" {...field('show')} />
        {error('show')}
      </div>

      <div>
        <label htmlFor="kind" className={label}>Where it plays {star}</label>
        <select required {...field('kind')}>
          <option value="" disabled>Choose one...</option>
          {RUN_KINDS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
        </select>
        {error('kind')}
      </div>

      <div>
        <label htmlFor="venue" className={label}>Theater and city {star}</label>
        <input type="text" required maxLength={200} placeholder="For a tour, any stop" {...field('venue')} />
        {error('venue')}
      </div>

      <div>
        <label htmlFor="when" className={label}>Dates {optional}</label>
        <input type="text" maxLength={120} placeholder="Feb 3 to Mar 21, 2027" {...field('when')} />
        {error('when')}
      </div>

      <div>
        <label htmlFor="link" className={label}>Link {optional}</label>
        <input type="url" inputMode="url" maxLength={500} placeholder="Theater, ticket or news page" {...field('link')} />
        {error('link')}
        <p className="mt-1 text-xs text-fg-muted">The fastest way for us to confirm it</p>
      </div>

      <div>
        <label htmlFor="email" className={label}>Email {optional}</label>
        <input type="email" autoComplete="email" maxLength={254} placeholder="you@example.com" {...field('email')} />
        {error('email')}
        <p className="mt-1 text-xs text-fg-muted">Only if you&apos;d like a reply</p>
      </div>

      <input type="text" name="_gotcha" style={{ display: 'none' }} tabIndex={-1} autoComplete="off" />

      {status === 'error' && (
        <div role="alert" className="p-4 bg-red-500/10 border border-red-500/20 rounded-lg text-red-400 text-sm">{errorMessage}</div>
      )}

      <button
        type="submit"
        disabled={status === 'submitting'}
        className="w-full sm:w-auto px-8 py-3 bg-cta text-white text-shadow-cta font-semibold rounded-lg hover:bg-cta-hover transition-all shadow-lg hover:shadow-xl disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {status === 'submitting' ? 'Sending...' : 'Submit show'}
      </button>
    </form>
  );
}
