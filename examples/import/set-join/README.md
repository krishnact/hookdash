# set-join

Two sources share one endpoint through one router. Import all three files.

| Artifact | Name |
|---|---|
| Source | `set-join-shop` |
| Source | `set-join-billing` |
| Router | `set-join-route` |
| Endpoint | `set-join-ledger` → `http://localhost:3001/webhooks/set-join/ledger` |

The ledger transform stamps `joined_from` with the originating source name so you can see which producer sent the event.

## Import

1. `node examples/receiver.mjs`
2. Import `set-join.sources.json`, then `set-join.endpoints.json`, then `set-join.routers.json`
3. Remove the set-join sources and endpoint from the **default** router if you want only this route to deliver

## Try it

```bash
curl -X POST http://127.0.0.1:9090/webhook/set-join-shop \
  -H "content-type: application/json" \
  -d "{\"type\":\"order.paid\",\"id\":\"ord_9\"}"

curl -X POST http://127.0.0.1:9090/webhook/set-join-billing \
  -H "content-type: application/json" \
  -d "{\"type\":\"invoice.paid\",\"id\":\"inv_3\"}"
```

Both events should arrive at `/webhooks/set-join/ledger` with different `joined_from` values.
