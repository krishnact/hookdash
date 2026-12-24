import { useState, useEffect, useRef } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { StatusBadge } from './StatusBadge.tsx';
import { MultiSelectDropdown } from './MultiSelectDropdown.tsx';
import { SavedFiltersMenu, type SavedEventFilter } from './SavedFiltersMenu.tsx';
import {
  CheckIcon,
  ClockIcon,
  CopyIcon,
  PauseIcon,
  RefreshIcon,
  SearchIcon,
  TrashIcon,
  XIcon,
} from './Icons.tsx';

type DatePresetId =
  | 'all'
  | '15m'
  | '90m'
  | '24h'
  | 'today'
  | 'yesterday'
  | 'older_90m'
  | '7d'
  | '30d'
  | 'custom';

const DATE_PRESETS: { id: Exclude<DatePresetId, 'all' | 'custom'>; label: string }[] = [
  { id: '15m', label: 'Last 15m' },
  { id: '90m', label: 'Last 90m' },
  { id: '24h', label: 'Last 24h' },
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: 'older_90m', label: 'Older than 90m' },
  { id: '7d', label: 'Last 7d' },
  { id: '30d', label: 'Last 30d' },
];

function toLocalDateTimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function computeDatePreset(preset: Exclude<DatePresetId, 'all' | 'custom'>): {
  fromIso: string;
  toIso: string;
  fromLocal: string;
  toLocal: string;
} {
  const now = new Date();
  let fromDate: Date | null = null;
  let toDate: Date | null = null;

  switch (preset) {
    case '15m':
      fromDate = new Date(now.getTime() - 15 * 60_000);
      break;
    case '90m':
      fromDate = new Date(now.getTime() - 90 * 60_000);
      break;
    case '24h':
      fromDate = new Date(now.getTime() - 24 * 60 * 60_000);
      break;
    case 'today':
      fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      break;
    case 'yesterday':
      fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
      toDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 59, 59, 999);
      break;
    case 'older_90m':
      toDate = new Date(now.getTime() - 90 * 60_000);
      break;
    case '7d':
      fromDate = new Date(now.getTime() - 7 * 24 * 60 * 60_000);
      break;
    case '30d':
      fromDate = new Date(now.getTime() - 30 * 24 * 60 * 60_000);
      break;
  }

  return {
    fromIso: fromDate ? fromDate.toISOString() : '',
    toIso: toDate ? toDate.toISOString() : '',
    fromLocal: fromDate ? toLocalDateTimeInput(fromDate) : '',
    toLocal: toDate ? toLocalDateTimeInput(toDate) : '',
  };
}

type PayloadOp = 'eq' | 'neq' | 'contains' | 'exists' | 'not_exists' | 'gt' | 'gte' | 'lt' | 'lte';

interface PayloadRule {
  path: string;
  op: PayloadOp;
  value?: string;
}

const PAYLOAD_OPS: { id: PayloadOp; label: string }[] = [
  { id: 'eq', label: '=' },
  { id: 'neq', label: '≠' },
  { id: 'contains', label: 'contains' },
  { id: 'exists', label: 'exists' },
  { id: 'not_exists', label: 'not exists' },
  { id: 'gt', label: '>' },
  { id: 'gte', label: '≥' },
  { id: 'lt', label: '<' },
  { id: 'lte', label: '≤' },
];

function formatPayloadRule(rule: PayloadRule): string {
  const opLabel = PAYLOAD_OPS.find((o) => o.id === rule.op)?.label ?? rule.op;
  if (rule.op === 'exists' || rule.op === 'not_exists') {
    return `${rule.path} ${opLabel}`;
  }
  return `${rule.path} ${opLabel} "${rule.value ?? ''}"`;
}

function localInputToIso(value: string, endOfMinute = false): string {
  if (!value) return '';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return '';
  if (endOfMinute && value.length === 16) {
    parsed.setSeconds(59, 999);
  }
  return parsed.toISOString();
}

function parseEventDate(value: unknown): Date | null {
  if (value == null || value === '') return null;
  const raw =
    typeof value === 'string' && !value.includes('T')
      ? `${value.replace(' ', 'T')}Z`
      : value;
  const parsed = new Date(raw as string | number | Date);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatClock(date: Date): { timeStr: string; dateStr: string } {
  return {
    timeStr: date.toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }),
    dateStr: date.toLocaleDateString([], {
      month: 'short',
      day: 'numeric',
    }),
  };
}

function formatElapsed(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join(' ');
}

function endpointLabel(endpoint: { name?: string | null; url?: string | null }): string {
  const name = endpoint.name?.trim();
  if (name) return name;
  const url = endpoint.url?.trim();
  if (!url) return 'Endpoint';
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  } catch {
    return url;
  }
}

export interface EventFilterState {
  search: string;
  selectedSources: string[];
  selectedEndpoints: string[];
  selectedStatuses: string[];
  eventType: string;
  datePreset: DatePresetId;
  fromLocal: string;
  toLocal: string;
  fromIso: string;
  toIso: string;
  payloadRules: PayloadRule[];
  filtersExpanded: boolean;
}

