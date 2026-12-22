import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api/client.ts';
import { CodeEditor, type CodeEditorHandle } from './CodeEditor.tsx';
import { PayloadTree, flattenPayloadFields, type InsertMode } from './PayloadTree.tsx';
import {
  CodeIcon,
  MaximizeIcon,
  MinimizeIcon,
  PlayIcon,
  XIcon,
} from './Icons.tsx';

interface SamplePreset {
  id: string;
  label: string;
  eventType: string;
  sourceName: string;
  payload: Record<string, unknown>;
}

const SAMPLE_PRESETS: SamplePreset[] = [
  {
    id: 'preset-order',
    label: 'Order Created',
    eventType: 'order.created',
    sourceName: 'example-orders',
    payload: {
      event: 'order.created',
      status: 'paid',
      total: 4999,
      currency: 'usd',
      customer: { id: 'cus_92a1', email: 'buyer@example.com' },
      items: [{ sku: 'PRO-YEAR', qty: 1, price: 4999 }],
    },
  },
  {
    id: 'preset-stripe',
    label: 'Stripe Payment',
    eventType: 'payment_intent.succeeded',
    sourceName: 'stripe',
    payload: {
      id: 'evt_3QaBc123',
      type: 'payment_intent.succeeded',
      data: {
        object: {
          id: 'pi_991122',
          amount: 12500,
          currency: 'usd',
          status: 'succeeded',
          receipt_email: 'alice@acme.io',
        },
      },
    },
  },
  {
    id: 'preset-github',
    label: 'GitHub Push',
    eventType: 'push',
    sourceName: 'github',
    payload: {
      ref: 'refs/heads/main',
      repository: { full_name: 'acme/hookrelay', private: false },
      pusher: { name: 'krishna', email: 'krishna@example.com' },
      commits: [{ id: 'a1b2c3d', message: 'feat: add transform IDE' }],
    },
  },
  {
    id: 'preset-loadtest',
    label: 'Loadtest Lead',
    eventType: 'lead_created',
    sourceName: 'test',
    payload: {
      event: 'lead_created',
      event_id: 'f4a9e123-0000-4000-8000-000000000001',
      sequence: 42,
      partner_id: 6352,
      payload: {
        first_name: 'Alex',
        last_name: 'Patel',
        email: 'alex@example.invalid',
        zip: '30097',
        score: 88,
        price: 29.95,
      },
    },
  },
];

const SCRIPT_TEMPLATES: { label: string; code: string }[] = [
  {
    label: 'Filter & Drop',
    code: `if (!matchField('status', 'eq', 'paid')) {\n  return { drop: true, reason: 'Only paid orders are forwarded' };\n}\nreturn payload;`,
  },
  {
    label: 'Enrich Payload',
    code: `return {\n  ...payload,\n  forwarded_by: 'hookrelay',\n  source: source_name,\n  received_event_type: event_type,\n};`,
  },
  {
    label: 'Reshape Fields',
    code: `return {\n  event: event_type,\n  email: getField('customer.email', null),\n  total: getField('total', 0),\n  first_sku: getField('items.0.sku', null),\n};`,
  },
  {
    label: 'Modify Headers',
    code: `return {\n  payload,\n  headers: {\n    ...headers,\n    'x-hookrelay-source': source_name,\n    'x-hookrelay-event': event_type || 'unknown',\n  },\n};`,
  },
];

interface RecentEventItem {
  id: string;
  event_type: string | null;
  source_name: string;
  received_at: string;
}

interface PreviewOutput {
  ok: boolean;
  dropped?: boolean;
  dropReason?: string | null;
  body?: string;
  headers?: Record<string, string>;
  durationMs?: number;
  error?: string;
}

interface TransformEditorProps {
  value: string;
  onChange: (value: string) => void;
  sourceName?: string;
  flush?: boolean;
  fill?: boolean;
}

