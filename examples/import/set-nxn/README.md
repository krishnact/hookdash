# set-nxn

Overlapping n×n routing. Import all three files.

| Artifact | Name |
|---|---|
| Source | `set-nxn-orders` |
| Source | `set-nxn-refunds` |
| Router | `set-nxn-fulfillment` — orders → warehouse, filter `order.*` |
| Router | `set-nxn-finance` — orders + refunds → ledger, filter `order.*` and `refund.*` |
| Router | `set-nxn-audit` — both sources → audit, no filter, stamps `audit_copy` |
| Endpoint | `set-nxn-warehouse` → `http://localhost:3001/webhooks/set-nxn/warehouse` |
| Endpoint | `set-nxn-ledger` → `http://localhost:3001/webhooks/set-nxn/ledger` |
| Endpoint | `set-nxn-audit` → `http://localhost:3001/webhooks/set-nxn/audit` |

An `order.created` event on `set-nxn-orders` matches all three routers, so the same stored event produces three deliveries. The audit router transforms first (`stage: "router"`), then the audit endpoint transforms again (`stage: "endpoint"`). A refund on `set-nxn-refunds` reaches ledger and audit, not warehouse.

## Import

1. `node examples/receiver.mjs`
2. Import `set-nxn.sources.json`, then `set-nxn.endpoints.json`, then `set-nxn.routers.json`
3. Remove the set-nxn sources and endpoints from the **default** router if you want only these routes to deliver

## Try it

```bash
curl -X POST http://127.0.0.1:9090/webhook/set-nxn-orders \
  -H "content-type: application/json" \
  -d "{\"type\":\"order.created\",\"id\":\"ord_nxn\"}"

curl -X POST http://127.0.0.1:9090/webhook/set-nxn-refunds \
  -H "content-type: application/json" \
  -d "{\"type\":\"refund.created\",\"id\":\"rf_1\"}"
```
