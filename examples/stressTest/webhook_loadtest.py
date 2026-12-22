#!/usr/bin/env python3
"""Concurrent Jinja2 webhook generator and callback receiver (Python 3.10+)."""
import argparse
import asyncio
import json
import math
import os
import random
import select
import signal
import string
import sys
import time
import uuid
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, TCPConnector, web
from jinja2 import Environment, FileSystemLoader, StrictUndefined

META = "_loadtest"


def utc_now():
    return datetime.now(timezone.utc).isoformat()


def random_string(length=16):
    return "".join(random.choices(string.ascii_letters + string.digits, k=length))


def read_headers(args):
    headers = {}
    if args.headers_file:
        headers = json.loads(Path(args.headers_file).read_text())
        if not isinstance(headers, dict) or not all(isinstance(k, str) and isinstance(v, str)
                                                    for k, v in headers.items()):
            raise ValueError("Headers file must be a JSON object of string values")
    for item in args.header:
        key, sep, value = item.partition(":")
        if not sep or not key.strip():
            raise ValueError("Use --header 'Name: Value'")
        headers = {k: v for k, v in headers.items() if k.lower() != key.strip().lower()}
        headers[key.strip()] = value.strip()
    if not any(k.lower() == "content-type" for k in headers):
        headers["Content-Type"] = "application/json"
    return headers


