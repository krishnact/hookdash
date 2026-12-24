import { StatusBadge } from './StatusBadge.tsx';
import { AttemptInspector, type DeliveryAttemptView } from './AttemptInspector.tsx';
import { EventCodeCard } from './EventCodeCard.tsx';
import { formatTimestamp, formatTimestampTime, parseEventDate } from '../utils/jsonHighlight.ts';

export interface EventAttemptDelivery {
  id: string;
  status: 'pending' | 'success' | 'failed' | 'retrying' | 'dead' | 'transform_failed';
  attempts: number;
  endpoint_url?: string | null;
  endpoint_name?: string | null;
  last_status_code?: number | null;
  last_response_body?: string | null;
  last_error?: string | null;
  next_retry_at?: string | null;
  first_eligible_at?: string | null;
  completed_at?: string | null;
  attempt_history?: DeliveryAttemptView[];
}

interface EventAttemptsDetailsProps {
  deliveries: EventAttemptDelivery[];
  selectedAttemptId?: string | null;
  onSelectAttempt?: (attemptId: string) => void;
}

function endpointLabel(delivery: EventAttemptDelivery): string {
  return delivery.endpoint_name?.trim() || delivery.endpoint_url || 'Endpoint';
}

export function EventAttemptsDetails({
  deliveries,
  selectedAttemptId,
  onSelectAttempt,
}: EventAttemptsDetailsProps) {
  if (deliveries.length === 0) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="empty-state" style={{ padding: '20px 10px' }}>
            No matching endpoints triggered deliveries for this event.
          </div>
        </div>
      </div>
    );
  }

  const selected = deliveries
    .flatMap((delivery) =>
      (delivery.attempt_history ?? []).map((attempt) => ({
        attempt,
        label: endpointLabel(delivery),
      })),
    )
    .find((item) => item.attempt.id === selectedAttemptId);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {deliveries.map((delivery) => {
        const completed = parseEventDate(delivery.completed_at);
        const nextRetry = parseEventDate(delivery.next_retry_at);
        return (
          <div key={delivery.id} className="card">
            <div className="card-header">
              <div>
                <h3 className="card-title">{endpointLabel(delivery)}</h3>
                {delivery.endpoint_name?.trim() && delivery.endpoint_url ? (
                  <div className="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '3px' }}>
                    {delivery.endpoint_url}
                  </div>
                ) : null}
              </div>
              <StatusBadge status={delivery.status} />
            </div>
            <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px', fontSize: '12px', color: 'var(--text-secondary)' }}>
                <span>
                  End result: <strong>{delivery.status.replace('_', ' ')}</strong>
                </span>
                <span>
                  Attempts: <strong className="mono">{delivery.attempts}</strong>
                </span>
                {delivery.last_status_code != null && (
                  <span>
                    HTTP:{' '}
                    <strong
                      className="mono"
                      style={{
                        color:
                          delivery.last_status_code >= 200 && delivery.last_status_code < 300
                            ? 'var(--success-text)'
                            : 'var(--error-text)',
                      }}
                    >
                      {delivery.last_status_code}
                    </strong>
                  </span>
                )}
                {completed ? <span>Completed: {formatTimestamp(completed)}</span> : null}
                {nextRetry && delivery.status !== 'success' && delivery.status !== 'dead' ? (
                  <span style={{ color: 'var(--warning-text)' }}>Next attempt: {formatTimestamp(nextRetry)}</span>
                ) : null}
              </div>

              {delivery.last_error ? (
                <div
                  className="mono"
                  style={{
                    fontSize: '11px',
                    color: 'var(--error-text-strong)',
                    background: 'var(--error-soft)',
                    border: '1px solid var(--error-border)',
                    padding: '6px 8px',
                    borderRadius: '6px',
                    wordBreak: 'break-word',
                  }}
                >
                  {delivery.last_error}
                </div>
              ) : null}

              {Array.isArray(delivery.attempt_history) && delivery.attempt_history.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {delivery.attempt_history.map((attempt) => {
                    const selectedAttempt = selectedAttemptId === attempt.id;
                    const attempted = parseEventDate(attempt.attempted_at);
                    return (
                      <button
                        key={attempt.id}
                        type="button"
                        className="btn btn-ghost btn-xs"
                        onClick={() => onSelectAttempt?.(attempt.id)}
                        style={{
                          justifyContent: 'space-between',
                          width: '100%',
                          border: selectedAttempt ? '1px solid var(--accent-border)' : '1px solid var(--border-color)',
                          background: selectedAttempt ? 'var(--accent-soft)' : 'var(--surface-2)',
                          padding: '6px 8px',
                        }}
                      >
                        <span className="mono">#{attempt.attempt}</span>
                        <span style={{ color: attempt.status === 'success' ? 'var(--success-text)' : 'var(--error-text)' }}>
                          {attempt.response_status ?? attempt.status}
                        </span>
                        <span style={{ color: 'var(--text-muted)' }}>
                          {attempted ? formatTimestampTime(attempted) : '—'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : delivery.attempts > 0 ? (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  Attempt snapshots are available for deliveries made after this update.
                </div>
              ) : (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>No HTTP attempts yet.</div>
              )}
            </div>
          </div>
        );
      })}

      {deliveries.some((delivery) => delivery.last_response_body) ? (
        <EventCodeCard
          title="Last Response Body"
          value={
            deliveries.find((delivery) => delivery.id === selected?.attempt.delivery_id)?.last_response_body
            ?? deliveries.find((delivery) => delivery.last_response_body)?.last_response_body
          }
          maxHeight="220px"
        />
      ) : null}

      {selected ? <AttemptInspector attempt={selected.attempt} endpointLabel={selected.label} /> : null}
    </div>
  );
}
