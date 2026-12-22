# set-transform

Shows router transform, then endpoint transform, plus header templates. Import all three files.

| Artifact | Name |
|---|---|
| Source | `set-transform-shop` |
| Router | `set-transform-route` |
| Endpoint | `set-transform-receiver` → `http://localhost:3001/webhooks/set-transform` |

Pipeline:

1. Router drops `status=cancelled` and otherwise adds `router_stage`.
2. Endpoint drops a missing `id`, then adds `endpoint_stage` and `order_total`.
3. Custom headers resolve `{{source_name}}` and `{{router_name}}`.

The stored event body stays the original payload. Transforms apply only to the outbound delivery.

## Import

1. `node examples/receiver.mjs`
2. Import `set-transform.sources.json`, then `set-transform.endpoints.json`, then `set-transform.routers.json`
3. Remove the set-transform source and endpoint from the **default** router if you want only this route to deliver

## Try it

```bash
curl -X POST http://127.0.0.1:9090/webhook/set-transform-shop \
  -H "content-type: application/json" \
  -d "{\"type\":\"order.created\",\"id\":\"ord_t1\",\"status\":\"paid\",\"total\":19}"

curl -X POST http://127.0.0.1:9090/webhook/set-transform-shop \
  -H "content-type: application/json" \
  -d "{\"type\":\"order.created\",\"id\":\"ord_t2\",\"status\":\"cancelled\",\"total\":19}"
```

The paid order should arrive with both transform stages. The cancelled order should be dropped by the router.
