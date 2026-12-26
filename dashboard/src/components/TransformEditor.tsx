import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api/client.ts';
import { CodeEditor, type CodeEditorHandle } from './CodeEditor.tsx';
import { ContextTree, flattenPayloadFields, type InsertMode } from './PayloadTree.tsx';
import type { FieldSuggestion } from './CodeEditor.tsx';
import {
  CodeIcon,
  HelpCircleIcon,
  MaximizeIcon,
  MinimizeIcon,
  PlayIcon,
  XIcon,
} from './Icons.tsx';
import { TransformHelp } from './TransformHelp.tsx';

const SCRIPT_TEMPLATES: { label: string; code: string; routerOnly?: boolean }[] = [
  {
    label: 'Filter & Drop',
    code: `if (!matchField('status', 'eq', 'paid')) {\n  return { payload, decisions: { drop: true, reason: 'Only paid orders are forwarded' } };\n}\nreturn { payload };`,
  },
  {
    label: 'Enrich Payload',
    code: `return {\n  payload: {\n    ...payload,\n    forwarded_by: 'hookrelay',\n    source: source_name,\n    received_event_type: event_type,\n  },\n};`,
  },
  {
    label: 'Reshape Fields',
    code: `return {\n  payload: {\n    event: event_type,\n    email: getField('customer.email', null),\n    total: getField('total', 0),\n    first_sku: getField('items.0.sku', null),\n  },\n};`,
  },
  {
    label: 'Modify Headers',
    code: `return {\n  payload,\n  headers: {\n    ...headers,\n    'x-hookrelay-source': source_name,\n    'x-hookrelay-event': event_type || 'unknown',\n  },\n};`,
  },
  {
    label: 'Route Decisions',
    routerOnly: true,
    code: `return {\n  payload,\n  decisions: {\n    include_endpoints: ['orders-receiver'],\n    delay_ms: 5000,\n    max_retries: 3,\n    dedupe_key: getField('id', event.id),\n  },\n};`,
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
  decisions?: Record<string, unknown> | null;
  body?: string;
  headers?: Record<string, string>;
  query?: string;
  durationMs?: number;
  error?: string;
}

export interface TransformPreviewContext {
  source?: { id?: string | null; name?: string; provider?: string };
  endpoint?: {
    id?: string;
    url?: string;
    drain_policy?: string;
    batch_size?: number | null;
    batch_window_ms?: number | null;
    dynamic?: boolean;
  };
  router?: {
    id?: string | null;
    name?: string;
    endpoints?: Array<{ id: string; name: string | null; url: string; dynamic?: boolean }>;
  };
  workspace?: { id?: string; slug?: string };
}

interface TransformEditorProps {
  value: string;
  onChange: (value: string) => void;
  sourceName?: string;
  flush?: boolean;
  fill?: boolean;
  scope?: 'router' | 'endpoint';
  previewContext?: TransformPreviewContext;
}

const DEFAULT_SAMPLE_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  'user-agent': 'hookrelay-preview',
};

function parseHeaderMap(raw: unknown): Record<string, string> {
  if (!raw) return { ...DEFAULT_SAMPLE_HEADERS };
  if (typeof raw === 'string') {
    try {
      return parseHeaderMap(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_SAMPLE_HEADERS };
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_SAMPLE_HEADERS };
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value !== undefined && value !== null) out[key.toLowerCase()] = String(value);
  }
  return Object.keys(out).length > 0 ? out : { ...DEFAULT_SAMPLE_HEADERS };
}

function flattenContextSuggestions(context: Record<string, unknown>): FieldSuggestion[] {
  const out: FieldSuggestion[] = [];
  for (const [root, value] of Object.entries(context)) {
    if (value === null || value === undefined || typeof value !== 'object') {
      out.push({
        path: root,
        root,
        type: value === null ? 'null' : typeof value,
        preview: value === null || value === undefined ? 'null' : String(value),
      });
      continue;
    }
    out.push({
      path: root,
      root,
      type: Array.isArray(value) ? 'arr' : 'obj',
      preview: Array.isArray(value) ? `[${value.length}]` : `{${Object.keys(value).length}}`,
    });
    for (const field of flattenPayloadFields(value)) {
      out.push({ ...field, path: `${root}.${field.path}`, root });
    }
  }
  return out;
}

