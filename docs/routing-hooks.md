# Routing hooks

HookRelay can run optional JavaScript hooks around router transforms. Hooks are ESM modules loaded from `config/hooks` relative to the process working directory. Set `HOOKRELAY_HOOKS_DIR` to use another directory.

Create a default hook for all routers:

```js
// config/hooks/pre-routing.js
export default async function (event) {
  event.headers['x-received-by-hook'] = 'true';
  return event;
}
```

Router-specific hooks override the default hook for that phase. For a router named `orders`, use `orders.pre-routing.js` or `orders.post-routing.js`. The router name must contain only lowercase letters, digits, and hyphens.

Each module must default-export a synchronous or asynchronous function. It receives the transform-style event object:

```ts
{
  body: string,
  headers: Record<string, string>,
  query: string,
  eventType: string | null,
  sourceName: string,
  context: DeliveryTemplateContext,
  platform: {
    eventRegistry: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>
  }
}
```

`platform.eventRegistry` is a read-only snapshot of configured endpoint IDs indexed by profile domain ID and event type. A registry match automatically selects its endpoints when the request includes a matching `domain_id` query parameter; without a domain ID or a registry match, ordinary routing is unchanged. A pre-routing hook may also return `endpointIds` to override selection for its router. The hook may mutate the input or return an object containing updated `body`, `headers`, `query`, or `eventType`. A pre-routing hook runs before event-type filters and the router transform, so it can normalize the event type before route selection. A post-routing hook runs after the router transform and routing decisions, before deliveries are persisted; it can adjust the outgoing body, headers, and query, but cannot change the event type or routing decisions. Hook changes are stored with each delivery and are not written back to the original event.

### Domain/event-type registry example

Configure an endpoint with a profile's `domain_id` and its `event_type`. Requests can then include that domain ID as a query parameter, for example `?domain_id=dom_acme`. The built-in registry selection needs no hook. This optional pre-routing hook demonstrates explicit selection and the event-type field priority (`event_type`, `eventType`, `eventtype`, `EventType`):

```js
// config/hooks/pre-routing.js
export default function (event) {
  const query = event.query.startsWith('?') ? event.query.slice(1) : event.query;
  const domainId = new URLSearchParams(query).get('domain_id')?.trim().toLowerCase();
  if (!domainId) return event;

  let payload;
  try {
    payload = JSON.parse(event.body);
  } catch {
    return event;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return event;

  const eventType = ['event_type', 'eventType', 'eventtype', 'EventType']
    .map((key) => payload[key])
    .find((value) => typeof value === 'string' && value.trim());
  if (!eventType) return event;

  const endpointIds = event.platform.eventRegistry[domainId]?.[eventType.trim()];
  if (!endpointIds?.length) return event;
  return { ...event, eventType: eventType.trim(), endpointIds: [...endpointIds] };
}
```

The hook receives only endpoints already routable for the incoming source. Returning no selection preserves normal routing when the domain/event pair is not registered.

Modules are reloaded when their source changes. Since hooks run in the HookRelay process rather than a sandbox, they can access process privileges and secrets; only install code you trust. Module load errors, invalid returns, and thrown errors follow the router's transform failure policy (`park` by default).