def make_renderer(path):
    path = Path(path).resolve()
    env = Environment(loader=FileSystemLoader(str(path.parent)), undefined=StrictUndefined,
                      autoescape=False)
    env.globals.update(randint=random.randint, choice=random.choice,
                       random_float=random.uniform, random_string=random_string,
                       uuid4=lambda: str(uuid.uuid4()), now_iso=utc_now,
                       epoch_ms=lambda: time.time_ns() // 1_000_000)
    template = env.get_template(path.name)

    def render(seq):
        result = json.loads(template.render(seq=seq))
        if not isinstance(result, dict):
            raise ValueError("Template must render a JSON object")
        if META in result:
            raise ValueError(f"Template must not contain reserved key {META}")
        return result
    render(0)  # fail fast on invalid JSON, undefined functions, etc.
    return render


class Stats:
    def __init__(self, sample_size):
        self.run = uuid.uuid4().hex
        self.started = self.accepted = self.http_errors = self.network_errors = 0
        self.template_errors = self.skipped = self.inflight = self.cancelled = 0
        self.callbacks = self.unique = self.duplicates = self.unmatched = 0
        self.seen = bytearray()
        self.latency = deque(maxlen=sample_size)
        self.ack_latency = deque(maxlen=sample_size)
        self.status = {}
        self.last_error = ""

    def mark_seen(self, seq):
        # One bit per attempted message; unlike a set, memory stays small.
        index, bit = divmod(seq - 1, 8)
        if index >= len(self.seen):
            self.seen.extend(b"\0" * (index + 1 - len(self.seen)))
        mask = 1 << bit
        if self.seen[index] & mask:
            return False
        self.seen[index] |= mask
        return True

    def snapshot(self):
        return self.started, self.accepted, self.callbacks, self.unique


def latency_line(samples):
    if not samples:
        return "n/a"
    ordered = sorted(samples)
    def percentile(p):
        return ordered[max(0, math.ceil(p * len(ordered)) - 1)]
    return (f"avg {sum(ordered)/len(ordered):.1f} | "
            f"p50 {percentile(.50):.1f} | p95 {percentile(.95):.1f} | "
            f"p99 {percentile(.99):.1f} | max {ordered[-1]:.1f} ms (n={len(ordered):,})")


class Keyboard:
    """Nonblocking arrows in Linux/macOS terminals and Windows consoles."""
    def __init__(self):
        self.enabled = sys.stdin.isatty()
        self.saved = None
        self.buf = b""

    def __enter__(self):
        if self.enabled and os.name != "nt":
            import termios
            import tty
            self.fd = sys.stdin.fileno()
            self.saved = termios.tcgetattr(self.fd)
            tty.setcbreak(self.fd)
        return self

    def __exit__(self, *_):
        if self.saved is not None:
            import termios
            termios.tcsetattr(self.fd, termios.TCSADRAIN, self.saved)

    def keys(self):
        if not self.enabled:
            return []
        if os.name == "nt":
            import msvcrt
            result = []
            while msvcrt.kbhit():
                key = msvcrt.getwch()
                if key in ("\x00", "\xe0"):
                    key = {"H": "up", "P": "down"}.get(msvcrt.getwch(), "")
                result.append(key)
            return result

        if select.select([self.fd], [], [], 0)[0]:
            self.buf += os.read(self.fd, 4096)
        result = []
        while self.buf:
            if self.buf.startswith(b"\x1b"):
                if len(self.buf) < 3:
                    break
                result.append({b"\x1b[A": "up", b"\x1b[B": "down",
                               b"\x1bOA": "up", b"\x1bOB": "down"}.get(self.buf[:3], ""))
                self.buf = self.buf[3:]
            else:
                result.append(chr(self.buf[0]))
                self.buf = self.buf[1:]
        return result


async def run(args):
    stats = Stats(args.latency_samples)
    headers = read_headers(args)
    render = None if args.receiver_only else make_renderer(args.template)
    stop = asyncio.Event()
    rate = args.rate
    paused = args.receiver_only
    inflight = set()

    async def receive(request):
        stats.callbacks += 1
        received_ns = time.monotonic_ns()
        try:
            payload = await request.json()
            meta = payload[META]
            seq = meta["seq"]
            sent_ns = meta["sent_ns"]
            if (not isinstance(meta, dict) or meta["run"] != stats.run
                or type(seq) is not int or not 1 <= seq <= stats.started
                or type(sent_ns) is not int or not 0 < sent_ns <= received_ns):
                raise ValueError("unmatched")
        except (ValueError, TypeError, KeyError, IndexError, AttributeError):
            stats.unmatched += 1
        else:
            if stats.mark_seen(seq):
                stats.unique += 1
                stats.latency.append((received_ns - sent_ns) / 1_000_000)
            else:
                stats.duplicates += 1
        return web.Response(status=200, text="OK")

    app = web.Application(client_max_size=args.max_body_bytes)
    app.router.add_post(args.receive_path, receive)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, args.listen_host, args.receive_port)
    await site.start()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            pass

    async def send(session):
        try:
            seq = stats.started + 1
            try:
                payload = render(seq)
                sent_ns = time.monotonic_ns()
                payload[META] = {"run": stats.run, "seq": seq, "sent_ns": sent_ns}
                body = json.dumps(payload, separators=(",", ":"), ensure_ascii=False,
                                  allow_nan=False).encode("utf-8")
            except Exception as exc:
                stats.template_errors += 1
                stats.last_error = f"Template: {type(exc).__name__}: {exc}"
                return
            stats.started += 1
            try:
                async with session.post(args.endpoint, data=body, headers=headers,
                                        allow_redirects=False) as response:
                    status = response.status
                    # Time to response headers, not to a potentially large response body.
                    stats.ack_latency.append((time.monotonic_ns() - sent_ns) / 1_000_000)
                    stats.status[status] = stats.status.get(status, 0) + 1
                    if 200 <= status < 300:
                        stats.accepted += 1
                    else:
                        stats.http_errors += 1
                        stats.last_error = f"HTTP {status}"
                    await response.read()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                stats.network_errors += 1
                stats.last_error = f"{type(exc).__name__}: {exc}"
        except asyncio.CancelledError:
            stats.cancelled += 1
            raise
        finally:
            stats.inflight -= 1

    started_at = last_report = time.monotonic()
    previous = stats.snapshot()
    send_ended_at = started_at

    def report(final=False, phase="RUNNING"):
        nonlocal last_report, previous
        now = time.monotonic()
        elapsed = max(now - last_report, 1e-6)
        current = stats.snapshot()
        rates = [(a-b)/elapsed for a, b in zip(current, previous)]
        previous, last_report = current, now
        target = 0 if paused or phase != "RUNNING" or final else rate
        interactive = sys.stdout.isatty() and not args.no_clear and not final
        lines = [
            f"WEBHOOK LOAD TEST | {phase} | elapsed {now-started_at:.1f}s",
            f"Target {target:,.0f}/s | Sending {rates[0]:,.1f}/s | "
            f"Accepted {rates[1]:,.1f}/s | Receiving {rates[2]:,.1f}/s | Unique {rates[3]:,.1f}/s",
            f"Sent {stats.started:,} | HTTP 2xx {stats.accepted:,} | "
            f"Received {stats.callbacks:,} | Unique {stats.unique:,} | "
            f"Not yet delivered {stats.started-stats.unique:,}",
            f"In-flight HTTP {stats.inflight:,}/{args.concurrency:,} | "
            f"Unscheduled (capacity) {stats.skipped:,} | Duplicates {stats.duplicates:,} | "
            f"Unmatched {stats.unmatched:,}",
            f"HTTP errors {stats.http_errors:,} | Network/read errors {stats.network_errors:,} | "
            f"Template errors {stats.template_errors:,} | Cancelled {stats.cancelled:,}",
            f"Delivery delay: {latency_line(stats.latency)}",
            f"Gateway HTTP response: {latency_line(stats.ack_latency)}",
            "HTTP status counts: " + (", ".join(f"{k}: {v:,}" for k,v in sorted(stats.status.items())) or "n/a"),
        ]
        if stats.last_error:
            lines.append("Last error: " + stats.last_error.replace("\n", " ")[:240])
        if final:
            lines.append(f"Overall average: sent {stats.started/max(send_ended_at-started_at, 1e-6):,.1f}/s (send phase) "
                         f"| received {stats.callbacks/max(now-started_at, 1e-6):,.1f}/s (includes drain)")
        else:
            lines.append("UP/+ increase | DOWN/- decrease | SPACE pause/resume | Q stop and drain")
        print(("\033[2J\033[H" if interactive else "") + "\n".join(lines), flush=True)

    print(f"Listening on http://{args.listen_host}:{args.receive_port}{args.receive_path} "
          f"| run={stats.run}", flush=True)

    try:
        with Keyboard() as keyboard:
            timeout = ClientTimeout(total=args.timeout)
            async with ClientSession(timeout=timeout, connector=TCPConnector(limit=args.concurrency)) as session:
                last_tick = time.monotonic()
                credit = 0.0
                while not stop.is_set():
                    for key in keyboard.keys():
                        if key in ("q", "Q", "\x03"):
                            stop.set()
                        elif key in ("up", "+", "="):
                            rate = min(args.max_rate, rate + args.step)
                        elif key in ("down", "-"):
                            rate = max(1, rate - args.step)
                        elif key == " " and not args.receiver_only:
                            paused = not paused
                            credit = 0.0
                    now = time.monotonic()
                    if args.duration and now-started_at >= args.duration:
                        stop.set()
                    if stop.is_set():
                        break
                    if not paused:
                        # Open-loop pacing. Skip traffic if the concurrency ceiling is
                        # saturated rather than queueing an unbounded backlog.
                        credit += (now - last_tick) * rate
                        due = int(credit)
                        credit -= due
                        launch = min(due, args.concurrency - stats.inflight)
                        stats.skipped += due - launch
                        for _ in range(launch):
                            stats.inflight += 1
                            task = asyncio.create_task(send(session))
                            inflight.add(task)
                            task.add_done_callback(inflight.discard)
                    last_tick = now
                    if now - last_report >= args.report_interval:
                        report()
                    await asyncio.sleep(0.005)

                # Keep the receiving server running while outstanding sends finish.
                send_ended_at = time.monotonic()
                drain_deadline = send_ended_at + args.drain
                while time.monotonic() < drain_deadline:
                    if time.monotonic() - last_report >= args.report_interval:
                        report(phase="DRAINING")
                    await asyncio.sleep(min(0.05, max(0, drain_deadline-time.monotonic())))
                pending = list(inflight)
                for task in pending:
                    task.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
        report(final=True, phase="FINISHED")
    finally:
        await runner.cleanup()


