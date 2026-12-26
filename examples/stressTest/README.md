# hookrelay Stress Test Tool

A concurrent Python webhook load generator **and** built-in callback receiver (`webhook_loadtest.py`) that measures both **gateway ingestion latency** and **end-to-end delivery latency** (avg / p50 / p95 / p99 / max), duplicates, drops, and HTTP errors in real time.

## Files in This Folder

| File | Purpose |
|---|---|
| `webhook_loadtest.py` | Async `aiohttp` webhook sender + callback receiver (Python 3.10+) |
| `payload.json.j2` | Sample Jinja2 JSON payload template |
| `requirements.txt` | Python dependencies (`aiohttp`, `Jinja2`) |
| `test1.sh` | Example launch script (`--rate 1`, `--step 10`, `--concurrency 500`) |

---

## 1. Prerequisites & Install

Requires **Python 3.10+**.

### Linux / macOS

```bash
cd examples/stressTest
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### Windows (PowerShell)

```powershell
cd examples\stressTest
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

---

## 2. Configure Source, Auth Token & Endpoint in the hookrelay UI

Open the hookrelay Dashboard (e.g. `http://localhost:9090`) and complete these three steps before starting the test.

### Step A: Create a Source

1. Go to **Routing & Automation → Sources**.
2. In the **New Source** panel on the right:
   - **Source Name:** `test` *(creates `POST /webhook/test`)*
   - **Provider:** `Generic (HMAC-SHA256)`
   - **Signing Secret:** Leave blank *(the load tester uses Bearer token auth rather than HMAC signatures)*
   - **Rate Limit Count / Window:** Leave blank for unlimited during stress tests
   - **Active:** Checked
3. Click **Create Source**.

### Step B: Create an Auth Token (Optional, Recommended)

Matches `--header "Authorization: Bearer YOUR_TOKEN"` in `test1.sh`:

1. Go to **Routing & Automation → Auth Tokens**.
2. In the **New Auth Token** panel:
   - **Token Name:** `stress-test`
   - **Custom Secret:** Leave blank to auto-generate (`hdt_...`)
   - **Assigned Sources:** Check `test`
   - **Enabled:** Checked
3. Click **Create Token**.
4. Copy the revealed token from the green banner immediately (it is stored hashed and cannot be viewed again).

*(If you skip creating a token, omit `--header "Authorization: Bearer ..."` when running the script.)*

### Step C: Create the Callback Endpoint

1. Go to **Routing & Automation → Endpoints**.
2. In the **New Endpoint** panel:
   - **Target URL:** Point to the machine running `webhook_loadtest.py`:
     - **hookrelay on host (same machine):** `http://127.0.0.1:8080/readTest`
     - **hookrelay in Docker (same machine):** `http://host.docker.internal:8080/readTest`
     - **Remote load-test machine:** `http://<loadtest-machine-ip>:8080/readTest`
   - **Source:** Select `test`
   - **Event Filter:** Leave blank *(deliver all events)*
   - **Rate Limit Count / Window:** Leave blank for unlimited
   - **Max In-Flight Requests (Per Receiver):** **Raise this for high-throughput tests!** By default hookrelay caps each receiver at **`5`** concurrent in-flight requests (`default_max_in_flight`) so one slow endpoint can't starve others. Set this to e.g. **`50`** or **`200`** (matching your worker `concurrency` in **Platform Settings → Worker & Circuit**).
   - **Batch Size / Batch Window:** Leave blank! *(The load tester checks for top-level `_loadtest` on each callback; batching wraps payloads inside `events: [...]` and will count them as `Unmatched`.)*
   - **Payload Transform:** Leave blank (or preserve `payload._loadtest` if you add a transform).
3. Click **Add Endpoint**.

> **Firewall tip:** Ensure port `8080` (or whichever `--receive-port` you pick) on the load-test machine is reachable from the hookrelay worker pod(s).

---

## 3. How to Run

### Using `test1.sh` (Linux / macOS / Git Bash)

Edit `--endpoint` and `YOUR_TOKEN` in `test1.sh`, then run:

```bash
bash test1.sh
```

### Direct command (Linux / macOS)

```bash
python3 webhook_loadtest.py \
  --template payload.json.j2 \
  --endpoint http://127.0.0.1:9090/webhook/test \
  --header "Authorization: Bearer YOUR_TOKEN" \
  --receive-port 8080 \
  --receive-path /readTest \
  --rate 10 \
  --step 10 \
  --concurrency 500 \
  --drain 30
```

### Direct command (Windows PowerShell)

```powershell
python webhook_loadtest.py `
  --template payload.json.j2 `
  --endpoint http://127.0.0.1:9090/webhook/test `
  --header "Authorization: Bearer YOUR_TOKEN" `
  --receive-port 8080 `
  --receive-path /readTest `
  --rate 10 `
  --step 10 `
  --concurrency 500 `
  --drain 30
```

### Fixed-duration / non-interactive run (CI or logging)

```bash
python3 webhook_loadtest.py \
  --template payload.json.j2 \
  --endpoint http://127.0.0.1:9090/webhook/test \
  --header "Authorization: Bearer YOUR_TOKEN" \
  --receive-port 8080 \
  --receive-path /readTest \
  --rate 100 \
  --duration 60 \
  --drain 30 \
  --no-clear
