# Use cases

[Docs home](./README.md) · [Comparison](./HookRelay-Comparison.md) · [Back to README](../README.md)

These scenarios show how to use the HookRelay controls that the [comparison](./HookRelay-Comparison.md) treats as distinguishing. The peer review covered Convoy, WebhookX, Svix server, and Hookdeck Outpost. Where that review marked a peer capability as **Not documented**, the use case below is written around the HookRelay workflow, not as a claim that no other product can ever do similar work.

Each use case names the operator goal, the HookRelay setup, and the result the caller or operator should see.

---

## App X: synchronous POST over HookRelay and Kafka

App X wants to offer a synchronous POST API while still using HookRelay for durable intake, routing, retries, and delivery.

The caller POSTs to App X and keeps that HTTP connection open. App X starts waiting first, then sends the message to HookRelay and receives the message id. App X waits on a Kafka reply topic. When HookRelay finishes the endpoint POST, it publishes the destination response on the Kafka bus. App X reads that reply, correlates it with the event id, and returns the destination result to the original caller.

```mermaid
sequenceDiagram
  participant C as Caller
  participant X as App X
  participant H as HookRelay
  participant E as HTTP endpoint
  participant K as Kafka reply topic

  C->>X: POST request
  X->>X: Start waiting for a reply
  X->>H: POST /webhook/:source
  H-->>X: 202 with event_id
  H->>E: Deliver payload
  E-->>H: HTTP response
  H->>K: Publish reply keyed by event_id
  K-->>X: Reply with event_id and response body
  X-->>C: HTTP response
```

### Setup

1. Configure Kafka reply publishing in **Platform Settings → Kafka Reply**, or set `HOOKRELAY_KAFKA_BROKERS` as the starting default. Use **Test connection** before relying on the first reply.
2. Create a source for App X and one endpoint for the HTTP service that should answer the call.
3. Set `kafka_reply_topic` on that endpoint. App X can give each endpoint its own topic to segment traffic, or point several endpoints at the same topic.
4. Keep retries low for this path, typically `max_retries` of 1 or 2, and set App X’s caller timeout a little longer than those attempts plus the endpoint timeout.
5. Leave batching off unless App X is prepared to handle one HTTP response for many events. Fan-out to multiple endpoints is also optional. App X decides those parts of the workflow.

### What App X does

1. Receive the caller’s POST.
2. Register a waiter, or already be consuming Kafka, before sending anything to HookRelay. A fast destination can finish before a late consumer starts.
3. POST the payload to `/webhook/:source` or `/webhook/:workspace/:source`.
4. Read `event_id` from the `202 Accepted` body.
5. Wait on the reply topic. Match `event_id`. If several endpoints share a topic, also match `endpoint_id`.
6. Return the destination `response_status` and `response_body` to the caller. If the reply `status` is `dead`, return a failure.

HookRelay publishes only the final outcome: `success` after a 2xx response, or `dead` after a non-retryable failure or exhausted retries. Intermediate retry failures stay off the reply topic.

This is request-reply through HookRelay. Ingest still returns `202` to App X. The original caller experiences a synchronous POST because App X holds that connection until the Kafka reply arrives or App X times out.

