import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.ts';
import type { EventFilterState } from './EventList.tsx';
import { BookmarkIcon, ChevronDownIcon, TrashIcon } from './Icons.tsx';

export interface SavedEventFilter {
  id: string;
  name: string;
  state: EventFilterState;
  created_at: string;
  updated_at: string;
}

interface SavedFiltersMenuProps {
  currentState: EventFilterState;
  hasActiveFilters: boolean;
  onLoad: (filter: SavedEventFilter) => void;
  onFeedback: (feedback: { type: 'success' | 'error'; message: string }) => void;
}

function summarizeFilter(state: EventFilterState): string {
  const parts: string[] = [];
  if (state.selectedSources?.length) parts.push(`${state.selectedSources.length} src`);
  if (state.selectedEndpoints?.length) parts.push(`${state.selectedEndpoints.length} ep`);
  if (state.selectedStatuses?.length) parts.push(state.selectedStatuses.join('/'));
  if (state.eventType?.trim()) parts.push(state.eventType.trim());
  if (state.datePreset && state.datePreset !== 'all') parts.push(state.datePreset);
  if (state.payloadRules?.length) parts.push(`${state.payloadRules.length} rule(s)`);
  if (state.search?.trim()) parts.push(`"${state.search.trim()}"`);
  return parts.length > 0 ? parts.join(' · ') : 'No filters';
}

export function SavedFiltersMenu({
  currentState,
  hasActiveFilters,
  onLoad,
  onFeedback,
}: SavedFiltersMenuProps) {
  const [open, setOpen] = useState(false);
  const [filters, setFilters] = useState<SavedEventFilter[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const rootRef = useRef<HTMLDivElement | null>(null);

  const loadList = async () => {
    try {
      setLoading(true);
      const res = await api.getSavedEventFilters();
      setFilters(Array.isArray(res?.filters) ? res.filters : []);
    } catch {
      // Non-fatal
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadList();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      setSaving(true);
      const res = await api.saveEventFilter({ name: trimmed, state: currentState });
      setFilters(Array.isArray(res?.filters) ? res.filters : filters);
      setName('');
      onFeedback({ type: 'success', message: `Saved filter "${trimmed}".` });
    } catch (err: any) {
      onFeedback({ type: 'error', message: err.message || 'Failed to save filter.' });
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (flt: SavedEventFilter) => {
    if (!window.confirm(`Delete saved filter "${flt.name}"?`)) return;
    try {
      const res = await api.deleteEventFilter(flt.id);
      setFilters(Array.isArray(res?.filters) ? res.filters : filters.filter((f) => f.id !== flt.id));
    } catch (err: any) {
      onFeedback({ type: 'error', message: err.message || 'Failed to delete saved filter.' });
    }
  };

  return (
    <div ref={rootRef} className="multi-select">
      <button
        type="button"
        className="btn btn-secondary btn-sm"
        aria-label={filters.length > 0 ? `Saved filters (${filters.length})` : 'Saved filters'}
        title="Saved filters"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          const nextOpen = !open;
          setOpen(nextOpen);
          if (nextOpen) void loadList();
        }}
      >
        <BookmarkIcon size={15} />
        <ChevronDownIcon size={12} />
      </button>

      {open && (
        <div
          className="multi-select-menu"
          role="menu"
          style={{ left: 'auto', right: 0, width: '310px' }}
        >
          <form onSubmit={handleSave} className="multi-select-search" style={{ display: 'flex', gap: '6px' }}>
            <input
              type="text"
              className="input"
              style={{ padding: '5px 8px', fontSize: '12px', flex: 1 }}
              placeholder={hasActiveFilters ? 'Save current as...' : 'Apply filters to save...'}
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={!hasActiveFilters || saving}
            />
            <button
              type="submit"
              className="btn btn-primary btn-xs"
              disabled={!hasActiveFilters || !name.trim() || saving}
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
          </form>

          <div className="multi-select-list">
            {loading && filters.length === 0 ? (
              <div className="multi-select-empty">Loading saved filters...</div>
            ) : filters.length === 0 ? (
              <div className="multi-select-empty">No saved filters yet</div>
            ) : (
              filters.map((flt) => (
                <div
                  key={flt.id}
                  style={{ display: 'flex', alignItems: 'center', gap: '4px', paddingRight: '4px' }}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="multi-select-option"
                    style={{ flex: 1, minWidth: 0 }}
                    onClick={() => {
                      onLoad(flt);
                      setOpen(false);
                    }}
                  >
                    <span className="multi-select-option-text">
                      <span className="multi-select-option-label" style={{ fontWeight: 500 }}>
                        {flt.name}
                      </span>
                      <span className="multi-select-option-sublabel mono">
                        {summarizeFilter(flt.state)}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-xs"
                    aria-label={`Delete saved filter ${flt.name}`}
                    onClick={() => handleDelete(flt)}
                  >
                    <TrashIcon size={12} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
