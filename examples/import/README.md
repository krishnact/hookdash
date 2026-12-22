# Importable example sets

Each folder is one complete routing set. Import **every** file in that folder. Artifact names, endpoint URLs, and file names all start with the same set prefix (`set-basic`, `set-fanout`, …) so it is obvious they belong together.

Start the local receiver first:

```bash
node examples/receiver.mjs
```

Then import in this order (Dashboard **Import**, or the matching `/api/*/import` routes). Routers resolve membership by source name and endpoint URL, so sources and endpoints must exist first.

1. `{set}.sources.json`
2. `{set}.endpoints.json`
3. `{set}.routers.json`

New sources and endpoints also join the workspace **default** router. After importing a set, remove those members from **default** if you do not want a second delivery.

| Set | What it shows |
|---|---|
| [set-basic](./set-basic/README.md) | One source → one router → one endpoint |
| [set-fanout](./set-fanout/README.md) | One source delivered to two endpoints |
| [set-join](./set-join/README.md) | Two sources sharing one endpoint |
| [set-nxn](./set-nxn/README.md) | Overlapping routers, filters, and two-stage transforms |
| [set-transform](./set-transform/README.md) | Router transform, then endpoint transform, plus header templates |
| [set-delivery](./set-delivery/README.md) | Timeouts, delay, batching, drain policy, rate limits, GET, TLS |

These sets are independent of the starter pair `example-orders` / `example-payments` in [`../hookrelay.config.example.yml`](../hookrelay.config.example.yml).