See [Kafka reply publishing](./event-brokers.md#kafka-reply-publishing) for the settings page, environment defaults, and reply payload.

---

## Conversion postbacks that arrive as GET

A performance marketing partner can only call a tracking URL. The conversion arrives as:

```http
GET /webhook/conversions?click_id=demo_42&event=sale
```

Enable GET on the source. HookRelay stores the original query string and can deliver a bodyless GET to a tracking endpoint that expects those same parameters. A second POST destination can receive a JSON workflow in n8n or an internal app.

This keeps one intake path for URL-only partners and JSON receivers. Confirm separately how POST body fields map if a destination needs values that never appear on the query string.

---

## One sale, two destinations, chosen per event

An orders source feeds an audit service and a buyer. Test traffic and non-sale events should stay on the audit path. A live sale should go to both.

Attach both endpoints to one router. The router transform returns `include_endpoints` or `exclude_endpoints` for that event:

```js
const sendToBuyer = payload.event === 'sale' && payload.test === false
return {
  payload,
  decisions: {
    include_endpoints: sendToBuyer ? ['audit', 'buyer'] : ['audit']
  }
}
```

The operator does not duplicate the source or create a second router. Destination choice stays in the script. Each endpoint still keeps its own timeout, retry, concurrency, and queue policy.

---

## Slow buyer, fast internal receiver

The same source delivers to an internal service that can take many concurrent requests and a partner that fails when overloaded.

Set the partner endpoint to a small `max_in_flight`, for example 2, and a modest rate limit. Give the internal endpoint a higher in-flight cap. A rate limit controls how often requests start. The in-flight cap controls how many may run at once.

After an outage, choose the partner’s drain policy independently:

| Policy | Use when |
|---|---|
| **FIFO** | Older waiting work should go first. |
| **LIFO** | Fresh events matter more than backlog age. Watch the oldest queued record so new arrivals do not starve old ones. |
| **Random** | Events are independent and neither arrival order nor freshness should always win. |

FIFO does not guarantee sequential processing by transaction ID once retries and multiple workers are in play.

### LIFO when newer events are worth more

Use LIFO when the value of a waiting event falls quickly with age. The worker selects the latest eligible timestamp first, so a lead, quote, or alert that arrived a minute ago goes out before one that has been waiting since yesterday.

This fits businesses such as:

- **Lead generation and inside sales.** A new inquiry is more likely to convert than a lead that has already gone cold.
- **Restaurants and delivery.** A fresh order, waitlist ping, or “table ready” notice is more useful than a stale one. Kitchen tickets that must be cooked in arrival order should stay on FIFO.
- **Ride-hail, courier, and field dispatch.** The latest nearby request is usually more actionable than an older unmatched one.
- **Market data, odds, and inventory flashes.** A newer price, line, or stock level supersedes the previous one.
- **Breaking news and live scores.** Readers want the latest update first after a backlog.

LIFO can starve older rows if new events keep arriving. Watch the oldest queued record, and move a destination back to FIFO when every event still has to be processed.

### Random drain for a ticket sale

A ticket site can open ordering a day ahead and tell fans that every order placed before the window closes has an equal chance. Fans then have no reason to rush the site at one opening instant in the hope that first come, first served will win the tickets.

HookRelay can hold those orders by keeping the fulfillment endpoint disabled until the window closes. While the endpoint is disabled, the deliveries stay queued. When the endpoint is enabled, set it to **Random** so the worker picks the next eligible order without preferring the earliest or latest submission. FIFO would still reward whoever ordered first during the pre-order day, which recreates the same race at the start of that window.

This works when the ticket system awards scarce inventory in the order it receives deliveries. Random drain makes that receive order independent of who clicked first. If the ticket system itself runs a lottery after it has every order, drain policy matters less.

Random is a delivery order, not a certified public lottery. Retries and multiple workers can still change completion order. For a high-stakes sale, publish the equal-chance rule clearly, keep the pre-order window honest, and decide whether the destination should draw winners after it has the full set of orders.

---

## Intake during a database interruption

A provider must not lose events because PostgreSQL is briefly unavailable.

HookRelay writes the payload to the local spool, or to the isolated ingest WAL, and verifies that write before returning `202 Accepted`. If the database is down, the disk copy remains until drain succeeds.

Each ingest node needs its own WAL directory. A successful `202` means the event is stored on that node’s disk. It does not by itself prove that a destination has accepted the event.

---

## Scale intake and delivery separately

Traffic spikes on ingest while receivers stay slow, or receivers recover while intake is quiet.

Put ingest nodes behind a load balancer, each with its own WAL directory. Add remote delivery workers against the shared PostgreSQL queue when destinations are the bottleneck. Redis shares routing cache and rate-limit counters.

Adding workers increases delivery capacity. It does not replicate another node’s WAL, and a per-endpoint in-flight cap is enforced per worker unless a deployment-wide limit is added later.

---

## Recover a bad transform without asking the sender to resubmit

A partner mapping ships with a script error. Events start failing in the transform.

Set the transform failure policy to park. HookRelay stores those deliveries as Transform Failed. An operator corrects the script and reprocesses the parked payloads. Original receipt and delivery timestamps stay in place. Pass-through remains available when the untransformed payload is safe to forward.

---

## Scheduled cleanup and operational callbacks

An operator needs nightly cleanup and a recurring HTTP callback without a separate scheduler.

In the dashboard, schedule a restricted SQL job that deletes old events whose deliveries all succeeded, and keep failed events for investigation. Schedule HTTP or webhook cron jobs for recurring operational callbacks. Cron runs in UTC. API replicas coordinate claims through PostgreSQL row locks.

SQL cron jobs can delete only from `events`. Preview the matching rows, exclude active locks and unfinished work, and confirm failed events remain.

---

## Related guides

- [HookRelay comparison](./HookRelay-Comparison.md) for the peer review behind these distinguishing controls
- [Event brokers](./event-brokers.md) for Kafka reply publishing and the optional Connect bridge
- [Configuration](./configuration.md) for environment variables, including the Kafka reply defaults
- [API reference](./api-reference.md) for ingest responses, endpoint fields, and cron
