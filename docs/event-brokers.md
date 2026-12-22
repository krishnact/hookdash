# Kafka, RabbitMQ & Other Event Brokers

[← Back to README](../README.md) · [Configuration](./configuration.md) · [API Reference](./api-reference.md)

hookrelay ingests and delivers **HTTP**. Kafka, RabbitMQ, NATS, MQTT, SQS, and similar systems can still work with this server through a small bridge that turns broker messages into `POST /webhook/:source` calls, and turns hookrelay HTTP deliveries back into broker publishes.

The examples below use **[Redpanda Connect](https://docs.redpanda.com/redpanda-connect/about/)** because one process can speak Kafka/Redpanda, AMQP 0.9.1 (RabbitMQ), HTTP, NATS, MQTT, and several cloud queues. Other workable bridges include Kafka Connect HTTP sinks, Confluent REST Proxy, Apache Camel, Vector, Node-RED, and n8n. Any of those can sit beside hookrelay as long as they POST JSON to a hookrelay source.

These broker services are **optional**. They are not part of the default `docker-compose.yml`. Start them with a Compose override so the core stack stays unchanged.

---

## How the bridge fits

```text
Kafka / RabbitMQ producers
          │
          ▼
   Redpanda Connect  ──POST /webhook/<source>──►  hookrelay ingest
                                                      │
                                                      ▼
                                               routers / endpoints
                                                      │
          ┌───────────────────────────────────────────┘
          ▼
   Redpanda Connect  ──publish──►  Kafka topic / RabbitMQ exchange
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

## Notes

- Point ingress at the **ingest** service (`http://ingest:9092/webhook/<source>`) so broker traffic uses the durable WAL path.
- If the source has auth tokens, add `X-HookRelay-Token` to the Connect `http_client.headers` block.
- Broker images keep their own container users. If Kafka or RabbitMQ cannot write `${DATA_DIR}/kafka` or `${DATA_DIR}/rabbitmq`, fix ownership of those folders.
- `docker.redpanda.com/redpandadata/connect:latest` is used so the examples track current Connect components. Pin a version tag for production.
- These overrides bind broker ports to `127.0.0.1` only. Do not publish Kafka or RabbitMQ on a public interface.
