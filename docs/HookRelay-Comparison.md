# HookRelay and four self-hosted webhook gateways

**Engineering decision brief • 23 December 2026**  
[HookRelay main at dbb760e](https://github.com/krishnact/hookrelay/commit/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f) · package version 0.1.2 · [Roadmap](https://github.com/krishnact/hookrelay/issues/21)

**Where HookRelay stands out** — A single router transform can choose destinations for each event. Each endpoint has its own in-flight request limit and FIFO, LIFO or Random queue policy. A partner can send a conversion as an HTTP GET, HookRelay can preserve the query string and deliver a bodyless GET to a tracking endpoint, and operators can schedule cleanup inside the same application. Ingest nodes and delivery workers can scale separately as traffic grows. Worked scenarios for these controls, including App X using Kafka reply publishing to offer a synchronous POST, are in [Use cases](./use-cases.md).

## How to read the comparison

This independent review covers HookRelay, Convoy, WebhookX, Svix server and Hookdeck Outpost. It focuses on self-hosted deployments. The two feature tables use the same definitions.

| Label | Evidence required |
|---|---|
| **Supported** | The reviewed source code or official documentation explicitly describes the capability. |
| **Partial** | The project documents part of the workflow. The cell explains which part. |
| **Commercial** | An official source explicitly limits the capability to a paid edition. A license requirement alone is insufficient. |
| **Not documented** | The reviewed public materials did not establish the specific behavior. Other versions, plugins or editions may support it. |

The review used the HookRelay commit linked above and the peer references listed below. No installations, live tests or comparative benchmarks were performed. Recommendations reflect the use cases described. No feature is marked Commercial because the reviewed evidence did not establish paid-only availability for the controls compared here.

## HookRelay capabilities worth comparing first

| Capability | What HookRelay does | Why an operator cares |
|---|---|---|
| **Inbound GET and POST** | Both embedded and dedicated ingestion accept GET for named sources, including workspace routes. The original query string is captured. | A partner that can only call a tracking URL can submit an event without a custom POST adapter. |
| **Outbound GET and POST** | Each destination can select GET or POST. A GET delivery forwards the query without a request body or content type. Incoming POST query parameters can also be forwarded. | One routing layer can serve URL-based conversion trackers and JSON webhook receivers. Verify mappings separately for values that exist only in the POST body. |
| **Horizontal scaling** | Add ingest nodes behind a load balancer, each with its own WAL directory. Scale remote delivery workers against the shared PostgreSQL queue. Redis shares routing state and rate counters. | Add delivery capacity when receivers are slow, or intake capacity when traffic spikes. Extra workers do not replicate a node’s WAL or guarantee a cluster-wide concurrency cap. |
| **Scheduled cleanup** | Administrators can schedule restricted SQL jobs in the dashboard. Cron runs in UTC with a 15-second scheduler tick. API replicas coordinate claims through PostgreSQL row locks. | Apply different cleanup rules by outcome and age without operating a separate scheduler. Retain failed events for investigation. |
| **Scheduled HTTP and webhook actions** | The cron API supports HTTP, webhook and SQL targets. | Run recurring operational callbacks alongside event maintenance without waiting for an external sender. |
| **Transform failure recovery** | Operators can park events on script errors, correct the script and reprocess them, or configure pass-through. | Recover from an incorrect partner mapping without asking the sender to resubmit. |

### Three delivery controls that distinguish HookRelay

A router script decides **who receives an event**. Each endpoint independently determines **which eligible work goes next** and **how many requests can run at once**. This combination is especially useful when one source feeds receivers with very different latency and freshness requirements.

| Control | HookRelay behavior | Example operating decision |
|---|---|---|
| **Per-endpoint in-flight limit** | Set `max_in_flight` to 1–500 or inherit the default of 5. Each worker counts active requests by endpoint and excludes saturated endpoints from subsequent claims. Worker capacity also bounds the effective limit. | Give a slow partner two concurrent requests per worker while a faster internal endpoint can use more slots. A rate limit separately controls how often requests start. |
| **FIFO** | Select the earliest eligible timestamp first. The worker uses the next retry time when present, otherwise creation time. | Drain an older backlog first when waiting time matters. |
| **LIFO** | Select the latest eligible timestamp first. | Prioritize fresh leads after an outage. Monitor the oldest waiting record because continuous new arrivals can starve older work. |
| **Random** | Randomize eligible rows within that endpoint’s queue. | Mix newer and older independent events when neither arrival order nor freshness should always win. No maximum wait time is guaranteed. |
| **Endpoint selection in the router transform** | Run the router script once and return `decisions.include_endpoints` or `decisions.exclude_endpoints`. Select among configured candidates by ID, name or URL. Inclusion runs first, then exclusion. | Send a sale to an audit service and a qualifying buyer. Keep the buyer out of test traffic without duplicating the source or creating another router. |

**Scaling boundary.** With three workers and a per-endpoint limit of two, the receiver could see six simultaneous requests. A deployment-wide limit is tracked in [issue #9](https://github.com/krishnact/hookrelay/issues/9). The worker ranks work within each endpoint to spread claims across receivers. Parallel sends, retries and multiple workers can change completion order. FIFO alone cannot guarantee sequential processing by transaction ID.

#### Example router transform

Assume the router already has endpoints named `audit` and `buyer`. This illustrative script preserves the payload and keeps test events and non-sale events on the audit path.

```js
const sendToBuyer = payload.event === 'sale' && payload.test === false
return {
  payload,
  decisions: {
    include_endpoints: sendToBuyer ? ['audit', 'buyer'] : ['audit']
  }
}
```

Use stable endpoint IDs if names change regularly. The sample deliberately requires an explicit Boolean false before forwarding to the buyer. Configure the buyer’s concurrency and queue policy on its endpoint, independently of this script.

#### Comparison with publicly available implementations

| Project | Per-endpoint concurrent requests | FIFO / LIFO / Random per endpoint | Destination selection during transformation |
|---|---|---|---|
| **HookRelay** | **Supported** per endpoint on each worker | **Supported** for all three modes | **Supported** through include and exclude selectors |
| **Convoy** | **Not documented** for simultaneous requests. Endpoint rate limits are documented. | **Not documented** | **Partial**. Subscription filters and dynamic URLs support conditional delivery. A transform returning a list of targets was not verified. |
| **WebhookX** | **Not documented** for simultaneous requests. The endpoint model exposes a rate limit. | **Not documented** | **Partial**. Event subscriptions select targets. Selection from the transform result was not verified. |
| **Svix server** | **Not documented** per endpoint. Server settings cover concurrent worker tasks. | **Not documented** | **Partial**. Event types and subscriptions guide delivery. A router-script selector was not verified. |
| **Hookdeck Outpost** | **Not documented** per destination | **Not documented** | **Partial**. Topic subscriptions select destinations. A transform returning a target list was not verified. |

**What matters operationally** — HookRelay lets an operator choose destinations in a script and configure queue order and in-flight limits separately for each receiver. A limit on requests per second does not establish how many may run simultaneously.

**Implementation evidence** · [Endpoint settings](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/src/api/endpoints.ts) · [Worker scheduling](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/src/delivery/worker.ts) · [In-flight tests](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/in-flight-cap.test.ts) · [Drain policy test](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/drain-policy.test.ts) · [Router selector tests](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/router-dispatch.test.ts)

**Peer evidence** · [Convoy features](https://github.com/frain-dev/convoy/blob/main/README.md) · [WebhookX endpoint model](https://github.com/webhookx-io/webhookx/blob/main/db/entities/endpoint.go) · [Svix worker configuration](https://github.com/svix/svix-webhooks/blob/main/server/svix-server/config.default.toml) · [Outpost subscriptions](https://github.com/hookdeck/outpost/blob/main/README.md)

### HTTP methods, scale-out and scheduling

This table evaluates GET as a webhook transport in both directions. Reading an API resource with GET or answering a subscription challenge does not establish that behavior. The scheduling column requires both operator-defined SQL cleanup and scheduled HTTP actions. Automatic retention alone covers a narrower use case.

| Project | GET intake and query-preserving GET delivery | Horizontal scaling | Operator-defined SQL cleanup plus HTTP jobs |
|---|---|---|---|
| **HookRelay** | **Supported** in both directions, with query-forwarding test cases | **Supported** through separate ingest nodes and remote delivery workers | **Supported** with coordination across API replicas |
| **Convoy** | **Not documented** for the full workflow | **Supported** through distributed workers | **Not documented** |
| **WebhookX** | **Not documented** for the full workflow. Source and endpoint models expose HTTP method fields. | **Supported** through multiple instances or separate control and data planes | **Not documented** |
| **Svix server** | **Not documented** for the full workflow | **Not documented** in the reviewed materials for the deployment topology compared here | **Not documented** |
| **Hookdeck Outpost** | **Not documented** for the full workflow | **Supported** through independently scalable API, delivery and log processing services | **Not documented** |

### A practical demonstration for a performance marketing team

1. Receive `GET /webhook/conversions?click_id=demo_42&event=sale` and preserve both parameters.
2. Route to a GET destination and verify the receiver sees the original parameters and an empty body. Use a separate POST destination for a workflow such as n8n. Test the payload mapping explicitly.
3. Increase delivery workers from two to five while traffic continues. Compare oldest due age, throughput and downstream concurrency. Verify duplicate handling by click ID plus event identity.
4. Schedule a cleanup job at 00:05 UTC. For example, select events older than 30 days whose deliveries all succeeded. Preview the count, exclude active locks and unfinished work, and verify that failed events remain available. This is an example policy, not a default.

**Verification links** · [API ingestion](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/src/ingestion/routes.ts) · [Isolated ingestion](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/src/ingest-main.ts) · [Destination method](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/src/api/endpoints.ts) · [HTTP client](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/src/delivery/http-client.ts) · [GET and query tests](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/query-params.test.ts) · [Remote workers](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/docs/remote-workers.md) · [Cron coordination](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/docs/cron-and-troubleshooting.md) · [Cleanup examples](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/docs/cron-sql-examples.md) · [Cron API](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/docs/api-reference.md)

**Peer references** · [WebhookX scaling](https://docs.webhookx.io/docs/) · [Source methods](https://github.com/webhookx-io/webhookx/blob/main/db/entities/source.go) · [Endpoint method](https://github.com/webhookx-io/webhookx/blob/main/db/entities/endpoint.go) · [Outpost deployment roles](https://hookdeck.com/docs/outpost/guides/why-your-platform-needs-outbound-webhooks-and-how-to-ship-them)

**Recommendation** — Pilot HookRelay for inbound partner webhooks that need filtering, transformation and controlled delivery to internal services. Use Convoy as the closest comparison for operator workflows. Keep production traffic limited to reversible workloads until recovery tests account for acknowledged events across failures.

The most useful difference is **where HookRelay accepts responsibility for an event**. It can persist a request locally before PostgreSQL processes it. That gives an operator a way to absorb a database interruption. It also makes every ingest node’s disk part of the recovery plan. A successful HTTP 202 alone cannot prove downstream acceptance, replication or successful routing.

## 1. Which system fits which job?

| Product | Strongest fit | What drives the choice | Main trade-off for this use case |
|---|---|---|---|
| **HookRelay** | An operations team receiving third-party HTTP events and forwarding to internal services | GET and POST postbacks, scripted destination selection, per-endpoint concurrency and queue policies, horizontal scaling and scheduled cleanup | Own the recovery of each ingest volume. Reproducible release and failure evidence still need work. |
| **Convoy** | A gateway where operators and customers both manage subscriptions | Embedded customer dashboards, JSON and idempotency search, dynamic endpoints, filters and batch retry | Verify feature availability for the intended edition. The PostgreSQL queue alternative is documented as experimental and licensed. |
| **WebhookX** | A team configuring the gateway through code and APIs | Declarative sync, Admin API, inbound JavaScript, outbound WebAssembly and telemetry | Budget for the specific operator screens you need. Workspace isolation is a licensed capability. |
| **Svix server** | A software product sending signed notifications to customers | Application-oriented API, client libraries, verification tooling and delivery retries | Evaluate self-hosted capabilities separately from hosted services. Validate the extra ingress work for third-party provider traffic. |
| **Hookdeck Outpost** | A multi-tenant product sending events to webhooks, queues and cloud destinations | Tenant portal, topic subscriptions, queue publishing and multiple native destination types | Additional queue infrastructure. Verify the provider-facing intake path if receiving external webhooks is the main job. |

## 2. Side-by-side technical comparison

| Capability | HookRelay | Convoy | WebhookX | Svix server | Outpost |
|---|---|---|---|---|---|
| Entry point | GET or POST with query capture | Incoming and outgoing webhook workflows | HTTP proxy and event API | Application publishes a message | API or publish queue |
| Routing | Sources → routers → endpoints, including many-to-many | Subscriptions, dynamic destinations and content filtering | Event types and plugins | Applications, event types and endpoints | Tenant topics and destination subscriptions |
| Payload customization | Router and endpoint scripts, filters, transform failure handling | JavaScript transforms and body, header, path or query conditions | Inbound JavaScript and outbound WASM | Verify transformation availability for chosen build | Verify destination-specific mapping requirements |
| Failure operations | Attempt snapshots, retry, replay, batch control and circuit breaking | Batch retries, circuit breakers and endpoint notifications | Attempts API and retry to one endpoint | Delivery retries and signed messages | Automatic and manual retry, alerts and tenant debugging |
| Operator experience | Built-in event timeline, input, transformations, attempts and diagnostics | Dashboard plus embeddable customer interface | API and configuration are the verified integration surfaces | SDK and API first in the reviewed materials | Customer destination portal and telemetry |
| Persistence and queues | Node-local WAL or spool, PostgreSQL 19, Redis 7 in documented stack | PostgreSQL and Redis in conventional setup | PostgreSQL and Redis | PostgreSQL, Redis queue in default configuration | PostgreSQL, Redis and a supported message queue |
| Beyond HTTP | External bridge such as Redpanda Connect | Confirm required connector per deployment | Verify plugin or bridge per sink | Review receiver integration for non-HTTP destinations | Native Kafka, SQS, S3, EventBridge and other destinations |
| Buyer’s first check | Loss of ingest disk after acknowledgement | Licensed features and payload search at realistic volumes | Effort to deliver required admin UX | Required SDKs and self-hosted feature parity | Queue operation and tenant provisioning |

A rate limit controls requests per interval. A concurrency cap controls simultaneous requests. Test both independently.

## 3. What changed in HookRelay

The previous review covered a repository with 89 commits. The current main branch showed 135 commits. The latest commit handles a read-only WAL mount during container startup. GitHub listed no published release and showed workflows disabled on this fork. Use the commit SHA for reproducibility. The package version alone does not identify a tested build.

| Earlier concern | Current evidence | Remaining decision |
|---|---|---|
| [#1](https://github.com/krishnact/hookrelay/issues/1) and [#2](https://github.com/krishnact/hookrelay/issues/2) · WAL rotation and corruption | Regression cases now cover append during drain, an invalid middle frame and a damaged length header. | Execute them on the release candidate and reconcile IDs through a forced restart. |
| [#3](https://github.com/krishnact/hookrelay/issues/3) · stale worker | Tests cover token ownership, same-worker-ID reuse, stale batches and lock release. | Verify live competing workers against PostgreSQL. A fenced database update cannot undo an HTTP call already sent. |
| [#4](https://github.com/krishnact/hookrelay/issues/4) and [#5](https://github.com/krishnact/hookrelay/issues/5) · unavailable policy or disk | Test cases cover cold or expired authorization state, reserve thresholds, short writes and fsync errors. | Exercise embedded and isolated intake separately. Confirm readiness and the actual client response. |
| [#6](https://github.com/krishnact/hookrelay/issues/6) · attempt history | The schema includes delivery_attempts. Architecture docs describe request and response snapshots. Event details now include an attempts view. | Verify redaction, retention and replay lineage before closing the issue. |
| [#7](https://github.com/krishnact/hookrelay/issues/7) · deduplication | Router dedupe keys and script-level controls exist. | Test two independently received copies of the same provider event across ingest nodes. Router suppression alone does not establish sender-level idempotency. |
| [#8](https://github.com/krishnact/hookrelay/issues/8) and [#9](https://github.com/krishnact/hookrelay/issues/9) · scaling | API spool and dedicated ingest WAL are still distinct. Worker claims and rate limits serve different purposes. | Test operational parity and aggregate receiver concurrency across replicas. |
| [#10](https://github.com/krishnact/hookrelay/issues/10) · initial delay | Tests cover 30-second scheduling from receipt, restart and overdue WAL backlog. | Check the actual endpoint editor, persisted value and resulting delivery time end to end. |
| [#15](https://github.com/krishnact/hookrelay/issues/15) and [#20](https://github.com/krishnact/hookrelay/issues/20) · release credibility | Stress tooling and targeted test files exist. No passing fork CI run or published release was verified. | Publish a pinned image, test report, migration notes and a rollback procedure. |

**Documentation correction.** The repository About text still advertises SQLite and no PostgreSQL or Redis. The current architecture guide explicitly requires PostgreSQL 19 and Redis 7. Use the architecture guide and Compose file for sizing. Replace the stale About text and the inherited package link before inviting evaluators.

## 4. Operational comparison for a real deployment

### Partner webhook → HookRelay → n8n and an HTTP buyer

A partner sends a lead. n8n should receive it immediately, while the buyer should receive it after 30 seconds. If the buyer times out, the operator needs to see the outbound request and retry only that destination.

**Pilot HookRelay first.** Configure two destinations and use a synthetic transaction ID. Confirm that receiver A gets exactly one request during the controlled success case. Make receiver B fail twice and recover. Inspect the timeline for accurate response snapshots, delays and per-destination recovery. Verify that the buyer can deduplicate a timeout after it accepted the request.

**Compare with Convoy** if a partner must own its subscriptions or investigate incidents without operator assistance. **Compare with WebhookX** if delivery policies are primarily managed through deployment files or require an existing WASM module.

### Redpanda or Kafka is already the system of record

For existing broker pipelines, compare HookRelay plus Redpanda Connect against Outpost’s native destination support. A bridge adds another acknowledgement boundary. Deliberately stop the bridge after the HTTP receiver accepts a message and before the broker offset commits. Reconcile duplicates with a stable event identifier. Choose Outpost if a tenant-facing catalog of destinations is the main requirement.

### Application developers publish signed events to customers

Evaluate Svix first if customers integrate using multiple languages and signature verification is the main support burden. Evaluate Convoy or Outpost when self-service endpoint management is essential. HookRelay’s internal workspaces and operator roles do not by themselves establish customer-facing tenant isolation.

## 5. Go-live evidence to request

Use the same payload corpus, receiver behavior and hardware for comparable workflows. For products with different entry points, state exactly where the timing starts and what an acknowledgement means.

| Trial | Evidence to capture | Acceptance condition |
|---|---|---|
| PostgreSQL unavailable for 30 minutes | Accepted IDs, rejected requests, WAL growth and time to catch up | Every acknowledged ID has a documented outcome. Rejected requests are actionable by the sender. |
| Worker crash after receiver accepts | Receiver log, delivery history, stale completion and duplicate count | Newer results survive. Duplicate side effects are prevented by receiver idempotency. |
| Ingest disk failure | Compare restart with original volume against permanent volume loss | Document recovery point and recoverable events separately for each scenario. Require replicated acceptance if loss of one disk is unacceptable. |
| Slow destination with five workers | Actual concurrent HTTP calls per destination and healthy destination p99 | Measured concurrency respects the configured scope. Healthy traffic meets its agreed latency target. |
| Backlog and replay | Hold a receiver offline for 12 hours, then recover during normal traffic | Queue age decreases, replay targets only selected work and history remains attributable. |
| 24-hour soak | p50/p95/p99 acknowledgement latency, delivery latency, disk, CPU, memory, duplicates and drain rate | No unexplained missing acknowledged IDs. Resource growth stays within defined limits. |

**Sizing example.** At 100 requests per second and 4 KiB per stored envelope, a 30-minute database outage creates 180,000 records and roughly 703 MiB of backlog before filesystem overhead. At 150 records drained per second with 100 new arrivals per second, catch-up takes another 60 minutes. Size each ingest volume for its own peak rate and retain additional space for recovery. These values are illustrative, not measured HookRelay performance.

## 6. Recommended next release

1. Run the recovery suite on both intake paths and publish results against a pinned commit and image digest. Fix the repository description.
2. Verify which parts of [#6](https://github.com/krishnact/hookrelay/issues/6) and [#10](https://github.com/krishnact/hookrelay/issues/10) remain, then close only the criteria that pass. Exercise sender deduplication and global concurrency before scaling workers.
3. Prioritize searchable, masked incident history and safe outbound preview for operators. Add a customer portal or native broker support only if customer demand justifies the extra operational scope.

## Sources and verification trail

**HookRelay** · [Commit](https://github.com/krishnact/hookrelay/commit/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f) · [Releases](https://github.com/krishnact/hookrelay/releases) · [Actions](https://github.com/krishnact/hookrelay/actions) · [Roadmap](https://github.com/krishnact/hookrelay/issues/21) · [package.json](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/package.json) · [docker-compose.yml](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/docker-compose.yml)

**Architecture and implementation** · [docs/architecture.md](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/docs/architecture.md) · [docs/event-brokers.md](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/docs/event-brokers.md) · [src/db/schema.ts](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/src/db/schema.ts) · [README.md](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/README.md)

**Test definitions reviewed** · [tests/wal.test.ts](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/wal.test.ts) · [tests/claim-fencing.test.ts](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/claim-fencing.test.ts) · [tests/auth-tokens.test.ts](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/auth-tokens.test.ts) · [tests/initial-delay.test.ts](https://github.com/krishnact/hookrelay/blob/dbb760e0eb4ce64e15c5f9926cd9ee479dd57c1f/tests/initial-delay.test.ts)

**Project references**

- [Convoy repository and feature list](https://github.com/frain-dev/convoy) · [Dashboard redesign](https://www.getconvoy.io/changelog/generated-sdks-redesigned-dashboard-and-dynamic-event-acks)
- [WebhookX repository and dependencies](https://github.com/webhookx-io/webhookx) · [Targeted retry API](https://openapi.webhookx.io/api-reference/event/manually-retry-an-event)
- [Svix server and client libraries](https://github.com/svix/svix-webhooks) · [Default server configuration](https://github.com/svix/svix-webhooks/blob/main/server/svix-server/config.default.toml)
- [Hookdeck Outpost features, supported destinations and deployment](https://github.com/hookdeck/outpost)

## Disclaimer

This comparison is based on publicly available documentation and source code reviewed as of December 23, 2026. Features may change over time and may differ between self-hosted, commercial and managed editions.

All product names and trademarks belong to their respective owners. HookRelay is an independent project and is not affiliated with or endorsed by the products mentioned.

We welcome corrections through [GitHub issues](https://github.com/krishnact/hookrelay/issues) or [pull requests](https://github.com/krishnact/hookrelay/pulls). Please include the relevant version, edition and a link to supporting documentation or source code.