export const DEFAULT_EVENT_FILTER_STATE: EventFilterState = {
  search: '',
  selectedSources: [],
  selectedEndpoints: [],
  selectedStatuses: [],
  eventType: '',
  datePreset: 'all',
  fromLocal: '',
  toLocal: '',
  fromIso: '',
  toIso: '',
  payloadRules: [],
  filtersExpanded: false,
};

interface EventListProps {
  events: any[];
  total: number;
  page: number;
  perPage: number;
  sources: any[];
  endpoints: any[];
  initialFilterState?: EventFilterState;
  onFilterStateChange?: (state: EventFilterState) => void;
  onPageChange: (page: number) => void;
  onFilterChange: (filters: any) => void;
  onSelectEvent: (id: string) => void;
  onEventsChanged?: () => void;
}

const STATUS_OPTIONS = [
  { value: 'success', label: 'Delivered' },
  { value: 'pending', label: 'Pending' },
  { value: 'retrying', label: 'Retrying' },
  { value: 'failed', label: 'Failed' },
  { value: 'dead', label: 'Dead Letter' },
  { value: 'transform_failed', label: 'Transform Failed' },
];

export function EventList({
  events,
  total,
  page,
  perPage,
  sources,
  endpoints,
  initialFilterState,
  onFilterStateChange,
  onPageChange,
  onFilterChange,
  onSelectEvent,
  onEventsChanged,
}: EventListProps) {
  const init = initialFilterState ?? DEFAULT_EVENT_FILTER_STATE;
  const [search, setSearch] = useState(init.search);
  const [selectedSources, setSelectedSources] = useState<string[]>(init.selectedSources);
  const [selectedEndpoints, setSelectedEndpoints] = useState<string[]>(init.selectedEndpoints);
  const [selectedStatuses, setSelectedStatuses] = useState<string[]>(init.selectedStatuses);
  const [eventType, setEventType] = useState(init.eventType);
  const [datePreset, setDatePreset] = useState<DatePresetId>(init.datePreset);
  const [fromLocal, setFromLocal] = useState(init.fromLocal);
  const [toLocal, setToLocal] = useState(init.toLocal);
  const [fromIso, setFromIso] = useState(init.fromIso);
  const [toIso, setToIso] = useState(init.toIso);
  const [payloadRules, setPayloadRules] = useState<PayloadRule[]>(init.payloadRules);
  const [payloadPathDraft, setPayloadPathDraft] = useState('');
  const [payloadOpDraft, setPayloadOpDraft] = useState<PayloadOp>('eq');
  const [payloadValueDraft, setPayloadValueDraft] = useState('');
  const [filtersExpanded, setFiltersExpanded] = useState(init.filtersExpanded);

  // Selection state (supports explicit IDs across pages AND "all matching current filters")
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const headerCheckboxRef = useRef<HTMLInputElement | null>(null);
  const filterEffectMountedRef = useRef(false);

  const invalidDateRange = Boolean(fromIso && toIso && Date.parse(fromIso) > Date.parse(toIso));
  const serializedPayloadFilter = payloadRules.length > 0 ? JSON.stringify(payloadRules) : '';
  const sourceParam = selectedSources.join(',');
  const endpointParam = selectedEndpoints.join(',');
  const statusParam = selectedStatuses.join(',');

  // Persist UI filter state in parent so returning from Event Detail or other tabs restores it
  useEffect(() => {
    onFilterStateChange?.({
      search,
      selectedSources,
      selectedEndpoints,
      selectedStatuses,
      eventType,
      datePreset,
      fromLocal,
      toLocal,
      fromIso,
      toIso,
      payloadRules,
      filtersExpanded,
    });
  }, [
    search,
    selectedSources,
    selectedEndpoints,
    selectedStatuses,
    eventType,
    datePreset,
    fromLocal,
    toLocal,
    fromIso,
    toIso,
    payloadRules,
    filtersExpanded,
    onFilterStateChange,
  ]);

  useEffect(() => {
    if (!filterEffectMountedRef.current) {
      filterEffectMountedRef.current = true;
      return;
    }
    // Clear selection when filter criteria change so bulk actions never target stale results
    setSelectedIds(new Set());
    setSelectAllMatching(false);

    if (invalidDateRange) return;
    const handler = setTimeout(() => {
      onFilterChange({
        search,
        source: sourceParam,
        endpoint_id: endpointParam,
        status: statusParam,
        event_type: eventType,
        from: fromIso,
        to: toIso,
        payload_filter: serializedPayloadFilter,
      });
    }, 250);

    return () => clearTimeout(handler);
  }, [search, sourceParam, endpointParam, statusParam, eventType, fromIso, toIso, serializedPayloadFilter, invalidDateRange]);

  const currentFilters = () => {
    const f: Record<string, any> = {};
    if (search.trim()) f.search = search.trim();
    if (selectedSources.length > 0) f.source = selectedSources;
    if (selectedEndpoints.length > 0) f.endpoint_id = selectedEndpoints;
    if (selectedStatuses.length > 0) f.status = selectedStatuses;
    if (eventType.trim()) f.event_type = eventType.trim();
    if (fromIso) f.from = fromIso;
    if (toIso) f.to = toIso;
    if (payloadRules.length > 0) f.payload_filter = payloadRules;
    return f;
  };

  const hasFilters = Boolean(
    search ||
      selectedSources.length > 0 ||
      selectedEndpoints.length > 0 ||
      selectedStatuses.length > 0 ||
      eventType ||
      fromIso ||
      toIso ||
      payloadRules.length > 0,
  );
  const advancedFilterCount = (fromIso || toIso ? 1 : 0) + payloadRules.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));

  const addPayloadRule = () => {
    const path = payloadPathDraft.trim();
    if (!path) return;
    const needsValue = payloadOpDraft !== 'exists' && payloadOpDraft !== 'not_exists';
    if (needsValue && !payloadValueDraft.trim()) return;
    const rule: PayloadRule = needsValue
      ? { path, op: payloadOpDraft, value: payloadValueDraft.trim() }
      : { path, op: payloadOpDraft };
    setPayloadRules((prev) => [...prev, rule]);
    setPayloadPathDraft('');
    setPayloadValueDraft('');
    onPageChange(1);
  };

  const removePayloadRule = (index: number) => {
    setPayloadRules((prev) => prev.filter((_, idx) => idx !== index));
    onPageChange(1);
  };

  const applyPreset = (preset: Exclude<DatePresetId, 'all' | 'custom'>) => {
    if (datePreset === preset) {
      // Toggle off when clicking the active preset again
      setDatePreset('all');
      setFromLocal('');
      setToLocal('');
      setFromIso('');
      setToIso('');
      onPageChange(1);
      return;
    }
    const range = computeDatePreset(preset);
    setDatePreset(preset);
    setFromLocal(range.fromLocal);
    setToLocal(range.toLocal);
    setFromIso(range.fromIso);
    setToIso(range.toIso);
    onPageChange(1);
  };

  const clearDateRange = () => {
    setDatePreset('all');
    setFromLocal('');
    setToLocal('');
    setFromIso('');
    setToIso('');
    onPageChange(1);
  };

  const visibleIds = events.map((ev) => ev.id as string);
  const visibleSelectedCount = selectAllMatching
    ? visibleIds.length
    : visibleIds.filter((id) => selectedIds.has(id)).length;
  const allVisibleSelected = visibleIds.length > 0 && visibleSelectedCount === visibleIds.length;
  const someVisibleSelected = visibleSelectedCount > 0 && !allVisibleSelected;
  const effectiveSelectedCount = selectAllMatching ? total : selectedIds.size;
  const hasSelection = effectiveSelectedCount > 0;

  useEffect(() => {
    if (headerCheckboxRef.current) {
      headerCheckboxRef.current.indeterminate = someVisibleSelected;
    }
  }, [someVisibleSelected]);

  const clearSelection = () => {
    setSelectedIds(new Set());
    setSelectAllMatching(false);
  };

  const clearFilters = () => {
    setSearch('');
    setSelectedSources([]);
    setSelectedEndpoints([]);
    setSelectedStatuses([]);
    setEventType('');
    setDatePreset('all');
    setFromLocal('');
    setToLocal('');
    setFromIso('');
    setToIso('');
    setPayloadRules([]);
    setPayloadPathDraft('');
    setPayloadValueDraft('');
    clearSelection();
    onPageChange(1);
  };

  const toggleSelectAllVisible = () => {
    if (selectAllMatching || allVisibleSelected) {
      if (selectAllMatching) {
        clearSelection();
      } else {
        setSelectedIds((prev) => {
          const next = new Set(prev);
          for (const id of visibleIds) next.delete(id);
          return next;
        });
      }
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const id of visibleIds) next.add(id);
        return next;
      });
    }
  };

  const toggleRow = (id: string) => {
    if (selectAllMatching) {
      // Drop from all-matching down to explicit current page minus this row
      const next = new Set(visibleIds);
      next.delete(id);
      setSelectAllMatching(false);
      setSelectedIds(next);
      return;
    }
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const buildPayload = () =>
    selectAllMatching
      ? { all_matching: true, filters: currentFilters() }
      : { ids: [...selectedIds] };

  const handleReprocessTransformFailed = async (scope: 'all' | 'selected' = 'all') => {
    const payload =
      scope === 'selected' && hasSelection
        ? buildPayload()
        : {};
    const ok = window.confirm(
      scope === 'selected' && hasSelection
        ? `Reprocess Transform Failed deliveries for ${effectiveSelectedCount.toLocaleString()} selected event(s)? Original timestamps are kept.`
        : 'Reprocess all payloads parked as Transform Failed? Original timestamps are kept.',
    );
    if (!ok) return;
    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.reprocessTransformFailedEvents(payload);
      setFeedback({
        type: 'success',
        message: `Requeued ${Number(res.requeued ?? 0).toLocaleString()} parked delivery(ies). ${Number(res.still_failed ?? 0).toLocaleString()} still failed, ${Number(res.dropped ?? 0).toLocaleString()} dropped.`,
      });
      if (scope === 'selected') clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to reprocess Transform Failed payloads.' });
    } finally {
      setBusy(false);
    }
  };

  const handleBulkRetry = async () => {
    if (!hasSelection) return;
    if (selectAllMatching || effectiveSelectedCount > 20) {
      const ok = window.confirm(
        `Retry ${effectiveSelectedCount.toLocaleString()} selected event(s) immediately? Backoff timers will be cleared and workers will be woken right away.`,
      );
      if (!ok) return;
    }

    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.bulkRetryEvents(buildPayload());
      setFeedback({
        type: 'success',
        message: `Queued ${res.total_queued.toLocaleString()} delivery(ies) for immediate retry across ${res.matched_events.toLocaleString()} event(s) (${res.requeued_deliveries} requeued, ${res.created_deliveries} newly created).`,
      });
      clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to retry selected events.' });
    } finally {
      setBusy(false);
    }
  };

  const handleBulkStopProcessing = async () => {
    if (!hasSelection) return;
    const ok = window.confirm(
      `Remove ${effectiveSelectedCount.toLocaleString()} selected event(s) from further processing?\n\nPending and retrying deliveries will be marked as dead (event payloads are kept for audit and can still be retried later).`,
    );
    if (!ok) return;

    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.bulkCancelEvents({ ...buildPayload(), mode: 'mark_dead' });
      const skippedNote =
        res.skipped_in_flight > 0 ? ` (${res.skipped_in_flight} currently in-flight skipped)` : '';
      setFeedback({
        type: 'success',
        message: `Stopped processing ${res.affected_deliveries.toLocaleString()} pending/retrying delivery(ies) across ${res.affected_events.toLocaleString()} event(s)${skippedNote}.`,
      });
      clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to stop processing selected events.' });
    } finally {
      setBusy(false);
    }
  };

  const handleBulkDeleteEvents = async () => {
    if (!hasSelection) return;
    const ok = window.confirm(
      `Permanently DELETE ${effectiveSelectedCount.toLocaleString()} selected event(s) and all their delivery records? This cannot be undone.`,
    );
    if (!ok) return;

    try {
      setBusy(true);
      setFeedback(null);
      const res = await api.bulkCancelEvents({ ...buildPayload(), mode: 'delete_events' });
      setFeedback({
        type: 'success',
        message: `Permanently deleted ${res.affected_events.toLocaleString()} event(s).`,
      });
      clearSelection();
      onEventsChanged?.();
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Failed to delete selected events.' });
    } finally {
      setBusy(false);
    }
  };

  const currentFilterState: EventFilterState = {
    search,
    selectedSources,
    selectedEndpoints,
    selectedStatuses,
    eventType,
    datePreset,
    fromLocal,
    toLocal,
    fromIso,
    toIso,
    payloadRules,
    filtersExpanded,
  };

  const handleCopyEventId = async (id: string) => {
    const ok = await copyToClipboard(id);
    if (ok) {
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy event ID. Please copy it manually.' });
    }
  };

  const loadSavedFilter = (flt: SavedEventFilter) => {
    const st = flt.state;
    setSearch(st.search ?? '');
    setSelectedSources(Array.isArray(st.selectedSources) ? st.selectedSources : []);
    setSelectedEndpoints(Array.isArray(st.selectedEndpoints) ? st.selectedEndpoints : []);
    setSelectedStatuses(Array.isArray(st.selectedStatuses) ? st.selectedStatuses : []);
    setEventType(st.eventType ?? '');

    // Recompute relative date presets (e.g. "Yesterday", "Last 24h") at load time
    const preset = st.datePreset ?? 'all';
    setDatePreset(preset);
    if (preset !== 'all' && preset !== 'custom') {
      const range = computeDatePreset(preset);
      setFromLocal(range.fromLocal);
      setToLocal(range.toLocal);
      setFromIso(range.fromIso);
      setToIso(range.toIso);
    } else {
      setFromLocal(st.fromLocal ?? '');
      setToLocal(st.toLocal ?? '');
      setFromIso(st.fromIso ?? '');
      setToIso(st.toIso ?? '');
    }

    const rules = Array.isArray(st.payloadRules) ? st.payloadRules : [];
    setPayloadRules(rules);
    setFiltersExpanded(Boolean(st.filtersExpanded || rules.length > 0 || preset === 'custom'));
    clearSelection();
    onPageChange(1);
    setFeedback({ type: 'success', message: `Loaded filter "${flt.name}".` });
  };

  return (
    <div className="card animate-fade-in">
      <div className="card-header">
        <div>
          <h2 className="card-title">Event Log</h2>
          <p className="card-subtitle">Select events to retry immediately or remove from processing · Click a row to inspect</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <SavedFiltersMenu
            currentState={currentFilterState}
            hasActiveFilters={hasFilters}
            onLoad={loadSavedFilter}
            onFeedback={setFeedback}
          />
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => handleReprocessTransformFailed('all')}
            disabled={busy}
          >
            Reprocess Transform Failed
          </button>
          <span className="badge badge-neutral mono">{total.toLocaleString()} total</span>
        </div>
      </div>

      {feedback && (
        <div style={{ padding: '10px 18px 0' }}>
          <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
            <span>{feedback.message}</span>
            <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
              <XIcon size={14} />
            </button>
          </div>
        </div>
      )}

      <div style={{ padding: '12px 18px', borderBottom: '1px solid var(--border-color)' }}>
        <div className="filter-bar">
          <div style={{ position: 'relative' }}>
            <SearchIcon
              size={13}
              style={{
                position: 'absolute',
                left: '10px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: 'var(--text-muted)',
                pointerEvents: 'none',
              }}
            />
            <input
              type="text"
              className="input"
              style={{ paddingLeft: '30px' }}
              placeholder="Search payload body, type, or ID..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                onPageChange(1);
              }}
            />
          </div>

          <MultiSelectDropdown
            placeholder="All Sources"
            pluralLabel="Sources"
            ariaLabel="Filter by sources"
            options={sources.map((s: any) => ({
              value: s.name,
              label: s.name,
              sublabel: s.provider,
            }))}
            selected={selectedSources}
            onChange={(next) => {
              setSelectedSources(next);
              onPageChange(1);
            }}
          />

          <MultiSelectDropdown
            placeholder="All Endpoints"
            pluralLabel="Endpoints"
            ariaLabel="Filter by endpoints"
            options={endpoints.map((ep: any) => ({
              value: ep.id,
              label: ep.name?.trim()
                ? ep.name.trim()
                : (() => {
                    try {
                      const u = new URL(ep.url);
                      return `${u.host}${u.pathname === '/' ? '' : u.pathname}`;
                    } catch {
                      return ep.url;
                    }
                  })(),
              sublabel: ep.url,
            }))}
            selected={selectedEndpoints}
            onChange={(next) => {
              setSelectedEndpoints(next);
              onPageChange(1);
            }}
          />

          <MultiSelectDropdown
            placeholder="All Statuses"
            pluralLabel="Statuses"
            ariaLabel="Filter by statuses"
            options={STATUS_OPTIONS}
            selected={selectedStatuses}
            onChange={(next) => {
              setSelectedStatuses(next);
              onPageChange(1);
            }}
          />

          <input
            type="text"
            className="input mono"
            style={{ fontSize: '12px' }}
            placeholder="Event type filter..."
            value={eventType}
            onChange={(e) => {
              setEventType(e.target.value);
              onPageChange(1);
            }}
          />

          <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
            <button
              type="button"
              className={`btn btn-sm ${filtersExpanded || advancedFilterCount > 0 ? 'btn-secondary' : 'btn-ghost'}`}
              style={
                advancedFilterCount > 0
                  ? { borderColor: 'var(--accent-border)', color: 'var(--accent-text)' }
                  : undefined
              }
              onClick={() => setFiltersExpanded((prev) => !prev)}
            >
              <ClockIcon size={12} />
              More{advancedFilterCount > 0 ? ` (${advancedFilterCount})` : ''}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={clearFilters}
              disabled={!hasFilters}
            >
              <XIcon size={12} />
              Clear
            </button>
          </div>
        </div>

        {/* Active advanced filter chips (visible even when drawer is collapsed) */}
        {!filtersExpanded && advancedFilterCount > 0 && (
          <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px', alignItems: 'center' }}>
            {(fromIso || toIso) && (
              <span className="badge badge-accent mono" style={{ fontSize: '11px', gap: '6px', paddingRight: '5px' }}>
                Arrived:{' '}
                {datePreset !== 'custom' && datePreset !== 'all'
                  ? DATE_PRESETS.find((p) => p.id === datePreset)?.label
                  : `${fromIso ? new Date(fromIso).toLocaleDateString() : 'Any'} → ${toIso ? new Date(toIso).toLocaleDateString() : 'Now'}`}
                <button
                  type="button"
                  onClick={clearDateRange}
                  aria-label="Clear arrival date filter"
                  style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', display: 'inline-flex', padding: 0, opacity: 0.8 }}
                >
                  <XIcon size={11} />
                </button>
              </span>
            )}
            {payloadRules.map((rule, idx) => (
              <span
                key={`chip-${rule.path}-${rule.op}-${idx}`}
                className="badge badge-accent mono"
                style={{ fontSize: '11px', gap: '6px', paddingRight: '5px' }}
              >
                {formatPayloadRule(rule)}
                <button
                  type="button"
                  onClick={() => removePayloadRule(idx)}
                  aria-label={`Remove filter ${rule.path}`}
                  style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', display: 'inline-flex', padding: 0, opacity: 0.8 }}
                >
                  <XIcon size={11} />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Collapsible Arrival Date/Time Range & Payload Field Filters */}
        {filtersExpanded && (
        <div
          style={{
            marginTop: '10px',
            paddingTop: '10px',
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '5px',
                fontSize: '11.5px',
                fontWeight: 500,
                color: 'var(--text-muted)',
                marginRight: '4px',
              }}
            >
              <ClockIcon size={12} />
              Arrived:
            </span>
            {DATE_PRESETS.map((preset) => {
              const active = datePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`btn btn-xs ${active ? 'btn-primary' : 'btn-secondary'}`}
                  onClick={() => applyPreset(preset.id)}
                >
                  {preset.label}
                </button>
              );
            })}
            {(fromIso || toIso) && (
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={clearDateRange}
              >
                <XIcon size={11} />
                Any time
              </button>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                color: 'var(--text-secondary)',
              }}
            >
              <span>From</span>
              <input
                type="datetime-local"
                className="input mono"
                style={{ width: 'auto', padding: '4px 8px', fontSize: '11.5px' }}
                value={fromLocal}
                onChange={(e) => {
                  const val = e.target.value;
                  setFromLocal(val);
                  setFromIso(localInputToIso(val, false));
                  setDatePreset(val || toLocal ? 'custom' : 'all');
                  onPageChange(1);
                }}
              />
            </label>
            <label
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '12px',
                color: 'var(--text-secondary)',
              }}
            >
              <span>To</span>
              <input
                type="datetime-local"
                className="input mono"
                style={{ width: 'auto', padding: '4px 8px', fontSize: '11.5px' }}
                value={toLocal}
                onChange={(e) => {
                  const val = e.target.value;
                  setToLocal(val);
                  setToIso(localInputToIso(val, true));
                  setDatePreset(fromLocal || val ? 'custom' : 'all');
                  onPageChange(1);
                }}
              />
            </label>
            {invalidDateRange && (
              <span style={{ fontSize: '11.5px', color: 'var(--error-text)' }}>
                “From” must be earlier than “To”.
              </span>
            )}
            {!invalidDateRange && (fromIso || toIso) && (
              <span className="field-hint mono">
                {fromIso ? new Date(fromIso).toLocaleString() : 'Any start'} →{' '}
                {toIso ? new Date(toIso).toLocaleString() : 'Now'}
              </span>
            )}
          </div>

          {/* PostgreSQL JSONB Payload Field Filters */}
          <div
            style={{
              marginTop: '4px',
              paddingTop: '10px',
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: '8px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <span style={{ fontSize: '11.5px', fontWeight: 500, color: 'var(--text-muted)' }}>
                Payload field:
              </span>
              <input
                type="text"
                className="input mono"
                style={{ width: '210px', padding: '4px 8px', fontSize: '11.5px' }}
                placeholder="e.g. data.object.currency"
                value={payloadPathDraft}
                onChange={(e) => setPayloadPathDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addPayloadRule();
                  }
                }}
              />
              <select
                className="input mono"
                style={{ width: '110px', padding: '4px 8px', fontSize: '11.5px' }}
                value={payloadOpDraft}
                onChange={(e) => setPayloadOpDraft(e.target.value as PayloadOp)}
                aria-label="Payload filter operator"
              >
                {PAYLOAD_OPS.map((op) => (
                  <option key={op.id} value={op.id}>
                    {op.label}
                  </option>
                ))}
              </select>
              {payloadOpDraft !== 'exists' && payloadOpDraft !== 'not_exists' && (
                <input
                  type="text"
                  className="input mono"
                  style={{ width: '160px', padding: '4px 8px', fontSize: '11.5px' }}
                  placeholder="value (e.g. usd)"
                  value={payloadValueDraft}
                  onChange={(e) => setPayloadValueDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addPayloadRule();
                    }
                  }}
                />
              )}
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={addPayloadRule}
                disabled={
                  !payloadPathDraft.trim() ||
                  (payloadOpDraft !== 'exists' &&
                    payloadOpDraft !== 'not_exists' &&
                    !payloadValueDraft.trim())
                }
              >
                + Add filter
              </button>
            </div>

            {payloadRules.length > 0 && (
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                {payloadRules.map((rule, idx) => (
                  <span
                    key={`${rule.path}-${rule.op}-${idx}`}
                    className="badge badge-accent mono"
                    style={{ fontSize: '11px', gap: '6px', paddingRight: '5px' }}
                  >
                    {formatPayloadRule(rule)}
                    <button
                      type="button"
                      onClick={() => removePayloadRule(idx)}
                      aria-label={`Remove filter ${rule.path}`}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: 'inherit',
                        cursor: 'pointer',
                        display: 'inline-flex',
                        padding: 0,
                        opacity: 0.8,
                      }}
                    >
                      <XIcon size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
        )}
      </div>

      {/* Bulk Action Bar */}
      {hasSelection && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            padding: '10px 18px',
            background: 'var(--accent-soft)',
            borderBottom: '1px solid var(--accent-border)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '12.5px' }}>
            <strong style={{ color: 'var(--accent-text-strong)' }}>
              {selectAllMatching
                ? `All ${total.toLocaleString()} matching events selected`
                : `${effectiveSelectedCount.toLocaleString()} selected`}
            </strong>

            {!selectAllMatching && allVisibleSelected && total > events.length && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                style={{ borderColor: 'var(--accent-border)', color: 'var(--accent-text)' }}
                onClick={() => setSelectAllMatching(true)}
                disabled={busy}
              >
                Select all {total.toLocaleString()} matching current filters
              </button>
            )}

            {selectAllMatching && (
              <span style={{ fontSize: '11.5px', color: 'var(--accent-text)' }}>
                Includes off-page events matching the active filter
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={handleBulkRetry}
              disabled={busy}
            >
              <RefreshIcon size={12} />
              Retry Now
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={() => handleReprocessTransformFailed('selected')}
              disabled={busy}
            >
              Reprocess Transform Failed
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              style={{ borderColor: 'var(--error-border)', color: 'var(--error-text-strong)' }}
              onClick={handleBulkStopProcessing}
              disabled={busy}
            >
              <PauseIcon size={12} />
              Stop Processing
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              style={{ borderColor: 'var(--error-border)', color: 'var(--error-text)' }}
              onClick={handleBulkDeleteEvents}
              disabled={busy}
            >
              <TrashIcon size={12} />
              Delete Events
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={clearSelection}
              disabled={busy}
            >
              <XIcon size={12} />
              Clear
            </button>
          </div>
        </div>
      )}

      {/* Direct shortcut when filtered results exceed the current page */}
      {!hasSelection && hasFilters && total > events.length && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '10px',
            padding: '7px 18px',
            background: 'var(--surface-2)',
            borderBottom: '1px solid var(--border-color)',
            fontSize: '12px',
            color: 'var(--text-secondary)',
          }}
        >
          <span>
            Showing {events.length} of <strong className="mono">{total.toLocaleString()}</strong> filtered events.
          </span>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={() => setSelectAllMatching(true)}
          >
            Select all {total.toLocaleString()} matching events
          </button>
        </div>
      )}

      <div className="table-wrap">
        <table className="data-table event-log-table">
          <colgroup>
            <col style={{ width: '36px' }} />
            <col style={{ width: '40px' }} />
            <col />
            <col style={{ width: '100px' }} />
            <col style={{ width: '36px' }} />
            <col style={{ width: '120px' }} />
            <col style={{ width: '90px' }} />
            <col style={{ width: '70px' }} />
            <col style={{ width: '138px' }} />
          </colgroup>
          <thead>
            <tr>
              <th style={{ width: '36px', paddingRight: '4px' }}>
                <input
                  ref={headerCheckboxRef}
                  type="checkbox"
                  aria-label="Select all events on this page"
                  checked={allVisibleSelected}
                  disabled={events.length === 0 || busy}
                  onChange={toggleSelectAllVisible}
                  style={{ cursor: 'pointer', accentColor: 'var(--accent-color)' }}
                />
              </th>
              <th style={{ width: '44px' }} aria-label="Copy event ID" />
              <th>Source → Endpoint</th>
              <th>Event Type</th>
              <th title="Signature" aria-label="Signature" style={{ width: '36px', textAlign: 'center' }}>Sig</th>
              <th>Delivery</th>
              <th>Attempt</th>
              <th>Duration</th>
              <th style={{ textAlign: 'right' }}>Received</th>
            </tr>
          </thead>
          <tbody>
            {events.length === 0 ? (
              <tr>
                <td colSpan={9}>
                  <div className="empty-state">
                    <span style={{ color: 'var(--text-secondary)', fontWeight: 500 }}>
                      {hasFilters ? 'No events match your current filters' : 'No webhook events received yet'}
                    </span>
                    <span style={{ fontSize: '12px' }}>
                      {hasFilters
                        ? 'Try adjusting or clearing the search filters above.'
                        : 'Send a POST request to /webhook/:source to see events appear here.'}
                    </span>
                  </div>
                </td>
              </tr>
            ) : (
              events.map((ev: any) => {
                const isSelected = selectAllMatching || selectedIds.has(ev.id);

                let overallStatus: 'pending' | 'success' | 'failed' | 'retrying' | 'dead' | 'transform_failed' = 'pending';
                if (
                  ev.success_count > 0 &&
                  ev.failed_count === 0 &&
                  (ev.transform_failed_count ?? 0) === 0 &&
                  (ev.pending_count ?? 0) === 0
                ) {
                  overallStatus = 'success';
                } else if (
                  (ev.transform_failed_count ?? 0) > 0 &&
                  (ev.pending_count ?? 0) === 0 &&
                  ev.failed_count === 0
                ) {
                  overallStatus = 'transform_failed';
                } else if (ev.dead_count > 0 && ev.dead_count === ev.failed_count && ev.success_count === 0 && (ev.pending_count ?? 0) === 0 && (ev.transform_failed_count ?? 0) === 0) {
                  overallStatus = 'dead';
                } else if (ev.failed_count > 0) {
                  overallStatus = 'failed';
                }

                const receivedDate = parseEventDate(ev.received_at);
                const receivedClock = receivedDate ? formatClock(receivedDate) : null;
                const lastAttemptDate = parseEventDate(ev.last_attempt_at);
                const nextAttemptDate = parseEventDate(ev.next_attempt_at);
                const lastAttemptClock = lastAttemptDate ? formatClock(lastAttemptDate) : null;
                const lastAttemptLabel = lastAttemptClock
                  ? `${lastAttemptClock.timeStr} ${lastAttemptClock.dateStr}`
                  : 'No attempt yet';
                const failedAttempt =
                  overallStatus === 'dead' ||
                  overallStatus === 'transform_failed' ||
                  (overallStatus === 'failed' && (ev.retrying_count ?? 0) === 0);
                const attemptDate = failedAttempt
                  ? lastAttemptDate
                  : nextAttemptDate ?? lastAttemptDate;
                const attemptClock = attemptDate ? formatClock(attemptDate) : null;
                const endpoints = Array.isArray(ev.endpoints) ? ev.endpoints : [];
                const endpointText =
                  endpoints.length === 0
                    ? '—'
                    : endpoints.length === 1
                      ? endpointLabel(endpoints[0])
                      : `${endpointLabel(endpoints[0])} +${endpoints.length - 1}`;
                const endpointTitle = endpoints.map(endpointLabel).join(', ');
                const signatureTitle =
                  ev.signature_valid === 1 ? 'Valid' : ev.signature_valid === 0 ? 'Invalid' : 'Unchecked';
                const signatureClass =
                  ev.signature_valid === 1
                    ? 'sig-dot sig-dot-valid'
                    : ev.signature_valid === 0
                      ? 'sig-dot sig-dot-invalid'
                      : 'sig-dot sig-dot-unchecked';

                return (
                  <tr
                    key={ev.id}
                    className="clickable"
                    onClick={() => onSelectEvent(ev.id)}
                    style={isSelected ? { background: 'var(--accent-soft)' } : undefined}
                  >
                    <td
                      style={{ width: '36px', paddingRight: '4px' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        aria-label={`Select event ${ev.id}`}
                        checked={isSelected}
                        disabled={busy}
                        onChange={() => toggleRow(ev.id)}
                        style={{ cursor: 'pointer', accentColor: 'var(--accent-color)' }}
                      />
                    </td>
                    <td
                      style={{ width: '44px', paddingRight: '4px' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        title={`Copy event ID ${ev.id}`}
                        aria-label={`Copy event ID ${ev.id}`}
                        onClick={() => void handleCopyEventId(ev.id)}
                      >
                        {copiedId === ev.id ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
                      </button>
                    </td>
                    <td>
                      <span className="route-cell" title={`${ev.source_name} → ${endpointTitle || '—'}`}>
                        <span className="badge badge-neutral">{ev.source_name}</span>
                        <span className="route-arrow">→</span>
                        <span className="route-endpoint">{endpointText}</span>
                      </span>
                    </td>
                    <td>
                      {ev.event_type ? (
                        <span className="mono" style={{ fontSize: '12px', color: 'var(--text-primary)' }}>
                          {ev.event_type}
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                    <td style={{ textAlign: 'center' }}>
                      <span className={signatureClass} title={signatureTitle} aria-label={signatureTitle} />
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <StatusBadge status={overallStatus} />
                        <span className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                          {ev.success_count}/{ev.delivery_count}
                        </span>
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {attemptClock ? (
                        <span
                          className="attempt-time"
                          data-tooltip={`Last attempt: ${lastAttemptLabel}`}
                          title={`Last attempt: ${lastAttemptLabel}`}
                        >
                          <span
                            className="mono"
                            style={{
                              fontSize: '12px',
                              color: failedAttempt ? 'var(--error-text)' : 'var(--text-secondary)',
                            }}
                          >
                            {attemptClock.timeStr}
                          </span>
                        </span>
                      ) : (
                        <span
                          className="attempt-time"
                          data-tooltip={`Last attempt: ${lastAttemptLabel}`}
                          title={`Last attempt: ${lastAttemptLabel}`}
                          style={{ color: 'var(--text-muted)' }}
                        >
                          —
                        </span>
                      )}
                    </td>
                    <td>
                      <span className="mono" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                        {formatElapsed(ev.duration_ms)}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      {receivedClock ? (
                        <>
                          <span className="mono" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                            {receivedClock.timeStr}
                          </span>
                          <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginLeft: '6px' }}>
                            {receivedClock.dateStr}
                          </span>
                        </>
                      ) : (
                        <span style={{ color: 'var(--text-muted)' }}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {total > perPage && (
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '10px 18px',
            borderTop: '1px solid var(--border-color)',
            fontSize: '12px',
            color: 'var(--text-secondary)',
          }}
        >
          <span>
            Page <strong>{page}</strong> of <strong>{totalPages}</strong> · Showing {events.length} of {total.toLocaleString()}
          </span>
          <div style={{ display: 'flex', gap: '6px' }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={page <= 1}
              onClick={() => onPageChange(page - 1)}
            >
              Previous
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={page >= totalPages}
              onClick={() => onPageChange(page + 1)}
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
