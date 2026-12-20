import { useState, useEffect, useRef } from 'react';
import { api } from '../api/client.ts';
import { StatusBadge } from './StatusBadge.tsx';
import {
  PauseIcon,
  RefreshIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TrashIcon,
  XIcon,
} from './Icons.tsx';

interface EventListProps {
  events: any[];
  total: number;
  page: number;
  perPage: number;
  sources: any[];
  onPageChange: (page: number) => void;
  onFilterChange: (filters: any) => void;
  onSelectEvent: (id: string) => void;
  onEventsChanged?: () => void;
}

export function EventList({
  events,
  total,
  page,
  perPage,
  sources,
  onPageChange,
  onFilterChange,
  onSelectEvent,
  onEventsChanged,
}: EventListProps) {
  const [search, setSearch] = useState('');
  const [source, setSource] = useState('');
  const [status, setStatus] = useState('');
  const [eventType, setEventType] = useState('');

  // Selection state (supports explicit IDs across pages AND "all matching current filters")
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectAllMatching, setSelectAllMatching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const headerCheckboxRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const handler = setTimeout(() => {
      onFilterChange({ search, source, status, event_type: eventType });
    }, 250);

    return () => clearTimeout(handler);
  }, [search, source, status, eventType]);

  // Clear selection when filter criteria change so bulk actions never target stale results
  useEffect(() => {
    setSelectedIds(new Set());
    setSelectAllMatching(false);
  }, [search, source, status, eventType]);

  const currentFilters = () => {
    const f: Record<string, string> = {};
    if (search.trim()) f.search = search.trim();
    if (source) f.source = source;
    if (status) f.status = status;
    if (eventType.trim()) f.event_type = eventType.trim();
    return f;
  };

  const hasFilters = Boolean(search || source || status || eventType);
  const totalPages = Math.max(1, Math.ceil(total / perPage));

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
    setSource('');
    setStatus('');
    setEventType('');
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

  return (
    <div className="card animate-fade-in">
      <div className="card-header">
        <div>
          <h2 className="card-title">Event Log</h2>
          <p className="card-subtitle">Select events to retry immediately or remove from processing · Click a row to inspect</p>
        </div>
        <span className="badge badge-neutral mono">{total.toLocaleString()} total</span>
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

          <select
            className="input"
            value={source}
            onChange={(e) => {
              setSource(e.target.value);
              onPageChange(1);
            }}
          >
            <option value="">All Sources</option>
            {sources.map((s: any) => (
              <option key={s.id} value={s.name}>{s.name}</option>
            ))}
          </select>

          <select
            className="input"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value);
              onPageChange(1);
            }}
          >
            <option value="">All Statuses</option>
            <option value="success">Delivered</option>
            <option value="pending">Pending</option>
            <option value="retrying">Retrying</option>
            <option value="failed">Failed</option>
            <option value="dead">Dead Letter</option>
          </select>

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
            <strong style={{ color: '#dbeafe' }}>
              {selectAllMatching
                ? `All ${total.toLocaleString()} matching events selected`
                : `${effectiveSelectedCount.toLocaleString()} selected`}
            </strong>

            {!selectAllMatching && allVisibleSelected && total > events.length && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                style={{ borderColor: 'var(--accent-border)', color: '#93c5fd' }}
                onClick={() => setSelectAllMatching(true)}
                disabled={busy}
              >
                Select all {total.toLocaleString()} matching current filters
              </button>
            )}

            {selectAllMatching && (
              <span style={{ fontSize: '11.5px', color: '#93c5fd' }}>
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
              style={{ borderColor: 'var(--error-border)', color: '#fca5a5' }}
              onClick={handleBulkStopProcessing}
              disabled={busy}
            >
              <PauseIcon size={12} />
              Stop Processing
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              style={{ borderColor: 'var(--error-border)', color: '#f87171' }}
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
        <table className="data-table" style={{ minWidth: '760px' }}>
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
              <th>Event ID</th>
              <th>Source</th>
              <th>Event Type</th>
              <th>Signature</th>
              <th>Delivery</th>
              <th style={{ textAlign: 'right' }}>Received</th>
            </tr>
          </thead>
          <tbody>
            {events.length === 0 ? (
              <tr>
                <td colSpan={7}>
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

                let overallStatus: 'pending' | 'success' | 'failed' | 'retrying' | 'dead' = 'pending';
                if (ev.success_count > 0 && ev.failed_count === 0) {
                  overallStatus = 'success';
                } else if (ev.dead_count > 0 && ev.dead_count === ev.failed_count && ev.success_count === 0 && (ev.pending_count ?? 0) === 0) {
                  overallStatus = 'dead';
                } else if (ev.failed_count > 0) {
                  overallStatus = 'failed';
                }

                const receivedDate = new Date(
                  typeof ev.received_at === 'string' && !ev.received_at.includes('T')
                    ? `${ev.received_at.replace(' ', 'T')}Z`
                    : ev.received_at,
                );
                const timeStr = receivedDate.toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                });
                const dateStr = receivedDate.toLocaleDateString([], {
                  month: 'short',
                  day: 'numeric',
                });

                return (
                  <tr
                    key={ev.id}
                    className="clickable"
                    onClick={() => onSelectEvent(ev.id)}
                    style={isSelected ? { background: 'rgba(59, 130, 246, 0.08)' } : undefined}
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
                    <td>
                      <span className="code-chip">{ev.id}</span>
                    </td>
                    <td>
                      <span className="badge badge-neutral">{ev.source_name}</span>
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
                    <td>
                      {ev.signature_valid === 1 ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: '#34d399', fontSize: '12px' }}>
                          <ShieldCheckIcon size={13} /> Valid
                        </span>
                      ) : ev.signature_valid === 0 ? (
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: '#f87171', fontSize: '12px' }}>
                          <ShieldAlertIcon size={13} /> Invalid
                        </span>
                      ) : (
                        <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Unchecked</span>
                      )}
                    </td>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                        <StatusBadge status={overallStatus} />
                        <span className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                          {ev.success_count}/{ev.delivery_count}
                        </span>
                      </div>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <span className="mono" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                        {timeStr}
                      </span>
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginLeft: '6px' }}>
                        {dateStr}
                      </span>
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