def parse_args():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--template", "-t", help="Jinja2 JSON template file")
    p.add_argument("--endpoint", "-e", help="Gateway HTTP(S) POST URL")
    p.add_argument("--header", "-H", action="append", default=[], help="Repeatable 'Name: Value'")
    p.add_argument("--headers-file", help="JSON object of outgoing headers")
    p.add_argument("--listen-host", default="0.0.0.0")
    p.add_argument("--receive-port", "-p", type=int, default=8080)
    p.add_argument("--receive-path", default="/webhook")
    p.add_argument("--rate", "-r", type=float, default=100, help="Initial requests/sec")
    p.add_argument("--step", type=float, default=100, help="Arrow key rate change")
    p.add_argument("--max-rate", type=float, default=10000)
    p.add_argument("--concurrency", "-c", type=int, default=200)
    p.add_argument("--timeout", type=float, default=10, help="HTTP request timeout seconds")
    p.add_argument("--duration", type=float, default=0, help="Run seconds (0 = until Q/Ctrl-C)")
    p.add_argument("--drain", type=float, default=10, help="Seconds to receive after sending stops")
    p.add_argument("--report-interval", type=float, default=1)
    p.add_argument("--latency-samples", type=int, default=10000)
    p.add_argument("--max-body-bytes", type=int, default=2*1024*1024)
    p.add_argument("--no-clear", action="store_true", help="Print reports instead of redrawing")
    p.add_argument("--receiver-only", action="store_true", help="Count callbacks without generating traffic")
    a = p.parse_args()
    if not a.receiver_only and (not a.template or not a.endpoint):
        p.error("--template and --endpoint are required unless --receiver-only is used")
    if a.endpoint and not a.endpoint.startswith(("http://", "https://")):
        p.error("--endpoint must be an HTTP(S) URL")
    if not a.receive_path.startswith("/") or not 1 <= a.receive_port <= 65535:
        p.error("Invalid receive path or port")
    for name in ("rate", "step", "max_rate", "concurrency", "timeout",
                 "report_interval", "latency_samples", "max_body_bytes"):
        v = getattr(a, name)
        if not math.isfinite(v) or v <= 0:
            p.error(f"--{name.replace('_', '-')} must be positive")
    if a.rate > a.max_rate or a.max_rate < 1:
        p.error("--rate must be <= --max-rate, and --max-rate must be >= 1")
    for name in ("duration", "drain"):
        if not math.isfinite(getattr(a, name)) or getattr(a, name) < 0:
            p.error(f"--{name} must be nonnegative")
    return a


if __name__ == "__main__":
    try:
        asyncio.run(run(parse_args()))
    except KeyboardInterrupt:
        pass
    except Exception as exc:
        sys.exit(f"Error: {type(exc).__name__}: {exc}")
