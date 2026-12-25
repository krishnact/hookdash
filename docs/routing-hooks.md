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
  context: DeliveryTemplateContext
}
```

The hook may mutate the input or return an object containing updated `body`, `headers`, `query`, or `eventType`. A pre-routing hook runs before event-type filters and the router transform, so it can normalize the event type before route selection. A post-routing hook runs after the router transform and routing decisions, before deliveries are persisted; it can adjust the outgoing body, headers, and query, but cannot change the event type or routing decisions. Hook changes are stored with each delivery and are not written back to the original event.

Modules are reloaded when their source changes. Since hooks run in the HookRelay process rather than a sandbox, they can access process privileges and secrets; only install code you trust. Module load errors, invalid returns, and thrown errors follow the router's transform failure policy (`park` by default).
