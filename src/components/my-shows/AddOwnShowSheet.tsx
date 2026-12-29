'use client';
/**
 * Add a show the catalogs don't have (BRO-10232). Name required; theater and
 * city optional. The caller saves it and carries on with its own next step.
 */
import { useState } from 'react';
import Modal from '@/components/show-cards/Modal';

export interface OwnShowFields {
  title: string;
  venue: string;
  city: string;
}

const inputClass =
  'ph-mask w-full px-3 py-2.5 text-base bg-white/[0.05] border border-white/10 rounded-lg text-white placeholder-fg-placeholder focus:outline-none focus:border-brand/50 focus:ring-1 focus:ring-brand/30';

export default function AddOwnShowSheet({
  initialTitle,
  submitLabel,
  onSubmit,
  onClose,
}: {
  initialTitle: string;
  submitLabel: string;
  /** Throws on failure: the sheet stays open with what was typed. */
  onSubmit: (f: OwnShowFields) => Promise<void>;
  onClose: () => void;
}) {
  const [f, setF] = useState<OwnShowFields>({ title: initialTitle, venue: '', city: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const title = f.title.trim();
  const field = (key: keyof OwnShowFields, label: string, placeholder: string, optional: boolean) => (
    <label className="block mb-3">
      <span className="block text-xs font-medium text-gray-400 mb-1">
        {label} {optional && <span className="text-fg-muted">(optional)</span>}
      </span>
      <input
        type="text"
        value={f[key]}
        maxLength={120}
        placeholder={placeholder}
        onChange={(e) => setF((p) => ({ ...p, [key]: e.target.value }))}
        className={inputClass}
        autoComplete="off"
        data-testid={`own-show-${key}`}
      />
    </label>
  );
  return (
    <Modal isOpen onClose={onClose} bottomSheet maxWidth="sm" closeOnBackdrop={!saving} closeOnEscape={!saving} ariaLabel="Add your own show">
      <form
        className="p-card-lg"
        data-testid="own-show-sheet"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!title || saving) return;
          setSaving(true);
          setError(false);
          try {
            await onSubmit({ title, venue: f.venue.trim(), city: f.city.trim() });
          } catch {
            setError(true);
            setSaving(false);
          }
        }}
      >
        <h2 className="text-lg font-bold text-white">Add your own show</h2>
        <p className="text-sm text-gray-400 mt-1 mb-4">For a show we don&apos;t have. Only you will see it.</p>
        {field('title', 'Show', 'Name of the show', false)}
        {field('venue', 'Theater', 'Where you saw it', true)}
        {field('city', 'City', 'e.g. Chicago', true)}
        {error && <p role="alert" className="text-xs text-score-skip mb-3">Could not save. Please try again.</p>}
        <div className="flex items-center gap-2 mt-4">
          <button type="submit" disabled={!title || saving} className="btn-primary text-sm disabled:opacity-50">
            {saving ? 'Saving…' : submitLabel}
          </button>
          <button type="button" onClick={onClose} disabled={saving} className="px-4 py-2 text-sm font-medium text-gray-400 hover:text-white">
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
