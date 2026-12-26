# Kafka, RabbitMQ & Other Event Brokers

[Docs home](./README.md) · [Architecture](./architecture.md) · [Back to README](../README.md) · [Configuration](./configuration.md) · [API Reference](./api-reference.md)

hookrelay ingests and delivers **HTTP**. Kafka, RabbitMQ, NATS, MQTT, SQS, and similar systems can still work with this server through a small bridge that turns broker messages into `POST /webhook/:source` calls, and turns hookrelay HTTP deliveries back into broker publishes.

A separate optional Kafka connection can publish each endpoint’s **HTTP response** after the final delivery attempt. Configure that reply publisher in **Platform Settings → Kafka Reply**, or with `HOOKRELAY_KAFKA_BROKERS` as the starting default, and set a per-endpoint `kafka_reply_topic`. It is not the Redpanda Connect bridge. See [Kafka reply publishing](#kafka-reply-publishing).

The examples below use **[Redpanda Connect](https://docs.redpanda.com/redpanda-connect/about/)** because one process can speak Kafka/Redpanda, AMQP 0.9.1 (RabbitMQ), HTTP, NATS, MQTT, and several cloud queues. Other workable bridges include Kafka Connect HTTP sinks, Confluent REST Proxy, Apache Camel, Vector, Node-RED, and n8n. Any of those can sit beside hookrelay as long as they POST JSON to a hookrelay source.

These broker services are **optional**. They are not part of the default `docker-compose.yml`. Start them with a Compose override so the core stack stays unchanged.

---

## How the bridge fits

```mermaid
flowchart LR
  Brokers["Kafka / RabbitMQ producers"] -->|"consume messages"| Bridge["Redpanda Connect"]
  Bridge -->|"POST /webhook/:source"| Ingest["hookrelay ingest"]
  Ingest -->|"store and route events"| Workers["hookrelay workers"]
  Workers -->|"HTTP delivery or broker publish"| Dest["HTTP destinations or broker publish"]
```

Two directions are configured:

| Direction | What happens |
|---|---|
| **Ingress** | Connect consumes a topic or queue and POSTs each message to hookrelay. A `202 Accepted` is treated as success. |
| **Egress** | A hookrelay endpoint POSTs to Connect (`/from-hookrelay`). Connect publishes that body to the broker. |

Create the hookrelay source **before** starting the override. Generic sources read event type from JSON fields `event`, `type`, `event_type`, `eventType`, or `action`.

---

## Kafka example

Files:

- [`docker-compose.kafka.yml`](../docker-compose.kafka.yml) — Apache Kafka plus Redpanda Connect
- [`examples/brokers/kafka/ingest.yaml`](../examples/brokers/kafka/ingest.yaml) — topic `hookrelay.inbound` → source `kafka-orders`
- [`examples/brokers/kafka/egress.yaml`](../examples/brokers/kafka/egress.yaml) — HTTP `/from-hookrelay` → topic `hookrelay.deliveries`

1. Create a generic source named `kafka-orders` in the dashboard.
2. Start the stack with the Kafka override:

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml up -d
```

3. Publish a test message:

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml exec kafka \
  /opt/kafka/bin/kafka-console-producer.sh --bootstrap-server localhost:9092 --topic hookrelay.inbound
```

Paste:

```json
{"type":"order.created","id":"ord_kafka_1","total":42}
```

4. Optional egress: create an endpoint whose URL is `http://kafka-connect:4195/from-hookrelay`, attach it to a router that includes `kafka-orders`, then consume deliveries:

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml exec kafka \
  /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server localhost:9092 --topic hookrelay.deliveries --from-beginning
```

Kafka listens on `127.0.0.1:9092` for host tools. Inside Compose, Connect uses `kafka:19092`.

Override topic names with `KAFKA_INGEST_TOPIC`, `KAFKA_EGRESS_TOPIC`, and `KAFKA_CONSUMER_GROUP`.

---

## RabbitMQ example

Files:

- [`docker-compose.rabbitmq.yml`](../docker-compose.rabbitmq.yml) — RabbitMQ plus Redpanda Connect
- [`examples/brokers/rabbitmq/ingest.yaml`](../examples/brokers/rabbitmq/ingest.yaml) — queue `hookrelay.inbound` → source `rabbit-orders`
- [`examples/brokers/rabbitmq/egress.yaml`](../examples/brokers/rabbitmq/egress.yaml) — HTTP `/from-hookrelay` → exchange `hookrelay` with routing key `deliveries`

1. Create a generic source named `rabbit-orders` in the dashboard.
2. Start the stack with the RabbitMQ override:

```bash
docker compose -f docker-compose.yml -f docker-compose.rabbitmq.yml up -d
```

3. Open the management UI at `http://127.0.0.1:15672` (`hookrelay` / `hookrelay` unless you set `RABBITMQ_USER` / `RABBITMQ_PASSWORD`). Publish to exchange `hookrelay` with routing key `inbound`:

```json
{"type":"order.created","id":"ord_rabbit_1","total":42}
```

4. Optional egress: create an endpoint whose URL is `http://rabbit-connect:4195/from-hookrelay`. Bind a queue to exchange `hookrelay` with routing key `deliveries` to receive those publishes.

AMQP is on `127.0.0.1:5672`. Change credentials with `RABBITMQ_USER` and `RABBITMQ_PASSWORD` in `.env`.

---

## Running both brokers

The two overrides use different host ports, so they can be combined:

```bash
docker compose -f docker-compose.yml -f docker-compose.kafka.yml -f docker-compose.rabbitmq.yml up -d
```

Create both `kafka-orders` and `rabbit-orders`.

---

## Other event systems

The same pattern works for any broker Redpanda Connect can read or write:

| System | Connect input / output |
|---|---|
| Kafka or Redpanda | `redpanda` |
| RabbitMQ | `amqp_0_9` |
| NATS / JetStream | `nats` / `nats_jetstream` |
| MQTT | `mqtt` |
| AWS SQS / SNS | `aws_sqs` / `aws_sns` |
| GCP Pub/Sub | `gcp_pubsub` |

Copy one of the example YAML files, change the input or output component, and mount it into a Connect service in your own override.

---

## Kafka reply publishing

This path publishes the destination’s response, not the outbound request body. Use it when another service, such as App X, needs to wait for the HTTP result and correlate it by `event_id`.

App X can offer a synchronous POST API on top of this path. It receives the caller’s POST, sends the message to HookRelay, gets the message id, and waits on a Kafka reply topic. When the endpoint POST is done, HookRelay publishes the destination response on the Kafka bus. App X reads that reply, correlates it with the event id, and returns the result to the caller. The full App X setup is in [Use cases](./use-cases.md#app-x-synchronous-post-over-hookrelay-and-kafka).

1. Open **Platform Settings → Kafka Reply**. Enter brokers, optional TLS and SASL, then use **Test connection**. Save to apply the change live. `HOOKRELAY_KAFKA_BROKERS` and the other `HOOKRELAY_KAFKA_*` variables remain optional starting defaults. Leave publishing off to skip replies even if an endpoint has a topic.
2. Set `kafka_reply_topic` on the endpoint. Several endpoints may share one topic.
3. POST to `/webhook/:source`. The `202` body includes `event_id`.
4. After the final HTTP attempt, HookRelay publishes a JSON reply keyed by `event_id`. Intermediate retries are not published.

The reply includes `event_id`, `delivery_id`, `endpoint_id`, `status` (`success` or `dead`), `response_status`, `response_headers`, `response_body`, and `error`. If Kafka is briefly unavailable, the reply stays in PostgreSQL and workers retry the publish without sending the HTTP request again.

This connection is independent of `KAFKA_INGEST_TOPIC` and `KAFKA_EGRESS_TOPIC`, which belong to the optional Connect bridge.

---

## Notes

- Point ingress at the **ingest** service (`http://ingest:9092/webhook/<source>`) so broker traffic uses the durable WAL path.
- If the source has auth tokens, add `X-HookRelay-Token` to the Connect `http_client.headers` block.
- Broker images keep their own container users. If Kafka or RabbitMQ cannot write `${DATA_DIR}/kafka` or `${DATA_DIR}/rabbitmq`, fix ownership of those folders.
- `docker.redpanda.com/redpandadata/connect:latest` is used so the examples track current Connect components. Pin a version tag for production.
- These overrides bind broker ports to `127.0.0.1` only. Do not publish Kafka or RabbitMQ on a public interface.