export function TransformEditor({
  value,
  onChange,
  sourceName,
  flush = false,
  fill = false,
  scope = 'endpoint',
  previewContext,
}: TransformEditorProps) {
  const templates = SCRIPT_TEMPLATES.filter((tpl) => scope === 'router' || !tpl.routerOnly);
  const [maximized, setMaximized] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [sampleJson, setSampleJson] = useState('{}');
  const [sampleSource, setSampleSource] = useState<string>(sourceName || 'sample');
  const [sampleEventType, setSampleEventType] = useState<string>('');
  const [sampleHeaders, setSampleHeaders] = useState<Record<string, string>>({ ...DEFAULT_SAMPLE_HEADERS });
  const [sampleQuery, setSampleQuery] = useState('');
  const [sampleEventId, setSampleEventId] = useState('evt_preview');
  const [sampleReceivedAt, setSampleReceivedAt] = useState(() => new Date().toISOString());
  const [sampleSourceId, setSampleSourceId] = useState<string | null>(null);
  const [sampleSourceProvider, setSampleSourceProvider] = useState('generic');
  const [sampleSignatureValid, setSampleSignatureValid] = useState<boolean | null>(true);
  const [sampleContentType, setSampleContentType] = useState<string | null>('application/json');
  const [eventIdInput, setEventIdInput] = useState('');
  const [eventLoadError, setEventLoadError] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<{
    sources: any[];
    endpoints: any[];
    routers: any[];
    workspace: { id: string; slug: string };
  }>({ sources: [], endpoints: [], routers: [], workspace: { id: 'ws_default', slug: 'default' } });
  const [sampleView, setSampleView] = useState<'tree' | 'json'>('tree');
  const [insertMode, setInsertMode] = useState<InsertMode>('getField');
  const [selectedSampleId, setSelectedSampleId] = useState<string>('');

  const [recentEvents, setRecentEvents] = useState<RecentEventItem[]>([]);
  const [loadingSample, setLoadingSample] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [preview, setPreview] = useState<PreviewOutput | null>(null);

  const inlineEditorRef = useRef<CodeEditorHandle | null>(null);
  const modalEditorRef = useRef<CodeEditorHandle | null>(null);
  const userPickedEventRef = useRef(false);

  // Sync source name hint when endpoint's source changes
  useEffect(() => {
    if (sourceName) setSampleSource(sourceName);
  }, [sourceName]);

  useEffect(() => {
    let active = true;
    Promise.all([
      api.getSources().catch(() => []),
      api.getEndpoints().catch(() => []),
      api.getRouters().catch(() => []),
      api.getWorkspaces().catch(() => []),
    ]).then(([sources, endpoints, routers, workspaces]) => {
      if (!active) return;
      const workspaceRows = Array.isArray(workspaces) ? workspaces : [];
      const current = workspaceRows.find((row: any) => row.is_default) ?? workspaceRows[0];
      setCatalog({
        sources: Array.isArray(sources) ? sources : [],
        endpoints: Array.isArray(endpoints) ? endpoints : [],
        routers: Array.isArray(routers) ? routers : [],
        workspace: {
          id: current?.id ?? 'ws_default',
          slug: current?.slug ?? 'default',
        },
      });
    });
    return () => {
      active = false;
    };
  }, []);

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
        const applyRows = (nextRows: RecentEventItem[]) => {
          if (!active) return;
          setRecentEvents(nextRows);
          if (!userPickedEventRef.current && nextRows[0]?.id) {
            userPickedEventRef.current = true;
            void loadEventById(nextRows[0].id);
          }
        };
        if (rows.length === 0 && sourceName) {
          // Fallback to any recent event if selected source has none yet
          api
            .getEvents({ per_page: 20 })
            .then((allRes) => {
              applyRows(Array.isArray(allRes?.data) ? allRes.data : []);
            })
            .catch(() => {});
        } else {
          applyRows(rows);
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

  const resolvedContext = useMemo(() => {
    const matchedSource =
      catalog.sources.find((row) => row.name === sampleSource) ??
      catalog.sources.find((row) => row.id === previewContext?.source?.id);
    const loadedEvent = selectedSampleId.startsWith('event:');
    const source = {
      id: loadedEvent ? sampleSourceId ?? matchedSource?.id ?? null : previewContext?.source?.id ?? matchedSource?.id ?? null,
      name: loadedEvent ? sampleSource || matchedSource?.name || 'sample' : previewContext?.source?.name ?? sampleSource ?? matchedSource?.name ?? 'sample',
      provider: loadedEvent ? sampleSourceProvider || matchedSource?.provider || 'generic' : previewContext?.source?.provider ?? matchedSource?.provider ?? 'generic',
    };
    const catalogEndpoints = catalog.endpoints.map((row) => ({
      id: String(row.id),
      name: row.name ?? null,
      url: String(row.url ?? ''),
      drain_policy: row.drain_policy ?? 'fifo',
      batch_size: row.batch_size ?? null,
      batch_window_ms: row.batch_window_ms ?? null,
      dynamic: row.dynamic === true,
    }));
    const routerEndpoints =
      previewContext?.router?.endpoints && previewContext.router.endpoints.length > 0
        ? previewContext.router.endpoints
        : catalogEndpoints.map(({ id, name, url, dynamic }) => ({ id, name, url, dynamic }));
    const matchedEndpoint =
      catalogEndpoints.find((row) => row.id === previewContext?.endpoint?.id) ?? catalogEndpoints[0];
    const endpoint = {
      id: previewContext?.endpoint?.id ?? matchedEndpoint?.id ?? '',
      url: previewContext?.endpoint?.url ?? matchedEndpoint?.url ?? '',
      drain_policy: previewContext?.endpoint?.drain_policy ?? matchedEndpoint?.drain_policy ?? 'fifo',
      batch_size: previewContext?.endpoint?.batch_size ?? matchedEndpoint?.batch_size ?? null,
      batch_window_ms: previewContext?.endpoint?.batch_window_ms ?? matchedEndpoint?.batch_window_ms ?? null,
      dynamic: previewContext?.endpoint?.dynamic ?? matchedEndpoint?.dynamic ?? false,
    };
    const matchedRouter =
      catalog.routers.find((row) => row.id === previewContext?.router?.id) ??
      catalog.routers.find((row) => Array.isArray(row.endpoint_ids) && previewContext?.endpoint?.id && row.endpoint_ids.includes(previewContext.endpoint.id)) ??
      catalog.routers[0];
    const router = {
      id: previewContext?.router?.id ?? matchedRouter?.id ?? null,
      name: previewContext?.router?.name ?? matchedRouter?.name ?? 'default',
      endpoints: routerEndpoints,
    };
    const workspace = {
      id: previewContext?.workspace?.id ?? catalog.workspace.id,
      slug: previewContext?.workspace?.slug ?? catalog.workspace.slug,
    };
    const payload = parsedSample.ok ? parsedSample.data : sampleJson;
    return {
      payload,
      headers: sampleHeaders,
      query: sampleQuery,
      query_string: sampleQuery,
      event_type: sampleEventType || null,
      source_name: source.name,
      source,
      endpoint,
      router,
      workspace,
      request: {
        headers: sampleHeaders,
        content_type: sampleContentType ?? sampleHeaders['content-type'] ?? null,
        received_at: sampleReceivedAt,
        raw_body: sampleJson,
        query: sampleQuery,
        signature_valid: sampleSignatureValid,
      },
      event: {
        id: sampleEventId,
        type: sampleEventType || null,
        received_at: sampleReceivedAt,
        content_type: sampleContentType ?? sampleHeaders['content-type'] ?? null,
        signature_valid: sampleSignatureValid,
      },
      delivery: {
        id: 'del_preview',
        attempt: 1,
        attempts: 0,
        is_batch: false,
        batch_size: 1,
      },
    };
  }, [
    catalog,
    parsedSample,
    previewContext,
    sampleContentType,
    sampleEventId,
    sampleEventType,
    sampleHeaders,
    sampleQuery,
    sampleJson,
    sampleReceivedAt,
    sampleSignatureValid,
    sampleSource,
    sampleSourceId,
    sampleSourceProvider,
    selectedSampleId,
  ]);

  const contextSuggestions = useMemo(
    () => flattenContextSuggestions(resolvedContext as Record<string, unknown>),
    [resolvedContext],
  );

  const applyLoadedEvent = (ev: any, eventId: string) => {
    let formatted = ev.body || '{}';
    try {
      formatted = JSON.stringify(JSON.parse(formatted), null, 2);
    } catch {
      // Keep raw string
    }
    const headers = parseHeaderMap(ev.headers);
    const signature =
      ev.signature_valid === null || ev.signature_valid === undefined
        ? null
        : ev.signature_valid === true || Number(ev.signature_valid) === 1;
    setSampleJson(formatted);
    setSampleEventType(ev.event_type || '');
    setSampleSource(ev.source_name || sourceName || 'sample');
    setSampleSourceId(ev.source_id ?? null);
    setSampleSourceProvider(ev.source_provider || 'generic');
    setSampleHeaders(headers);
    setSampleQuery(typeof ev.query === 'string' ? ev.query : '');
    setSampleEventId(ev.id || eventId);
    setSampleReceivedAt(ev.received_at || new Date().toISOString());
    setSampleSignatureValid(signature);
    setSampleContentType(ev.content_type ?? headers['content-type'] ?? null);
    setSelectedSampleId(`event:${ev.id || eventId}`);
    setEventIdInput(ev.id || eventId);
    setEventLoadError(null);
    setSampleView('tree');
    setPreview(null);
    setRecentEvents((prev) => {
      if (prev.some((row) => row.id === (ev.id || eventId))) return prev;
      return [
        {
          id: ev.id || eventId,
          event_type: ev.event_type ?? null,
          source_name: ev.source_name || sourceName || 'sample',
          received_at: ev.received_at || new Date().toISOString(),
        },
        ...prev,
      ];
    });
  };

  const loadEventById = async (rawId: string) => {
    const eventId = rawId.trim();
    if (!eventId) {
      setEventLoadError('Enter an event id.');
      return;
    }
    try {
      userPickedEventRef.current = true;
      setLoadingSample(true);
      setEventLoadError(null);
      const ev = await api.getEvent(eventId);
      applyLoadedEvent(ev, eventId);
    } catch (err: any) {
      const message = err?.message || 'Event not found';
      setEventLoadError(`Failed to load event: ${message}`);
    } finally {
      setLoadingSample(false);
    }
  };

  const handleSelectSample = async (id: string) => {
    if (id.startsWith('event:')) {
      await loadEventById(id.slice('event:'.length));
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
        headers: sampleHeaders,
        query: sampleQuery,
        event_type: sampleEventType || null,
        source_name: sampleSource || 'sample',
        source: resolvedContext.source,
        endpoint: resolvedContext.endpoint,
        router: resolvedContext.router,
        workspace: resolvedContext.workspace,
        event_id: resolvedContext.event.id,
        received_at: resolvedContext.event.received_at,
        signature_valid: resolvedContext.event.signature_valid,
      });

      if (res.dropped) {
        setPreview({
          ok: true,
          dropped: true,
          dropReason: res.drop_reason ?? null,
          decisions: res.decisions ?? null,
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
        decisions: res.decisions ?? null,
        body: formattedBody,
        headers: res.headers,
        query: res.query,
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', width: '100%' }}>
      <select
        className="input mono"
        style={{
          fontSize: '11.5px',
          padding: compact ? '4px 8px' : '5px 8px',
          width: '100%',
        }}
        value={selectedSampleId}
        onChange={(e) => void handleSelectSample(e.target.value)}
        disabled={loadingSample}
        aria-label="Select recent event"
      >
        <option value="">
          {recentEvents.length > 0 ? 'Select a recent event' : 'No recent events — paste an event id'}
        </option>
        {recentEvents.map((ev) => (
          <option key={ev.id} value={`event:${ev.id}`}>
            {ev.source_name} · {ev.event_type || 'event'} · {ev.id}
          </option>
        ))}
        {selectedSampleId.startsWith('event:') &&
          !recentEvents.some((ev) => `event:${ev.id}` === selectedSampleId) && (
            <option value={selectedSampleId}>{selectedSampleId.slice('event:'.length)}</option>
          )}
      </select>
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
        <input
          className="input mono"
          style={{ flex: 1, minWidth: 0, fontSize: '11.5px', padding: compact ? '4px 8px' : '5px 8px' }}
          value={eventIdInput}
          onChange={(e) => setEventIdInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void loadEventById(eventIdInput);
            }
          }}
          placeholder="Paste event id"
          aria-label="Load event by id"
          disabled={loadingSample}
        />
        <button
          type="button"
          className="btn btn-secondary btn-xs"
          onClick={() => void loadEventById(eventIdInput)}
          disabled={loadingSample || !eventIdInput.trim()}
        >
          {loadingSample ? 'Loading...' : 'Load'}
        </button>
      </div>
      {eventLoadError && (
        <div style={{ fontSize: '11px', color: 'var(--error-text)' }}>{eventLoadError}</div>
      )}
    </div>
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
            background: 'var(--code-bg)',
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
            background: 'var(--warning-soft)',
            border: '1px solid var(--warning-border)',
            color: 'var(--warning-text-strong)',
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
        {preview.query ? (
          <details style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>
            <summary style={{ cursor: 'pointer', userSelect: 'none' }}>Output query</summary>
            <pre className="code-block" style={{ fontSize: '11px', marginTop: '6px', maxHeight: '140px' }}>
              {preview.query}
            </pre>
          </details>
        ) : null}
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
        {preview.decisions && Object.keys(preview.decisions).some((key) => key !== 'drop' && preview.decisions?.[key] != null && preview.decisions?.[key] !== false) && (
          <details style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }} open>
            <summary style={{ cursor: 'pointer', userSelect: 'none' }}>Router decisions</summary>
            <pre className="code-block" style={{ fontSize: '11px', marginTop: '6px', maxHeight: '140px' }}>
              {JSON.stringify(preview.decisions, null, 2)}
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
              className="btn btn-ghost btn-xs"
              onClick={() => setShowHelp(true)}
              aria-label="Transform help"
              title="Transform help and examples"
            >
              <HelpCircleIcon size={13} />
            </button>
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
              title="Open maximized transform editor with drag-and-drop context fields"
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
            contextSuggestions={contextSuggestions}
            onRunShortcut={handleRunPreview}
            placeholder={`// Drop fields or press Ctrl+Space for autocomplete\nif (matchField('status', 'neq', 'paid')) {\n  return { payload, decisions: { drop: true, reason: 'skip unpaid' } };\n}\nreturn { payload };`}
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
              const tpl = templates.find((t) => t.label === e.target.value);
              if (tpl) {
                onChange(tpl.code);
                setPreview(null);
              }
            }}
            aria-label="Insert script template"
          >
            <option value="">Templates…</option>
            {templates.map((t) => (
              <option key={t.label} value={t.label}>
                {t.label}
              </option>
            ))}
          </select>
        </div>

        <span className="field-hint">
          Click <strong style={{ color: 'var(--text-secondary)' }}>Maximize</strong> to drag source, endpoint, payload, and header fields into the editor.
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
            background: 'var(--overlay-scrim-strong)',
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
              boxShadow: 'var(--shadow-modal)',
            }}
          >
            {/* Modal Header */}
            <div className="card-header" style={{ padding: '12px 18px', flexShrink: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <CodeIcon size={16} style={{ color: 'var(--accent-icon)' }} />
                <div>
                  <h2 className="card-title">Payload Transform &amp; Filter Editor</h2>
                  <p className="card-subtitle">
                    Drag any available context field into the JS editor · Press <code className="code-chip">Ctrl+Enter</code> to preview
                  </p>
                </div>
              </div>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setShowHelp(true)}
                  aria-label="Transform help"
                  title="Transform help and examples"
                >
                  <HelpCircleIcon size={13} />
                  Help
                </button>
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
              {/* LEFT PANE: Available transform context */}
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
                    Available context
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

                {scope === 'router' && (
                  <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                    Router scripts run once per event. Use <code className="code-chip">router.endpoints</code> for include/exclude. <code className="code-chip">endpoint</code> and <code className="code-chip">delivery</code> are filled later, when each delivery runs.
                  </div>
                )}

                {sampleView === 'tree' && (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)', marginRight: '2px' }}>Payload as:</span>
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
                        background: 'var(--code-bg)',
                        border: '1px solid var(--border-color)',
                        borderRadius: '6px',
                      }}
                    >
                      <ContextTree
                        data={resolvedContext as Record<string, unknown>}
                        insertMode={insertMode}
                        onInsertSnippet={insertSnippet}
                      />
                      <div style={{ padding: '8px 10px 10px', borderTop: '1px solid var(--border-color)' }}>
                        <div style={{ fontSize: '10.5px', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: '6px' }}>
                          Helpers
                        </div>
                        {[
                          { label: 'getField()', snippet: "getField('path', null)" },
                          { label: 'matchField()', snippet: "matchField('path', 'eq', 'value')" },
                          { label: 'renderTemplate()', snippet: "renderTemplate('{{source.name}}')" },
                        ].map((helper) => (
                          <button
                            key={helper.label}
                            type="button"
                            className="btn btn-ghost btn-xs mono"
                            onClick={() => insertSnippet(helper.snippet)}
                            style={{ display: 'block', width: '100%', textAlign: 'left', marginBottom: '2px' }}
                          >
                            {helper.label}
                          </button>
                        ))}
                      </div>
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

                {sampleView === 'json' && (
                  <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                    JSON edits the sample payload. Switch to Tree to browse source, endpoint, router, headers, and the rest of the transform context.
                  </div>
                )}

                <div style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  Drag any context field into the editor or click it to insert at cursor. Payload fields follow the insert mode above; other fields insert as JavaScript paths.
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
                    {templates.map((tpl) => (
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
                      onClick={() => insertSnippet("return { payload, decisions: { drop: true, reason: 'filtered' } };\n")}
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
                    contextSuggestions={contextSuggestions}
                    onRunShortcut={handleRunPreview}
                    placeholder={`// Drag fields from the left panel or use getField() / matchField()\nif (!matchField('data.amount', 'gte', 1000)) {\n  return { payload, decisions: { drop: true, reason: 'below threshold' } };\n}\nreturn { payload };`}
                    ariaLabel="Maximized JavaScript transform editor"
                  />
                </div>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', fontSize: '11px', color: 'var(--text-muted)' }}>
                  <span>Vars:</span>
                  {['payload', 'headers', 'query', 'query_string', 'source', 'endpoint', 'router', 'workspace', 'request', 'event', 'delivery', 'event_type', 'source_name', 'getField()', 'matchField()', 'renderTemplate()'].map((name) => (
                    <code key={name} className="code-chip" style={{ fontSize: '10.5px' }}>{name}</code>
                  ))}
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
      {showHelp && <TransformHelp onBack={() => setShowHelp(false)} />}
    </>
  );
}