export function TransformEditor({ value, onChange, sourceName, flush = false, fill = false }: TransformEditorProps) {
  const [maximized, setMaximized] = useState(false);
  const [sampleJson, setSampleJson] = useState(() =>
    JSON.stringify(SAMPLE_PRESETS[0].payload, null, 2),
  );
  const [sampleSource, setSampleSource] = useState<string>(sourceName || SAMPLE_PRESETS[0].sourceName);
  const [sampleEventType, setSampleEventType] = useState<string>(SAMPLE_PRESETS[0].eventType);
  const [sampleView, setSampleView] = useState<'tree' | 'json'>('tree');
  const [insertMode, setInsertMode] = useState<InsertMode>('getField');
  const [selectedSampleId, setSelectedSampleId] = useState<string>('preset-order');

  const [recentEvents, setRecentEvents] = useState<RecentEventItem[]>([]);
  const [loadingSample, setLoadingSample] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<PreviewOutput | null>(null);

  const inlineEditorRef = useRef<CodeEditorHandle | null>(null);
  const modalEditorRef = useRef<CodeEditorHandle | null>(null);

  // Sync source name hint when endpoint's source changes
  useEffect(() => {
    if (sourceName) setSampleSource(sourceName);
  }, [sourceName]);

  // Fetch recent real events for the sample picker when opened / maximized
  useEffect(() => {
    let active = true;
    const params: Record<string, any> = { per_page: 20 };
    if (sourceName) params.source = sourceName;
    api
      .getEvents(params)
      .then((res) => {
        if (!active) return;
        const rows = Array.isArray(res?.data) ? res.data : [];
        if (rows.length === 0 && sourceName) {
          // Fallback to any recent event if selected source has none yet
          api
            .getEvents({ per_page: 20 })
            .then((allRes) => {
              if (active && Array.isArray(allRes?.data)) setRecentEvents(allRes.data);
            })
            .catch(() => {});
        } else {
          setRecentEvents(rows);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [sourceName, maximized]);

  // Close maximized editor on Escape (capture so parent SideDrawer stays open)
  useEffect(() => {
    if (!maximized) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        setMaximized(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [maximized]);

  const parsedSample = useMemo(() => {
    try {
      return { ok: true as const, data: JSON.parse(sampleJson) as unknown };
    } catch {
      return { ok: false as const, data: null };
    }
  }, [sampleJson]);

  const fieldSuggestions = useMemo(
    () => (parsedSample.ok ? flattenPayloadFields(parsedSample.data) : []),
    [parsedSample],
  );

  const handleSelectSample = async (id: string) => {
    setSelectedSampleId(id);
    const preset = SAMPLE_PRESETS.find((p) => p.id === id);
    if (preset) {
      setSampleJson(JSON.stringify(preset.payload, null, 2));
      setSampleEventType(preset.eventType);
      setSampleSource(sourceName || preset.sourceName);
      setPreview(null);
      return;
    }

    if (id.startsWith('event:')) {
      const eventId = id.slice('event:'.length);
      try {
        setLoadingSample(true);
        const ev = await api.getEvent(eventId);
        let formatted = ev.body || '{}';
        try {
          formatted = JSON.stringify(JSON.parse(formatted), null, 2);
        } catch {
          // Keep raw string
        }
        setSampleJson(formatted);
        setSampleEventType(ev.event_type || '');
        setSampleSource(ev.source_name || sourceName || 'sample');
        setPreview(null);
      } catch (err: any) {
        setPreview({ ok: false, error: `Failed to load event: ${err.message}` });
      } finally {
        setLoadingSample(false);
      }
    }
  };

  const handleRunPreview = async () => {
    if (!value.trim()) return;
    let payloadArg: unknown = sampleJson;
    try {
      payloadArg = JSON.parse(sampleJson);
    } catch {
      payloadArg = sampleJson;
    }

    try {
      setPreviewing(true);
      const res = await api.previewTransform({
        script: value,
        payload: payloadArg,
        event_type: sampleEventType || null,
        source_name: sampleSource || 'sample',
      });

      if (res.dropped) {
        setPreview({
          ok: true,
          dropped: true,
          dropReason: res.drop_reason ?? null,
          durationMs: res.duration_ms,
        });
        return;
      }

      let formattedBody = res.body ?? '';
      try {
        formattedBody = JSON.stringify(JSON.parse(formattedBody), null, 2);
      } catch {
        // Keep raw body
      }

      setPreview({
        ok: true,
        dropped: false,
        body: formattedBody,
        headers: res.headers,
        durationMs: res.duration_ms,
      });
    } catch (err: any) {
      setPreview({
        ok: false,
        error: err.message || 'Transform preview failed',
      });
    } finally {
      setPreviewing(false);
    }
  };

  const insertSnippet = (snippet: string) => {
    const target = maximized ? modalEditorRef.current : inlineEditorRef.current;
    if (target) {
      target.insertAtCursor(snippet);
    } else {
      onChange(value ? `${value}\n${snippet}` : snippet);
    }
  };

  const renderSamplePicker = (compact = false) => (
    <select
      className="input mono"
      style={{
        fontSize: '11.5px',
        padding: compact ? '4px 8px' : '5px 8px',
        width: compact ? '100%' : '100%',
      }}
      value={selectedSampleId}
      onChange={(e) => void handleSelectSample(e.target.value)}
      disabled={loadingSample}
      aria-label="Select sample payload"
    >
      <optgroup label="Built-in Samples">
        {SAMPLE_PRESETS.map((p) => (
          <option key={p.id} value={p.id}>
            Sample: {p.label}
          </option>
        ))}
      </optgroup>
      {recentEvents.length > 0 && (
        <optgroup label={sourceName ? `Recent Events (${sourceName})` : 'Recent Events'}>
          {recentEvents.map((ev) => (
            <option key={ev.id} value={`event:${ev.id}`}>
              {ev.source_name} · {ev.event_type || 'event'} · {ev.id.slice(0, 10)}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );

  const renderPreviewSummary = (height?: string) => {
    if (!preview) {
      return (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            minHeight: height ? '200px' : '80px',
            padding: '16px',
            fontSize: '12px',
            color: 'var(--text-muted)',
            background: '#0a0b0f',
            border: '1px solid var(--border-color)',
            borderRadius: '6px',
            textAlign: 'center',
          }}
        >
          Click <strong style={{ margin: '0 4px', color: 'var(--text-secondary)' }}>Run Preview</strong> (or press <code className="code-chip" style={{ margin: '0 4px' }}>Ctrl+Enter</code>) to test against the sample payload.
        </div>
      );
    }

    if (!preview.ok) {
      return (
        <div className="banner banner-error" style={{ fontSize: '12px', alignItems: 'flex-start' }}>
          <pre className="mono" style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {preview.error}
          </pre>
        </div>
      );
    }

    if (preview.dropped) {
      return (
        <div
          style={{
            padding: '14px',
            borderRadius: '6px',
            background: 'rgba(245, 158, 11, 0.1)',
            border: '1px solid rgba(245, 158, 11, 0.3)',
            color: '#fcd34d',
            fontSize: '12.5px',
            display: 'flex',
            flexDirection: 'column',
            gap: '6px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>Event DROPPED (not forwarded)</strong>
            <span className="mono" style={{ fontSize: '11px', opacity: 0.8 }}>
              {preview.durationMs}ms
            </span>
          </div>
          {preview.dropReason && <div style={{ opacity: 0.9 }}>Reason: {preview.dropReason}</div>}
          <div style={{ fontSize: '11.5px', opacity: 0.75 }}>
            Does not consume retries or open the circuit breaker.
          </div>
        </div>
      );
    }

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1, minHeight: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span className="badge badge-success">
            <span className="badge-dot" />
            Forwarded
          </span>
          <span className="mono" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
            {preview.durationMs}ms
          </span>
        </div>
        <CodeEditor
          value={preview.body ?? ''}
          language="json"
          readOnly
          height={height}
          minHeight="110px"
          ariaLabel="Transformed payload preview"
        />
        {preview.headers && Object.keys(preview.headers).length > 0 && (
          <details style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
            <summary style={{ cursor: 'pointer', userSelect: 'none' }}>
              Output headers ({Object.keys(preview.headers).length})
            </summary>
            <pre className="code-block" style={{ fontSize: '11px', marginTop: '6px', maxHeight: '140px' }}>
              {JSON.stringify(preview.headers, null, 2)}
            </pre>
          </details>
        )}
      </div>
    );
  };

  return (
    <>
      {/* Inline Compact Editor inside Endpoint Form */}
      <div
        className={`field${fill ? ' transform-editor-fill' : ''}`}
        style={flush ? undefined : { borderTop: '1px solid var(--border-color)', paddingTop: '12px' }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <label className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
            <CodeIcon size={13} />
            Payload Transform &amp; Filter (JS)
          </label>
          <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-secondary btn-xs"
              onClick={handleRunPreview}
              disabled={previewing || !value.trim()}
              title="Run preview (Ctrl+Enter)"
            >
              <PlayIcon size={10} />
              {previewing ? 'Running...' : 'Preview'}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-xs"
              onClick={() => setMaximized(true)}
              title="Open maximized transform editor with drag-and-drop payload fields"
            >
              <MaximizeIcon size={11} />
              Maximize
            </button>
          </div>
        </div>

        <div className={fill ? 'transform-editor-pane' : undefined}>
          <CodeEditor
            ref={inlineEditorRef}
            value={value}
            onChange={(next) => {
              onChange(next);
              setPreview(null);
            }}
            language="javascript"
            minHeight={fill ? '160px' : '130px'}
            height={fill ? '100%' : '160px'}
            fieldSuggestions={fieldSuggestions}
            onRunShortcut={handleRunPreview}
            placeholder={`// Drop fields or press Ctrl+Space for autocomplete\nif (matchField('status', 'neq', 'paid')) {\n  return { drop: true, reason: 'skip unpaid' };\n}\nreturn payload;`}
            ariaLabel="Payload transform JavaScript editor"
          />
        </div>

        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' }}>
          <div style={{ flex: 1, minWidth: '150px' }}>{renderSamplePicker(true)}</div>
          <select
            className="input"
            style={{ width: 'auto', fontSize: '11px', padding: '4px 6px' }}
            value=""
            onChange={(e) => {
              const tpl = SCRIPT_TEMPLATES.find((t) => t.label === e.target.value);
              if (tpl) {
                onChange(tpl.code);
                setPreview(null);
              }
            }}
            aria-label="Insert script template"
          >
            <option value="">Templates…</option>
            {SCRIPT_TEMPLATES.map((t) => (
              <option key={t.label} value={t.label}>
                {t.label}
              </option>
            ))}
          </select>
        </div>

        <span className="field-hint">
          Click <strong style={{ color: 'var(--text-secondary)' }}>Maximize</strong> to drag &amp; drop sample payload fields and test in a 3-pane editor.
        </span>

        {preview && (
          <div className={fill ? 'transform-editor-preview' : undefined} style={{ marginTop: '4px' }}>
            {renderPreviewSummary()}
          </div>
        )}
      </div>

      {/* Maximized 3-Pane Transform IDE Modal (portaled to body so parent transforms never clip it) */}
      {maximized && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Payload Transform & Filter Studio"
          style={{
            position: 'fixed',
            inset: 0,
            width: '100vw',
            height: '100dvh',
            zIndex: 1100,
            background: 'rgba(5, 6, 10, 0.86)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            flexDirection: 'column',
            padding: '16px',
          }}
        >
          <div
            className="card"
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              minHeight: 0,
              boxShadow: '0 24px 64px rgba(0,0,0,0.7)',
            }}
          >
            {/* Modal Header */}
            <div className="card-header" style={{ padding: '12px 18px', flexShrink: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <CodeIcon size={16} style={{ color: '#60a5fa' }} />
                <div>
                  <h2 className="card-title">Payload Transform &amp; Filter Editor</h2>
                  <p className="card-subtitle">
                    Drag fields from the sample payload into the JS editor · Press <code className="code-chip">Ctrl+Enter</code> to preview
                  </p>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleRunPreview}
                  disabled={previewing || !value.trim()}
                >
                  <PlayIcon size={12} />
                  {previewing ? 'Running...' : 'Run Preview'}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setMaximized(false)}
                >
                  <MinimizeIcon size={12} />
                  Done
                </button>
              </div>
            </div>

            {/* 3-Pane IDE Body */}
            <div
              style={{
                flex: 1,
                minHeight: 0,
                display: 'grid',
                gridTemplateColumns: 'minmax(260px, 0.95fr) minmax(380px, 1.45fr) minmax(260px, 0.95fr)',
                gap: '0',
                overflow: 'hidden',
              }}
            >
              {/* LEFT PANE: Sample Payload Tree / JSON Editor */}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  minHeight: 0,
                  borderRight: '1px solid var(--border-color)',
                  padding: '12px 14px',
                  gap: '10px',
                  overflow: 'hidden',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="field-label" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontSize: '10.5px', color: 'var(--text-muted)' }}>
                    Sample Payload
                  </span>
                  <div style={{ display: 'flex', gap: '4px' }}>
                    <button
                      type="button"
                      className={`btn btn-xs ${sampleView === 'tree' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setSampleView('tree')}
                    >
                      Tree
                    </button>
                    <button
                      type="button"
                      className={`btn btn-xs ${sampleView === 'json' ? 'btn-primary' : 'btn-secondary'}`}
                      onClick={() => setSampleView('json')}
                    >
                      JSON
                    </button>
                  </div>
                </div>

                {renderSamplePicker(false)}

                {sampleView === 'tree' && (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginRight: '2px' }}>Drop as:</span>
                      {(['getField', 'matchField', 'payload'] as InsertMode[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          className={`btn btn-xs mono ${insertMode === mode ? 'btn-primary' : 'btn-secondary'}`}
                          onClick={() => setInsertMode(mode)}
                          style={{ fontSize: '10.5px' }}
                        >
                          {mode === 'payload' ? 'payload.' : `${mode}()`}
                        </button>
                      ))}
                    </div>

                    <div
                      style={{
                        flex: 1,
                        minHeight: 0,
                        overflowY: 'auto',
                        background: '#0a0b0f',
                        border: '1px solid var(--border-color)',
                        borderRadius: '6px',
                      }}
                    >
                      <PayloadTree
                        data={parsedSample.ok ? parsedSample.data : null}
                        insertMode={insertMode}
                        onInsertSnippet={insertSnippet}
                      />
                    </div>
                  </>
                )}

                {sampleView === 'json' && (
                  <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
                    <CodeEditor
                      value={sampleJson}
                      onChange={setSampleJson}
                      language="json"
                      height="100%"
                      minHeight="240px"
                      ariaLabel="Sample JSON payload editor"
                    />
                  </div>
                )}

                <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  Drag any field into the editor or click it to insert at cursor.
                </div>
              </div>

              {/* CENTER PANE: JavaScript Transform Editor */}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  minHeight: 0,
                  borderRight: '1px solid var(--border-color)',
                  padding: '12px 14px',
                  gap: '10px',
                  overflow: 'hidden',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                  <span className="field-label" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontSize: '10.5px', color: 'var(--text-muted)' }}>
                    JavaScript Transform &amp; Filter
                  </span>
                  <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                    {SCRIPT_TEMPLATES.map((tpl) => (
                      <button
                        key={tpl.label}
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => {
                          onChange(tpl.code);
                          setPreview(null);
                        }}
                      >
                        {tpl.label}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => insertSnippet("return { drop: true, reason: 'filtered' };\n")}
                    >
                      + Drop
                    </button>
                  </div>
                </div>

                <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
                  <CodeEditor
                    ref={modalEditorRef}
                    value={value}
                    onChange={(next) => {
                      onChange(next);
                      setPreview(null);
                    }}
                    language="javascript"
                    height="100%"
                    minHeight="320px"
                    fieldSuggestions={fieldSuggestions}
                    onRunShortcut={handleRunPreview}
                    placeholder={`// Drag fields from the left panel or use getField() / matchField()\nif (!matchField('data.amount', 'gte', 1000)) {\n  return { drop: true, reason: 'below threshold' };\n}\nreturn payload;`}
                    ariaLabel="Maximized JavaScript transform editor"
                  />
                </div>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '11px', color: 'var(--text-muted)' }}>
                  <span>Vars:</span>
                  <code className="code-chip" style={{ fontSize: '10.5px' }}>payload</code>
                  <code className="code-chip" style={{ fontSize: '10.5px' }}>headers</code>
                  <code className="code-chip" style={{ fontSize: '10.5px' }}>event_type</code>
                  <code className="code-chip" style={{ fontSize: '10.5px' }}>source_name</code>
                  <code className="code-chip" style={{ fontSize: '10.5px' }}>getField()</code>
                  <code className="code-chip" style={{ fontSize: '10.5px' }}>matchField()</code>
                </div>
              </div>

              {/* RIGHT PANE: Live Preview Output */}
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  minHeight: 0,
                  padding: '12px 14px',
                  gap: '10px',
                  overflowY: 'auto',
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span className="field-label" style={{ textTransform: 'uppercase', letterSpacing: '0.06em', fontSize: '10.5px', color: 'var(--text-muted)' }}>
                    Preview Output
                  </span>
                  {preview && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => setPreview(null)}
                    >
                      <XIcon size={11} /> Clear
                    </button>
                  )}
                </div>

                {renderPreviewSummary('340px')}
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
