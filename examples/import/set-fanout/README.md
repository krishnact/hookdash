# set-fanout

One source fans out to two endpoints through one router. Import all three files.

| Artifact | Name |
|---|---|
| Source | `set-fanout-store` |
| Router | `set-fanout-route` |
| Endpoint | `set-fanout-warehouse` → `http://localhost:3001/webhooks/set-fanout/warehouse` |
| Endpoint | `set-fanout-analytics` → `http://localhost:3001/webhooks/set-fanout/analytics` |

The router forwards every event from `set-fanout-store` to both destinations. Each endpoint can still apply its own filter: analytics only keeps `order.*`.

## Import

1. `node examples/receiver.mjs`
2. Import `set-fanout.sources.json`, then `set-fanout.endpoints.json`, then `set-fanout.routers.json`
3. Remove the set-fanout source and endpoints from the **default** router if you want only this route to deliver

## Try it

```bash
curl -X POST http://127.0.0.1:9090/webhook/set-fanout-store \
  -H "content-type: application/json" \
  -d "{\"type\":\"order.created\",\"id\":\"ord_1\",\"total\":42}"
```

Both destinations should receive the event. A `ping` event reaches warehouse only, because analytics filters `order.*`.
