import { useState, useEffect } from 'react';
import { api } from '../api/client.ts';
import { copyToClipboard } from '../utils/clipboard.ts';
import { formatTimestamp, parseEventDate } from '../utils/jsonHighlight.ts';
import { EventAttemptsDetails } from './EventAttemptsDetails.tsx';
import { EventInputDetails } from './EventInputDetails.tsx';
import { EventTimeline, type EventTimelineItem } from './EventTimeline.tsx';
import { EventTransformationDetails } from './EventTransformationDetails.tsx';
import {
  ArrowLeftIcon,
  CheckIcon,
  CopyIcon,
  RefreshIcon,
  TrashIcon,
  XIcon,
} from './Icons.tsx';

interface EventDetailProps {
  eventId: string;
  onBack: () => void;
}

type EventDetailTab = 'timeline' | 'input' | 'transform' | 'attempts';

const EVENT_DETAIL_TABS: { id: EventDetailTab; label: string }[] = [
  { id: 'timeline', label: 'Timeline' },
  { id: 'input', label: 'Input' },
  { id: 'transform', label: 'Transformation' },
  { id: 'attempts', label: 'Attempts' },
];

export function EventDetail({ eventId, onBack }: EventDetailProps) {
  const [event, setEvent] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [reprocessing, setReprocessing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [copiedId, setCopiedId] = useState(false);
  const [tab, setTab] = useState<EventDetailTab>('timeline');
  const [drillItem, setDrillItem] = useState<EventTimelineItem | null>(null);
  const [selectedAttemptId, setSelectedAttemptId] = useState<string | null>(null);

  const fetchDetail = async () => {
    try {
      setLoading(true);
      const data = await api.getEvent(eventId);
      setEvent(data);
      setError(null);
      const history = (data.deliveries ?? []).flatMap((del: any) => del.attempt_history ?? []);
      setSelectedAttemptId((prev) => {
        if (prev && history.some((item: { id: string }) => item.id === prev)) return prev;
        return history.length > 0 ? history[history.length - 1].id : null;
      });
    } catch (err: any) {
      setError(err.message || 'Failed to load event details');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchDetail();
  }, [eventId]);

  const handleCopyId = async () => {
    const ok = await copyToClipboard(event.id);
    if (ok) {
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1800);
    } else {
      setFeedback({ type: 'error', message: 'Could not copy to clipboard. Please copy manually.' });
    }
  };

  const handleReplay = async () => {
    if (!window.confirm('Replay all active endpoint deliveries for this event?')) return;
    try {
      setReplaying(true);
      setFeedback(null);
      await api.replayEvent(eventId);
      setFeedback({ type: 'success', message: 'Event deliveries requeued.' });
      fetchDetail();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Replay failed: ${err.message}` });
    } finally {
      setReplaying(false);
    }
  };

  const handleReprocessTransformFailed = async () => {
    if (!window.confirm('Reprocess Transform Failed deliveries for this event? Original timestamps are kept.')) return;
    try {
      setReprocessing(true);
      setFeedback(null);
      const res = await api.reprocessEventTransformFailed(eventId);
      setFeedback({
        type: 'success',
        message: `Requeued ${res.requeued ?? 0} parked delivery(ies). ${res.still_failed ?? 0} still failed, ${res.dropped ?? 0} dropped.`,
      });
      fetchDetail();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Reprocess failed: ${err.message}` });
    } finally {
      setReprocessing(false);
    }
  };

  const handleDelete = async () => {
    if (!window.confirm('Delete this event permanently? This cannot be undone.')) return;
    try {
      setDeleting(true);
      await api.deleteEvent(eventId);
      onBack();
    } catch (err: any) {
      setFeedback({ type: 'error', message: `Delete failed: ${err.message}` });
      setDeleting(false);
    }
  };

  const openTab = (next: EventDetailTab) => {
    setTab(next);
    setDrillItem(null);
  };

  const openTimelineItem = (item: EventTimelineItem) => {
    setTab('timeline');
    setDrillItem(item);
    if (item.attemptId) setSelectedAttemptId(item.attemptId);
  };

  if (loading) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading event details...</div>;
  }

  if (error || !event) {
    return (
      <div className="card">
        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px', alignItems: 'flex-start' }}>
          <div style={{ color: 'var(--error-text)' }}>{error || 'Event not found'}</div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <ArrowLeftIcon size={13} /> Back to Events
          </button>
        </div>
      </div>
    );
  }

  const receivedDate = parseEventDate(event.received_at);
  const deliveries = Array.isArray(event.deliveries) ? event.deliveries : [];
  const selectedAttempt = deliveries
    .flatMap((del: any) => del.attempt_history ?? [])
    .find((item: { id: string }) => item.id === selectedAttemptId);
  const drillTitle = drillItem?.kind === 'attempt' && selectedAttempt
    ? `Attempt #${selectedAttempt.attempt}`
    : drillItem?.title;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }} className="animate-fade-in">
      <div className="card" style={{ padding: '12px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack}>
            <ArrowLeftIcon size={13} /> Back
          </button>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="code-chip" style={{ fontSize: '12px' }}>{event.id}</span>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              onClick={() => void handleCopyId()}
              title="Copy Event ID"
            >
              {copiedId ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
            </button>
          </div>
          <span style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
            {receivedDate ? formatTimestamp(receivedDate) : '—'}
          </span>
        </div>

        <div style={{ display: 'flex', gap: '8px' }}>
          {deliveries.some((del: any) => del.status === 'transform_failed') && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleReprocessTransformFailed}
              disabled={reprocessing}
            >
              {reprocessing ? 'Reprocessing...' : 'Reprocess Transform Failed'}
            </button>
          )}
          <button type="button" className="btn btn-secondary btn-sm" onClick={fetchDetail} disabled={loading}>
            <RefreshIcon size={13} />
            Refresh
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={handleReplay} disabled={replaying}>
            <RefreshIcon size={13} />
            {replaying ? 'Replaying...' : 'Replay'}
          </button>
          <button type="button" className="btn btn-danger btn-sm" onClick={handleDelete} disabled={deleting}>
            <TrashIcon size={13} />
            {deleting ? 'Deleting...' : 'Delete'}
          </button>
        </div>
      </div>

      {feedback && (
        <div className={`banner ${feedback.type === 'success' ? 'banner-success' : 'banner-error'}`}>
          <span>{feedback.message}</span>
          <button type="button" className="banner-close" onClick={() => setFeedback(null)} aria-label="Dismiss">
            <XIcon size={14} />
          </button>
        </div>
      )}

      <div className="settings-tabs" role="tablist" aria-label="Event detail sections">
        {EVENT_DETAIL_TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            id={`event-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls={`event-panel-${item.id}`}
            className={`settings-tab ${tab === item.id ? 'settings-tab-active' : ''}`}
            onClick={() => openTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      {drillItem ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDrillItem(null)}>
              <ArrowLeftIcon size={13} /> Back to timeline
            </button>
            <span style={{ fontSize: '12.5px', color: 'var(--text-secondary)' }}>{drillTitle}</span>
          </div>
          {drillItem.kind === 'reception' ? <EventInputDetails event={event} /> : null}
          {drillItem.kind === 'transform' ? (
            <EventTransformationDetails
              originalBody={event.body}
              originalHeaders={event.headers}
              originalQuery={event.query}
              deliveries={deliveries}
              focusDeliveryId={drillItem.deliveryId}
            />
          ) : null}
          {drillItem.kind === 'attempt' ? (
            <EventAttemptsDetails
              deliveries={deliveries.filter((del: any) => del.id === drillItem.deliveryId)}
              selectedAttemptId={selectedAttemptId}
              onSelectAttempt={setSelectedAttemptId}
            />
          ) : null}
        </div>
      ) : (
        <>
          {tab === 'timeline' ? (
            <div role="tabpanel" id="event-panel-timeline" aria-labelledby="event-tab-timeline">
              <EventTimeline
                receivedAt={event.received_at}
                sourceName={event.source_name}
                deliveries={deliveries}
                onSelect={openTimelineItem}
              />
            </div>
          ) : null}
          {tab === 'input' ? (
            <div role="tabpanel" id="event-panel-input" aria-labelledby="event-tab-input">
              <EventInputDetails event={event} />
            </div>
          ) : null}
          {tab === 'transform' ? (
            <div role="tabpanel" id="event-panel-transform" aria-labelledby="event-tab-transform">
              <EventTransformationDetails
                originalBody={event.body}
                originalHeaders={event.headers}
                originalQuery={event.query}
                deliveries={deliveries}
              />
            </div>
          ) : null}
          {tab === 'attempts' ? (
            <div role="tabpanel" id="event-panel-attempts" aria-labelledby="event-tab-attempts">
              <EventAttemptsDetails
                deliveries={deliveries}
                selectedAttemptId={selectedAttemptId}
                onSelectAttempt={setSelectedAttemptId}
              />
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
