import { StatusBadge } from './StatusBadge.tsx';
import { EventCodeCard } from './EventCodeCard.tsx';

export interface EventTransformDelivery {
  id: string;
  status: 'pending' | 'success' | 'failed' | 'retrying' | 'dead' | 'transform_failed';
  endpoint_url?: string | null;
  endpoint_name?: string | null;
  router_name?: string | null;
  router_transformed_body?: string | null;
  router_transformed_headers?: string | null;
  router_transformed_query?: string | null;
  transform_failed_stage?: string | null;
  last_error?: string | null;
  created_at?: string | null;
}

interface EventTransformationDetailsProps {
  originalBody?: string | null;
  originalHeaders?: string | null;
  originalQuery?: string | null;
  deliveries: EventTransformDelivery[];
  focusDeliveryId?: string | null;
}

function endpointLabel(delivery: EventTransformDelivery): string {
  return delivery.endpoint_name?.trim() || delivery.endpoint_url || 'Endpoint';
}

export function EventTransformationDetails({
  originalBody,
  originalHeaders,
  originalQuery,
  deliveries,
  focusDeliveryId,
}: EventTransformationDetailsProps) {
  const visible = focusDeliveryId
    ? deliveries.filter((delivery) => delivery.id === focusDeliveryId)
    : deliveries;

  if (visible.length === 0) {
    return (
      <div className="card">
        <div className="card-body">
          <div className="empty-state" style={{ padding: '20px 10px' }}>
            No deliveries were created, so no transformation ran for this event.
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {visible.map((delivery) => {
        const transformedBody = delivery.router_transformed_body ?? originalBody ?? '';
        const transformedHeaders = delivery.router_transformed_headers ?? originalHeaders ?? '';
        const transformedQuery = delivery.router_transformed_query ?? originalQuery ?? '';
        const bodyChanged = (delivery.router_transformed_body ?? originalBody ?? '') !== (originalBody ?? '');
        const failed = delivery.status === 'transform_failed' || Boolean(delivery.transform_failed_stage);

        return (
          <div key={delivery.id} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div className="card">
              <div className="card-header">
                <h3 className="card-title">Transformation</h3>
                <StatusBadge status={delivery.status} />
              </div>
              <div className="card-body">
                <div className="form-grid-3" style={{ gap: '14px' }}>
                  <div>
                    <div className="field-hint">Router</div>
                    <div style={{ fontWeight: 500, marginTop: '2px' }}>{delivery.router_name || 'Default router'}</div>
                  </div>
                  <div>
                    <div className="field-hint">Endpoint</div>
                    <div style={{ fontWeight: 500, marginTop: '2px' }}>{endpointLabel(delivery)}</div>
                    {delivery.endpoint_name?.trim() && delivery.endpoint_url ? (
                      <div className="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '2px' }}>
                        {delivery.endpoint_url}
                      </div>
                    ) : null}
                  </div>
                  <div>
                    <div className="field-hint">Result</div>
                    <div style={{ marginTop: '2px', fontSize: '12px', color: failed ? '#f87171' : 'var(--text-secondary)' }}>
                      {failed
                        ? `Failed${delivery.transform_failed_stage ? ` at ${delivery.transform_failed_stage}` : ''}`
                        : bodyChanged
                          ? 'Payload transformed'
                          : 'Passed through'}
                    </div>
                  </div>
                </div>
                {failed && delivery.last_error ? (
                  <div
                    className="mono"
                    style={{
                      marginTop: '12px',
                      fontSize: '11px',
                      color: '#fca5a5',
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
              </div>
            </div>

            <div className="split-layout-even">
              <EventCodeCard title="Original Payload" value={originalBody} maxHeight="320px" />
              <EventCodeCard title="Transformed Payload" value={transformedBody} maxHeight="320px" />
            </div>

            <div className="split-layout-even">
              <EventCodeCard title="Original Headers" value={originalHeaders} maxHeight="220px" />
              <EventCodeCard title="Transformed Headers" value={transformedHeaders} maxHeight="220px" />
            </div>

            {(originalQuery || transformedQuery) ? (
              <div className="split-layout-even">
                <EventCodeCard title="Original Query" value={originalQuery} maxHeight="140px" />
                <EventCodeCard title="Transformed Query" value={transformedQuery} maxHeight="140px" />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
