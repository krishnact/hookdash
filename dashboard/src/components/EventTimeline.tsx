import { parseEventDate } from '../utils/jsonHighlight.ts';
import type { DeliveryAttemptView } from './AttemptInspector.tsx';

export type EventTimelineKind = 'reception' | 'transform' | 'attempt';

export interface EventTimelineItem {
  id: string;
  kind: EventTimelineKind;
  at: string | null;
  title: string;
  subtitle: string;
  tone: 'success' | 'error' | 'warning' | 'neutral' | 'accent';
  deliveryId?: string;
  attemptId?: string;
}

interface EventTimelineDelivery {
  id: string;
  status: string;
  created_at?: string | null;
  endpoint_url?: string | null;
  endpoint_name?: string | null;
  router_name?: string | null;
  transform_failed_stage?: string | null;
  attempt_history?: DeliveryAttemptView[];
}

interface EventTimelineProps {
  receivedAt: string;
  sourceName: string;
  deliveries: EventTimelineDelivery[];
  onSelect: (item: EventTimelineItem) => void;
}

const TONE_COLOR: Record<EventTimelineItem['tone'], string> = {
  success: 'var(--success-color)',
  error: 'var(--error-color)',
  warning: 'var(--warning-color)',
  accent: 'var(--accent-color)',
  neutral: 'var(--text-muted)',
};

function endpointLabel(delivery: EventTimelineDelivery): string {
  return delivery.endpoint_name?.trim() || delivery.endpoint_url || 'Endpoint';
}

export function buildEventTimelineItems(
  receivedAt: string,
  sourceName: string,
  deliveries: EventTimelineDelivery[],
): EventTimelineItem[] {
  const items: EventTimelineItem[] = [
    {
      id: 'reception',
      kind: 'reception',
      at: receivedAt,
      title: 'Received',
      subtitle: `Incoming webhook from ${sourceName}`,
      tone: 'accent',
    },
  ];

  for (const delivery of deliveries) {
    const failed = delivery.status === 'transform_failed' || Boolean(delivery.transform_failed_stage);
    items.push({
      id: `transform:${delivery.id}`,
      kind: 'transform',
      at: delivery.created_at ?? receivedAt,
      title: 'Transformation',
      subtitle: `${delivery.router_name || 'Router'} → ${endpointLabel(delivery)}`,
      tone: failed ? 'error' : 'success',
      deliveryId: delivery.id,
    });

    for (const attempt of delivery.attempt_history ?? []) {
      items.push({
        id: `attempt:${attempt.id}`,
        kind: 'attempt',
        at: attempt.attempted_at,
        title: `Attempt #${attempt.attempt}`,
        subtitle: `${endpointLabel(delivery)} · ${attempt.response_status ?? attempt.status}`,
        tone: attempt.status === 'success' ? 'success' : 'error',
        deliveryId: delivery.id,
        attemptId: attempt.id,
      });
    }
  }

  return items;
}

export function EventTimeline({ receivedAt, sourceName, deliveries, onSelect }: EventTimelineProps) {
  const items = buildEventTimelineItems(receivedAt, sourceName, deliveries);

  return (
    <div className="card">
      <div className="card-header">
        <h3 className="card-title">Timeline</h3>
        <span className="badge badge-neutral mono">{items.length}</span>
      </div>
      <div className="card-body">
        <div className="event-timeline">
          {items.map((item, index) => {
            const when = parseEventDate(item.at);
            return (
              <button
                key={item.id}
                type="button"
                className="event-timeline-item"
                onClick={() => onSelect(item)}
              >
                <span className="event-timeline-rail" aria-hidden="true">
                  <span className="event-timeline-dot" style={{ background: TONE_COLOR[item.tone] }} />
                  {index < items.length - 1 ? <span className="event-timeline-line" /> : null}
                </span>
                <span className="event-timeline-body">
                  <span className="event-timeline-title">{item.title}</span>
                  <span className="event-timeline-subtitle">{item.subtitle}</span>
                </span>
                <span className="event-timeline-time mono">
                  {when ? when.toLocaleString() : '—'}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
