import { ShieldAlertIcon, ShieldCheckIcon } from './Icons.tsx';
import { EventCodeCard } from './EventCodeCard.tsx';
import { prettyJson } from '../utils/jsonHighlight.ts';

export interface EventInputDetailsEvent {
  source_name: string;
  source_provider?: string | null;
  event_type?: string | null;
  signature_valid?: number | null;
  body?: string | null;
  headers?: string | null;
  query?: string | null;
  content_type?: string | null;
}

interface EventInputDetailsProps {
  event: EventInputDetailsEvent;
}

export function EventInputDetails({ event }: EventInputDetailsProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div className="card">
        <div className="card-header">
          <h3 className="card-title">Metadata</h3>
          <span className="badge badge-neutral">{event.source_provider || 'generic'}</span>
        </div>
        <div className="card-body">
          <div className="form-grid-3" style={{ gap: '14px' }}>
            <div>
              <div className="field-hint">Source</div>
              <div style={{ fontWeight: 500, marginTop: '2px' }}>{event.source_name}</div>
            </div>
            <div>
              <div className="field-hint">Event Type</div>
              <div className="mono" style={{ fontSize: '12px', marginTop: '2px' }}>
                {event.event_type || 'none'}
              </div>
            </div>
            <div>
              <div className="field-hint">Signature</div>
              <div style={{ marginTop: '2px' }}>
                {event.signature_valid === 1 ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--success-text)', fontSize: '12px' }}>
                    <ShieldCheckIcon size={13} /> Valid
                  </span>
                ) : event.signature_valid === 0 ? (
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--error-text)', fontSize: '12px' }}>
                    <ShieldAlertIcon size={13} /> Invalid
                  </span>
                ) : (
                  <span style={{ color: 'var(--text-muted)', fontSize: '12px' }}>Unchecked</span>
                )}
              </div>
            </div>
            {event.content_type ? (
              <div>
                <div className="field-hint">Content Type</div>
                <div className="mono" style={{ fontSize: '12px', marginTop: '2px' }}>
                  {event.content_type}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="split-layout-even">
        <EventCodeCard
          title="Query Parameters"
          value={event.query}
          maxHeight="220px"
          emptyLabel="(none)"
        />
        <EventCodeCard
          title="Request Headers"
          value={prettyJson(event.headers) || event.headers}
          maxHeight="220px"
        />
      </div>

      <EventCodeCard title="Payload Body" value={event.body} maxHeight="420px" />
    </div>
  );
}