```

### Receiver-only mode

Listen for callbacks and count throughput without sending traffic:

```bash
python3 webhook_loadtest.py --receiver-only --receive-port 8080 --receive-path /readTest
```

---

## 4. Live Interactive Controls

While running in an interactive terminal:

| Key | Action |
|---|---|
| `↑` / `+` / `=` | Increase target rate by `--step` req/s |
| `↓` / `-` | Decrease target rate by `--step` req/s (minimum `1/s`) |
| `SPACE` | Pause / resume sending (receiver stays active) |
| `Q` / `Ctrl+C` | Stop sending and drain callbacks for `--drain` seconds |

---

## 5. Reading the Output

| Metric | Meaning |
|---|---|
| `Target` / `Sending` / `Accepted` | Desired rate, actual sends started, and HTTP `2xx` responses from hookrelay |
| `Receiving` / `Unique` | Total callbacks received vs. unique sequence IDs matched to this run |
| `Not yet delivered` | `Sent - Unique` (should drop to `0` after `--drain` finishes) |
| `In-flight HTTP` | Open HTTP requests from generator to hookrelay vs. `--concurrency` |
| `Unscheduled (capacity)` | Requests skipped because `--concurrency` was saturated (open-loop pacing) |
| `Duplicates` | Sequence IDs delivered more than once |
| `Unmatched` | Callbacks missing/mismatched `_loadtest` metadata (e.g., from an old run or wrapped/transformed body) |
| `Delivery delay` | End-to-end latency from generator send time to callback arrival (`avg`, `p50`, `p95`, `p99`, `max`) |
| `Gateway HTTP response` | Time until hookrelay responds to `POST /webhook/:source` headers (`202 Accepted`) |

---

## 6. CLI Options Reference

| Flag | Default | Description |
|---|---|---|
| `-t`, `--template` | *(required)* | Jinja2 JSON template file |
| `-e`, `--endpoint` | *(required)* | hookrelay HTTP(S) `POST /webhook/:source` URL |
| `-H`, `--header` | `[]` | Repeatable `'Name: Value'` header |
| `--headers-file` | *(none)* | Path to JSON file of outgoing headers (string values) |
| `--listen-host` | `0.0.0.0` | Interface for the built-in callback receiver |
| `-p`, `--receive-port` | `8080` | Port for the built-in callback receiver |
| `--receive-path` | `/webhook` | Callback URL path (e.g. `/readTest`) |
| `-r`, `--rate` | `100` | Initial target requests/sec |
| `--step` | `100` | Rate increment/decrement for arrow/`+`/`-` keys |
| `--max-rate` | `10000` | Upper cap for interactive rate |
| `-c`, `--concurrency` | `200` | Max concurrent outbound HTTP requests to hookrelay |
| `--timeout` | `10` | Per-request HTTP timeout (seconds) |
| `--duration` | `0` | Stop sending after N seconds (`0` = run until `Q`/`Ctrl+C`) |
| `--drain` | `10` | Seconds to keep receiving callbacks after sending stops |
| `--report-interval` | `1` | Seconds between console reports |
| `--latency-samples` | `10000` | Rolling sample window size for latency percentiles |
| `--max-body-bytes` | `2097152` | Max callback body size accepted by receiver (2 MB) |
| `--no-clear` | `false` | Append reports instead of clearing/redrawing the terminal |
| `--receiver-only` | `false` | Run only the callback receiver without generating load |

---

## 7. Customizing `payload.json.j2`

Templates must render a **JSON object** and must **not** include the reserved top-level key `_loadtest` (the tool injects it automatically for latency & deduplication tracking).

Available Jinja2 variables and helpers:

| Expression | Output |
|---|---|
| `seq` | Monotonic integer sequence number (`1, 2, 3, ...`) |
| `randint(a, b)` | Random integer between `a` and `b` inclusive |
| `choice([...])` | Random element from a list |
| `random_float(a, b)` | Random float between `a` and `b` |
| `random_string(n)` | Random alphanumeric string of length `n` (default `16`) |
| `uuid4()` | Random UUID v4 string |
| `now_iso()` | Current UTC ISO-8601 timestamp |
| `epoch_ms()` | Current Unix timestamp in milliseconds |

---

## 8. Troubleshooting & Performance Tips

- **Gateway accepts fast (`202`), but `Receiving` is stuck at low RPS:**
  - Raise **Max In-Flight Requests (Per Receiver)** on the `test` endpoint (default is `5`).
  - Raise **Platform Settings → Worker & Circuit → Parallel Concurrency** (default `25`) and/or scale worker pods (`docker compose up -d --scale worker=4`).
  - Ensure **Rate Limit** on the endpoint is blank.
- **High `Unmatched` count:**
  - Make sure **Batch Size / Batch Window** are blank on the endpoint.
  - If using a **Payload Transform**, preserve `payload._loadtest`.
  - Stop any previous test still draining to the same port/path.
- **HTTP `401` errors on `POST /webhook/test`:**
  - Verify the token in `--header "Authorization: Bearer ..."` matches an **Enabled**, non-expired token assigned to source `test` in **Auth Tokens**.
- **Endpoints show `circuit open` or `Timeout`:**
  - Confirm the callback URL (`http://<host>:8080/readTest`) is reachable from the hookrelay **worker** container/machine (not just your browser).
  - Use **Diagnostics → Queue & Endpoints → Reset Circuit** after fixing connectivity.
