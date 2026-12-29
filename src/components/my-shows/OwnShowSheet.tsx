'use client';
/**
 * Add or correct a show the catalogs don't have (BRO-10232). Only the name is
 * required. The caller saves it and carries on with its own next step.
 */
import { useState, type FormEvent } from 'react';
import { Modal, ModalCloseButton } from '@/components/show-cards';
import { OWN_CITY_MAX, OWN_TITLE_MAX, OWN_VENUE_MAX, cleanOwnShow, type OwnShowFields } from '@/lib/own-shows';

const inputClass =
  'ph-mask ph-no-capture w-full h-12 px-3.5 text-base bg-white/[0.05] border border-white/10 rounded-lg text-white placeholder-fg-placeholder focus:outline-none focus:border-brand/50 focus:ring-1 focus:ring-brand/30';

const FIELDS = [
  { key: 'title', label: 'Show', placeholder: 'Name of the show', max: OWN_TITLE_MAX },
  { key: 'venue', label: 'Theater', placeholder: 'e.g. Northwood High School', max: OWN_VENUE_MAX },
  { key: 'city', label: 'City', placeholder: 'e.g. Chicago', max: OWN_CITY_MAX },
] as const;

export default function OwnShowSheet({
  mode = 'add',
  initial,
  submitLabel,
  onSubmit,
  onClose,
}: {
  mode?: 'add' | 'edit';
  initial: { title: string; venue?: string | null; city?: string | null };
  submitLabel: string;
  /** Throws on failure: the sheet stays open with what was typed. */
  onSubmit: (fields: OwnShowFields) => Promise<void>;
  onClose: () => void;
}) {
  const [values, setValues] = useState({ title: initial.title, venue: initial.venue ?? '', city: initial.city ?? '' });
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const fields = cleanOwnShow(values);
  const heading = mode === 'add' ? 'Add a show yourself' : 'Edit show details';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!fields || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      await onSubmit(fields);
    } catch {
      setFailed(true);
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} bottomSheet maxWidth="sm" closeOnBackdrop={!saving} closeOnEscape={!saving} ariaLabel={heading}>
      <form className="p-card-lg" data-testid="own-show-sheet" onSubmit={submit}>
        <div className="flex items-start justify-between gap-3 mb-4">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-white">{heading}</h2>
            <p className="text-sm text-gray-400 mt-0.5">Only you can see it.</p>
          </div>
          {/* As with Escape and the backdrop: closing mid-save would not stop it. */}
          <ModalCloseButton onClick={() => { if (!saving) onClose(); }} />
        </div>
        {FIELDS.map(({ key, label, placeholder, max }) => (
          <label key={key} className="block mb-4">
            <span className="block text-xs font-medium text-gray-400 mb-1">
              {label}
              {key !== 'title' && <span className="text-fg-muted"> (optional)</span>}
            </span>
            <input
              type="text"
              value={values[key]}
              maxLength={max}
              placeholder={placeholder}
              disabled={saving}
              onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
              className={inputClass}
              autoComplete="off"
              data-1p-ignore
              data-lpignore="true"
              data-testid={`own-show-${key}`}
            />
          </label>
        ))}
        {failed && (
          <p role="alert" className="text-sm text-score-skip mb-3">
            Could not save. Please try again.
          </p>
        )}
        <button type="submit" disabled={!fields || saving} className="btn-primary w-full min-h-[48px] text-base disabled:opacity-50 disabled:cursor-not-allowed">
          {saving ? 'Saving…' : submitLabel}
        </button>
      </form>
    </Modal>
  );
}
