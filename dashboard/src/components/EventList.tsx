import { useState, useEffect } from 'react';
import { StatusBadge } from './StatusBadge.tsx';
import { SearchIcon, ShieldAlertIcon, ShieldCheckIcon, XIcon } from './Icons.tsx';

interface EventListProps {
  events: any[];
  total: number;
  page: number;
  perPage: number;
  sources: any[];
  onPageChange: (page: number) => void;
  onFilterChange: (filters: any) => void;
  onSelectEvent: (id: string) => void;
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
}: EventListProps) {
  const [search, setSearch] = useState('');
  const [source, setSource] = useState('');
  const [status, setStatus] = useState('');
  const [eventType, setEventType] = useState('');

  useEffect(() => {
    const handler = setTimeout(() => {
      onFilterChange({ search, source, status, event_type: eventType });
    }, 250);

    return () => clearTimeout(handler);
  }, [search, source, status, eventType]);

  const hasFilters = Boolean(search || source || status || eventType);
  const totalPages = Math.max(1, Math.ceil(total / perPage));

  const clearFilters = () => {
    setSearch('');
    setSource('');
    setStatus('');
    setEventType('');
    onPageChange(1);
  };

  return (
    <div className="card animate-fade-in">
      <div className="card-header">
        <div>
          <h2 className="card-title">Event Log</h2>
          <p className="card-subtitle">Click any row to inspect headers, payload, and delivery attempts</p>
        </div>
        <span className="badge badge-neutral mono">{total.toLocaleString()} total</span>
      </div>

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

      <div className="table-wrap">
        <table className="data-table" style={{ minWidth: '720px' }}>
          <thead>
            <tr>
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
                <td colSpan={6}>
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
                let overallStatus: 'pending' | 'success' | 'failed' | 'retrying' | 'dead' = 'pending';
                if (ev.success_count > 0 && ev.failed_count === 0) {
                  overallStatus = 'success';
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
                  >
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
