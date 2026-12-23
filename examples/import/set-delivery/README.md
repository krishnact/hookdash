# set-delivery

Configuration choices for sources and endpoints. Import all three files.

| Artifact | Name | Choice shown |
|---|---|---|
| Source | `set-delivery-hooks` | POST-only source with a 30/min ingest rate limit |
| Source | `set-delivery-query` | `allow_get: true` so `GET /webhook/set-delivery-query?...` is accepted and the query string is stored |
| Router | `set-delivery-hooks-route` | POST source → delayed, batched, rate-limited receiver |
| Router | `set-delivery-query-route` | GET source → GET endpoint that forwards the query string |
| Endpoint | `set-delivery-slow` | `initial_delay_ms: 5000`, `batch_size: 2`, `batch_window_ms: 2000`, outbound rate limit `5/60s`, `drain_policy: lifo`, `max_in_flight: 2`, `timeout_ms: 8000`, `connect_timeout_ms: 2000` |
| Endpoint | `set-delivery-get` | `http_method: GET` forwards the incoming query string |
| Endpoint | `set-delivery-tls` | `allow_insecure_tls: true` for a self-signed HTTPS receiver on `https://localhost:3443/webhooks/set-delivery/tls` |

`set-delivery-tls` is optional. The bundled receiver is HTTP-only, so that destination stays pending/retrying unless you run a local HTTPS server that accepts self-signed certificates.

## Import

1. `node examples/receiver.mjs`
2. Import `set-delivery.sources.json`, then `set-delivery.endpoints.json`, then `set-delivery.routers.json`
3. Remove the set-delivery sources and endpoints from the **default** router if you want only these routes to deliver

## Try it

Delayed + batched POST path (send two events quickly so the batch can flush):

```bash
curl -X POST http://127.0.0.1:9090/webhook/set-delivery-hooks \
  -H "content-type: application/json" \
  -d "{\"type\":\"job.created\",\"id\":\"job_1\"}"

curl -X POST http://127.0.0.1:9090/webhook/set-delivery-hooks \
  -H "content-type: application/json" \
  -d "{\"type\":\"job.created\",\"id\":\"job_2\"}"
```

The first delivery waits about 5 seconds (`initial_delay_ms`). After that, two queued events can leave as one batched POST.

GET ingest + GET delivery:

```bash
curl "http://127.0.0.1:9090/webhook/set-delivery-query?type=ping&user.id=42"
```

The receiver should see `GET /webhooks/set-delivery/get?type=ping&user.id=42` (plus any query string already on the endpoint URL).
