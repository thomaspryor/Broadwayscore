'use client';

import { useEffect, useId } from 'react';
import { useFocusTrap } from '@/lib/hooks/useFocusTrap';
import { FILTER_GROUPS, groupsForCategory, type MultiGroupConfig, type SingleGroupConfig } from './filter-ui-config';
import { FilterPillGroup } from './FilterPillGroup';
import { FilterSinglePillGroup } from './FilterSinglePillGroup';
import { TimePeriodSection } from './TimePeriodSection';
import { useIsOperaDomain } from '@/hooks/useIsOperaDomain';
import type { DateRange } from '@/lib/tony-seasons';
import { PANEL_SORT_DEFS, isPanelSort, type PanelSort } from '@/lib/panel-sorts';

interface FilterPanelProps {
  isOpen: boolean;
  onClose: () => void;
  selectedByGroup: Record<string, ReadonlySet<string>>;
  onToggle: (paramKey: string, id: string) => void;
  /** Per-page single-select groups (Type, Status). Rendered above multi-select groups. */
  singleGroups?: SingleGroupConfig[];
  singleValueByGroup?: Record<string, string>;
  onSetSingleValue?: (paramKey: string, value: string) => void;
  dateRanges: DateRange[];
  onDateRangesChange: (ranges: DateRange[] | ((prev: DateRange[]) => DateRange[])) => void;
  onClearAll: () => void;
  resultCount: number;
  /** Multi-select groups to render (usePanelFilters' filterGroups, which carry the market's tier labels). */
  groups?: MultiGroupConfig[];
  /** Extra panel sorts (BRO-8901): the page's current sort and a setter (null = back to default). Omit to hide the Sort section. */
  panelSort?: { value: string; onChange: (sort: PanelSort | null) => void };
}

/**
 * Bottom-sheet on mobile (<640px), popover on desktop (>=640px).
 * Wraps focus, dismisses on Esc, applies live (no separate Apply button —
 * the bottom button shows the result count and acts as a confirm/close).
 */
export function FilterPanel({
  isOpen,
  onClose,
  selectedByGroup,
  onToggle,
  singleGroups,
  singleValueByGroup,
  onSetSingleValue,
  dateRanges,
  onDateRangesChange,
  onClearAll,
  resultCount,
  groups = groupsForCategory(FILTER_GROUPS),
  panelSort,
}: FilterPanelProps) {
  const headingId = useId();
  const containerRef = useFocusTrap<HTMLDivElement>(isOpen);
  const isOperaHost = useIsOperaDomain();

  useEffect(() => {
    if (!isOpen) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    // Lock body scroll while open (mobile sheet)
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <>
      {/* Backdrop */}
      <div
        className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm sm:bg-black/30"
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Sheet (mobile) / Popover (desktop) */}
      <div
        ref={containerRef}
        id="advanced-filter-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={headingId}
        className={[
          // Mobile: full-width bottom sheet
          'fixed bottom-0 left-0 right-0 z-50 max-h-[78vh] flex flex-col',
          'bg-surface-raised border-t border-white/10 rounded-t-2xl shadow-[0_-10px_40px_rgba(0,0,0,0.5)]',
          // Desktop: centered popover
          'sm:bottom-auto sm:top-24 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 sm:w-[420px] sm:max-h-[80vh] sm:rounded-2xl sm:border sm:shadow-2xl',
          'animate-in slide-in-from-bottom-4 sm:slide-in-from-top-2 duration-200',
        ].join(' ')}
      >
        {/* Drag handle (mobile) */}
        <div className="sm:hidden w-9 h-1 bg-white/15 rounded-full mx-auto mt-2 mb-1 flex-shrink-0" aria-hidden="true" />

        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-white/5 flex-shrink-0">
          <h2 id={headingId} className="text-base font-bold text-white">Filters</h2>
          <button
            type="button"
            onClick={onClearAll}
            className="text-sm text-gray-400 hover:text-white"
          >
            Reset
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-2">
          {/* Single-select groups (Type, Status) — render at top.
              advancedOnly options (e.g. Opera) are hidden everywhere by default
              and only shown on the matching brand domain (operascorecard.com).
              Server-render hides them; client hydration reveals them after the
              hostname check resolves. */}
          {singleGroups?.map((group) => {
            const visibleOptions = group.options.filter(
              (o) => !o.advancedOnly || (o.id === 'opera' && isOperaHost),
            );
            return (
              <div key={group.paramKey} className="py-3 border-b border-white/5">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-fg-muted mb-2.5">
                  {group.label}
                </h3>
                <FilterSinglePillGroup
                  options={visibleOptions.map((o) => ({ value: o.id, label: o.label }))}
                  value={singleValueByGroup?.[group.paramKey] ?? group.defaultValue}
                  onChange={(v) => onSetSingleValue?.(group.paramKey, v)}
                  ariaLabel={`${group.label} filter`}
                />
              </div>
            );
          })}

          {/* Multi-select groups */}
          {groups.map((group, idx) => (
            <div key={group.paramKey}>
              <div className="py-3 border-b border-white/5">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-fg-muted mb-2.5">
                  {group.label}
                </h3>
                <FilterPillGroup
                  options={group.options.map((o) => ({ value: o.id, label: o.label }))}
                  selected={selectedByGroup[group.paramKey] ?? new Set()}
                  onToggle={(id) => onToggle(group.paramKey, id)}
                  ariaLabel={`${group.label} filters`}
                />
              </div>
              {/* Insert Time period after Production (idx 0) */}
              {idx === 0 && (
                <div className="py-3 border-b border-white/5">
                  <h3 className="text-[11px] font-bold uppercase tracking-wider text-fg-muted mb-2.5">
                    Time period
                  </h3>
                  <TimePeriodSection dateRanges={dateRanges} onChange={onDateRangesChange} />
                </div>
              )}
            </div>
          ))}

          {/* Extra sort that is too niche for the inline SORT bar (BRO-8901); last, below the filters. */}
          {panelSort && (
            <div className="py-3">
              <h3 className="text-[11px] font-bold uppercase tracking-wider text-fg-muted mb-2.5">
                Sort
              </h3>
              <FilterPillGroup
                options={PANEL_SORT_DEFS.map((d) => ({ value: d.value, label: d.label }))}
                selected={isPanelSort(panelSort.value) ? new Set([panelSort.value]) : new Set<string>()}
                onToggle={(id) => panelSort.onChange(id === panelSort.value || !isPanelSort(id) ? null : id)}
                ariaLabel="Extra sort options"
              />
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex-shrink-0 px-5 py-3 border-t border-white/5 bg-surface-raised">
          <button
            type="button"
            onClick={onClose}
            className="w-full bg-cta text-white text-shadow-cta font-bold py-3.5 rounded-xl text-sm tracking-wide shadow-glow-sm hover:bg-cta-hover transition-colors"
          >
            Show {resultCount} {resultCount === 1 ? 'show' : 'shows'}
          </button>
        </div>
      </div>
    </>
  );
}
