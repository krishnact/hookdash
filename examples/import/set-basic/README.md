# set-basic

Minimal working set: one source, one router, and one endpoint. Import all three files.

| Artifact | Name |
|---|---|
| Source | `set-basic-inbox` |
| Router | `set-basic-route` |
| Endpoint | `set-basic-receiver` → `http://localhost:3001/webhooks/set-basic` |

## Import

1. `node examples/receiver.mjs` 
2. Import `set-basic.sources.json` on **Sources**
3. Import `set-basic.endpoints.json` on **Endpoints**
4. Import `set-basic.routers.json` on **Routers**
5. Remove `set-basic-inbox` and the set-basic endpoint from the **default** router if you want only this route to deliver

## Try it

```bash
curl -X POST http://127.0.0.1:9090/webhook/set-basic-inbox \
  -H "content-type: application/json" \
  -d "{\"type\":\"demo.ping\",\"ok\":true}"
```

Open `http://localhost:3001/` and confirm a POST to `/webhooks/set-basic`.
