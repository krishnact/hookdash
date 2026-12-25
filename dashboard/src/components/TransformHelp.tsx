import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeftIcon } from './Icons.tsx';

const EXAMPLE_ROOT = 'https://github.com/krishnact/hookrelay/tree/main/examples/import/set-transform';

const cardStyle = { display: 'flex', flexDirection: 'column', gap: '12px' } as const;
const linkStyle = { color: 'var(--accent-text)', textDecoration: 'none' } as const;

function ExampleLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" style={linkStyle}>
      {children}
    </a>
  );
}

export function TransformHelp({ onBack }: { onBack: () => void }) {
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Transform Help and Examples"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'var(--overlay-scrim-strong)',
        backdropFilter: 'blur(8px)',
        padding: '16px',
      }}
    >
      <div
        className="card"
        style={{
          width: '100%',
          maxWidth: '1100px',
          height: '100%',
          margin: '0 auto',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          boxShadow: 'var(--shadow-modal)',
        }}
      >
        <div className="card-header" style={{ flexShrink: 0 }}>
          <div>
            <h2 className="card-title">Transform Help and Examples</h2>
            <p className="card-subtitle">Available libraries, transform signatures, routing decisions, and working examples</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBack} aria-label="Back to transform">
            <ArrowLeftIcon size={13} />
            Back to transform
          </button>
        </div>
        <main style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px' }}>
          <div className="animate-fade-in" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <section className="card" style={cardStyle}>
              <div>
                <div className="card-title">Transform function signature</div>
                <div className="card-subtitle">
                  Router transforms run once per router; endpoint transforms run for each delivery.
                </div>
              </div>
              <pre className="code-block">{`// Available variables
payload       // Parsed JSON, or the original string
headers       // Mutable request headers
query         // Mutable query parameters
query_string  // Original/raw query string
event_type    // Current event type
source_name   // Source name
context       // Complete context object
source, endpoint, router, workspace
request, event, delivery
getField(path, fallback?)
matchField(path, opOrValue, value?)

// Required return envelope
return {
  payload,
  headers,                 // optional
  query,                   // optional; string or query object
  query_string,            // optional; overrides serialized query
  decisions,               // optional; see below
};`}</pre>
              <p className="field-hint" style={{ margin: 0 }}>
                Scripts run in a VM with a 50 ms timeout. The VM is not a security boundary; only trusted administrators should author transforms.
              </p>
            </section>

            <section className="card" style={cardStyle}>
              <div>
                <div className="card-title">Available libraries</div>
                <div className="card-subtitle">Both libraries are evaluated inside each transform's VM context when used.</div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '12px' }}>
                <div>
                  <strong>Lodash</strong> <code className="mono">lodash</code> or <code className="mono">_</code>
                  <p className="field-hint">Collection, object, string, and utility helpers.</p>
                  <pre className="code-block">{`const key = lodash.snakeCase(payload.event_name);
return { payload: { ...payload, key } };`}</pre>
                  <ExampleLink href="https://lodash.com/docs/">Lodash API docs</ExampleLink>
                </div>
                <div>
                  <strong>Day.js</strong> <code className="mono">dayjs</code>
                  <p className="field-hint">Parse, format, and manipulate dates.</p>
                  <pre className="code-block">{`const day = dayjs(payload.created_at).format('YYYY-MM-DD');
return { payload: { ...payload, day } };`}</pre>
                  <ExampleLink href="https://day.js.org/docs/en/parse/parse">Day.js API docs</ExampleLink>
                </div>
              </div>
            </section>

            <section className="card" style={cardStyle}>
              <div>
                <div className="card-title">Routing decisions</div>
                <div className="card-subtitle">Return these under <code className="mono">decisions</code> from a router transform.</div>
              </div>
              <pre className="code-block">{`return {
  payload,
  decisions: {
    drop: false,
    include_endpoints: ['orders-receiver'], // endpoint ID, name, or URL
    exclude_endpoints: [],
    delay_ms: 1000,
    max_retries: 5,
    defer_until: '2026-01-01T12:00:00Z',
    dedupe_key: String(payload.id),
    dedupe_window_ms: 86400000,
  },
};`}</pre>
            </section>

            <section className="card" style={cardStyle}>
              <div>
                <div className="card-title">Dynamic destination URL</div>
                <div className="card-subtitle">
                  Enable “Allow transform to set the destination URL” on the endpoint. Overrides require a valid source token or signature.
                </div>
              </div>
              <pre className="code-block">{`const target = context.router.endpoints.find((item) => item.dynamic);
if (!target) return { payload };
return {
  payload,
  decisions: {
    endpoint_urls: {
      [target.id]: 'https://tenant.example.com/hooks/' + encodeURIComponent(payload.tenant_id),
    },
  },
};`}</pre>
            </section>

            <section className="card" style={cardStyle}>
              <div>
                <div className="card-title">Examples and extensions</div>
                <div className="card-subtitle">Browse working transform configuration and optional Node.js routing hooks.</div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '16px' }}>
                <ExampleLink href={`${EXAMPLE_ROOT}/README.md`}>Transform example walkthrough</ExampleLink>
                <ExampleLink href={`${EXAMPLE_ROOT}/set-transform.routers.json`}>Router transform example</ExampleLink>
                <ExampleLink href={`${EXAMPLE_ROOT}/set-transform.endpoints.json`}>Endpoint transform example</ExampleLink>
                <ExampleLink href="https://github.com/krishnact/hookrelay/blob/main/docs/routing-hooks.md">Routing hooks guide</ExampleLink>
                <ExampleLink href="https://github.com/krishnact/hookrelay/blob/main/docs/transform-libraries.md">Library guide</ExampleLink>
              </div>
            </section>
          </div>
        </main>
      </div>
    </div>,
    document.body,
  );
}
