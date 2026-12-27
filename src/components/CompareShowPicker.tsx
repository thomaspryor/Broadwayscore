'use client';

import { searchResultYear } from '@/lib/search-year';
import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useShowSearch } from '@/hooks/useShowSearch';
import { searchPillMarket } from '../../scripts/lib/market-badge';
import ShowImage from '@/components/ShowImage';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';
import { showStatusLabel } from '@/lib/show-status-label';

interface SearchShow {
  id: string;
  title: string;
  slug: string;
  status: string;
  venue?: string;
  od?: string;
  pd?: string;
  images?: { thumbnail?: string };
  category?: string;
  /** 'opera' for operas only (search-shows.json, BRO-7313). */
  type?: string;
  year?: string;
}

const SEARCH_KEYS = [
  { name: 'title', weight: 0.8 },
  { name: 'venue', weight: 0.2 },
];

function ShowInput({
  label,
  id,
  value,
  onChange,
  onSelect,
  results,
  showResults,
  onFocus,
}: {
  label: string;
  id: string;
  value: string;
  onChange: (q: string) => void;
  onSelect: (show: SearchShow) => void;
  results: SearchShow[];
  showResults: boolean;
  onFocus: () => void;
}) {
  return (
    <div className="relative flex-1">
      <label htmlFor={id} className="block text-xs text-gray-400 font-medium mb-1">{label}</label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={e => onChange(e.target.value)}
        onFocus={onFocus}
        placeholder="Type a show name..."
        className="w-full px-3 py-2.5 rounded-lg bg-surface-overlay border border-white/10 text-white text-sm placeholder:text-fg-muted focus:outline-none focus:border-brand/50 focus:ring-1 focus:ring-brand/30"
        autoComplete="off"
      />
      {showResults && results.length > 0 && (
        <div data-popover className="absolute z-[80] top-full mt-1 w-full sm:w-80 bg-surface-raised border border-white/10 rounded-lg shadow-xl max-h-72 overflow-y-auto">
          {results.map(show => {
            const year = searchResultYear(show);
            const market = searchPillMarket(show.category, show.type === 'opera');
            return (
              <button
                key={show.id}
                type="button"
                onMouseDown={e => e.preventDefault()}
                onClick={() => onSelect(show)}
                className="w-full text-left px-3 py-2 hover:bg-white/5 transition-colors flex items-center gap-2.5"
              >
                {show.images?.thumbnail ? (
                  <ShowImage sources={[show.images.thumbnail]} alt="" sizes="36px" className="w-9 h-9 rounded object-cover flex-shrink-0" fallback={<div className="w-9 h-9 rounded overflow-hidden flex-shrink-0"><PosterPlaceholder className="bg-white/10" /></div>} />
                ) : (
                  <div className="w-9 h-9 rounded overflow-hidden flex-shrink-0"><PosterPlaceholder className="bg-white/10" /></div>
                )}
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-medium text-white truncate">{show.title}</div>
                  <div className="text-[10px] text-fg-muted flex items-center gap-1.5">
                    {showStatusLabel(show.status) && (
                      <span className={`px-1 py-0.5 rounded font-medium ${
                        show.status === 'open' ? 'bg-green-500/20 text-green-400' :
                        show.status === 'previews' ? 'bg-yellow-500/20 text-yellow-400' :
                        'bg-gray-500/20 text-gray-400'
                      }`}>
                        {showStatusLabel(show.status)}
                      </span>
                    )}
                    <span className={`px-1 py-0.5 rounded font-medium ${
                      market === 'opera' ? 'bg-indigo-500/20 text-indigo-400' :
                      market === 'west-end' ? 'bg-purple-500/20 text-purple-400' :
                      market === 'off-west-end' ? 'bg-purple-500/20 text-purple-400' :
                      market === 'off-broadway' ? 'bg-indigo-500/20 text-indigo-400' :
                      'bg-blue-500/20 text-blue-400'
                    }`}>
                      {market === 'opera' ? 'Opera' :
                       market === 'west-end' ? 'West End' :
                       market === 'off-west-end' ? 'Off-West End' :
                       market === 'off-broadway' ? 'Off-Bway' : 'Broadway'}
                    </span>
                    {year && <span className="text-fg-muted">{year}</span>}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default function CompareShowPicker() {
  const router = useRouter();
  const searchA = useShowSearch<SearchShow>({ keys: SEARCH_KEYS, limit: 12 });
  const searchB = useShowSearch<SearchShow>({ keys: SEARCH_KEYS, limit: 12 });

  const [queryA, setQueryA] = useState('');
  const [queryB, setQueryB] = useState('');
  const [selectedA, setSelectedA] = useState<SearchShow | null>(null);
  const [selectedB, setSelectedB] = useState<SearchShow | null>(null);
  const [focusedField, setFocusedField] = useState<'a' | 'b' | null>(null);

  // Close dropdown on click outside
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest('[data-compare-picker]')) {
        setFocusedField(null);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  // Broadway-first sorting + exclude other selection
  const sortAndFilter = (results: SearchShow[], exclude?: string): SearchShow[] => {
    return results
      .filter(s => s.slug !== exclude)
      .sort((a, b) => {
        const aIsBway = !a.category || a.category === 'broadway' ? 0 : 1;
        const bIsBway = !b.category || b.category === 'broadway' ? 0 : 1;
        return aIsBway - bIsBway;
      })
      .slice(0, 8);
  };

  // Sync queries into the shared hooks
  useEffect(() => { searchA.setQuery(queryA); }, [queryA]);
  useEffect(() => { searchB.setQuery(queryB); }, [queryB]);

  const resultsA = sortAndFilter(searchA.results, selectedB?.slug);
  const resultsB = sortAndFilter(searchB.results, selectedA?.slug);

  const handleSelectA = (show: SearchShow) => {
    setSelectedA(show);
    setQueryA(show.title);
    setFocusedField(null);
  };

  const handleSelectB = (show: SearchShow) => {
    setSelectedB(show);
    setQueryB(show.title);
    setFocusedField(null);
  };

  const canCompare = selectedA && selectedB && selectedA.slug !== selectedB.slug;

  const handleCompare = () => {
    if (!canCompare) return;
    router.push(`/compare/${selectedA!.slug}-vs-${selectedB!.slug}`);
  };

  return (
    <div className="card p-5 sm:p-7 mb-8 border-brand/20" data-compare-picker>
      <h2 className="font-bold text-white text-xl mb-1">Compare Any Two Shows</h2>
      <p className="text-gray-400 text-sm mb-5">Hamilton vs Wicked? Type any two shows to see which critics prefer.</p>

      <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-end" onFocus={() => { searchA.ensureData(); searchB.ensureData(); }}>
        <ShowInput
          label="Show 1"
          id="compare-show-a"
          value={queryA}
          onChange={q => { setQueryA(q); setSelectedA(null); }}
          onSelect={handleSelectA}
          results={resultsA}
          showResults={focusedField === 'a' && !selectedA && queryA.length >= 2}
          onFocus={() => setFocusedField('a')}
        />

        <div className="hidden sm:flex items-center pb-2">
          <span className="px-2 py-1 rounded-full bg-brand/20 text-brand text-xs font-bold">VS</span>
        </div>

        <ShowInput
          label="Show 2"
          id="compare-show-b"
          value={queryB}
          onChange={q => { setQueryB(q); setSelectedB(null); }}
          onSelect={handleSelectB}
          results={resultsB}
          showResults={focusedField === 'b' && !selectedB && queryB.length >= 2}
          onFocus={() => setFocusedField('b')}
        />

        <button
          onClick={handleCompare}
          disabled={!canCompare}
          className="px-6 py-3 rounded-lg bg-cta text-white text-shadow-cta font-bold text-base transition-all hover:bg-cta-hover disabled:opacity-30 disabled:cursor-not-allowed whitespace-nowrap shadow-lg shadow-brand/20 hover:shadow-brand/30"
        >
          Compare
        </button>
      </div>
    </div>
  );
}
