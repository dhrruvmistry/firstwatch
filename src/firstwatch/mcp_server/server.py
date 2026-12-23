"""FirstWatch MCP server: read-only investigation tools over the shop's telemetry and code.

Every tool returns a compact, summarised text result (aggregated, top-N) so the agent's
context and API cost stay small. Nothing here can read scenarios/ or data/ (the answers).
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import time
from collections import Counter
from pathlib import Path

import logging

import httpx
from mcp.server.mcpserver import MCPServer

ROOT = Path(__file__).resolve().parents[3]
SHOP = (ROOT / "shop").resolve()

PROMETHEUS = os.environ.get("FW_PROMETHEUS", "http://localhost:9090")
JAEGER = os.environ.get("FW_JAEGER", "http://localhost:16686")
OPENSEARCH = os.environ.get("FW_OPENSEARCH", "http://localhost:9200")

# Span metrics produced by the collector's spanmetrics connector.
CALLS = "traces_span_metrics_calls_total"
DURATION = "traces_span_metrics_duration_milliseconds_bucket"

logging.getLogger("httpx").setLevel(logging.WARNING)  # one INFO line per query drowns the CLI
server = MCPServer("firstwatch")
http = httpx.Client(timeout=20)


# ---------------- helpers ----------------

def _prom(query: str) -> list[dict]:
    r = http.get(f"{PROMETHEUS}/api/v1/query", params={"query": query})
    r.raise_for_status()
    return r.json()["data"]["result"]


def _prom_range(query: str, minutes: int, points: int = 12) -> list[dict]:
    end = time.time()
    start = end - minutes * 60
    step = max(15, int(minutes * 60 / points))
    r = http.get(f"{PROMETHEUS}/api/v1/query_range",
                 params={"query": query, "start": start, "end": end, "step": step})
    r.raise_for_status()
    return r.json()["data"]["result"]


def _fmt_labels(m: dict) -> str:
    return ",".join(f"{k}={v}" for k, v in sorted(m.items()) if k != "__name__") or "(no labels)"


def _git(*args: str) -> str:
    res = subprocess.run(["git", *args], cwd=SHOP, capture_output=True, text=True)
    return (res.stdout or res.stderr).strip()


def _safe_path(rel: str) -> Path:
    p = (SHOP / rel).resolve()
    if not p.is_relative_to(SHOP):
        raise ValueError("Path must be inside the shop repository.")
    return p


def _ago(ts: float) -> str:
    s = int(time.time() - ts)
    return f"{s // 60}m{s % 60:02d}s ago"


# ---------------- metrics ----------------

@server.tool()
def service_health(window_minutes: int = 5) -> str:
    """Error rate, request rate and p95 latency for every service over the last window.
    Start here to see what is unhealthy."""
    w = f"{max(3, window_minutes)}m"  # metrics arrive about once a minute; shorter windows are empty
    total = _prom(f"sum by (service_name) (rate({CALLS}{{span_kind='SPAN_KIND_SERVER'}}[{w}]))")
    errs = _prom(f"sum by (service_name) (rate({CALLS}{{span_kind='SPAN_KIND_SERVER',"
                 f"status_code='STATUS_CODE_ERROR'}}[{w}]))")
    p95 = _prom(f"histogram_quantile(0.95, sum by (service_name, le) "
                f"(rate({DURATION}{{span_kind='SPAN_KIND_SERVER'}}[{w}])))")
    e = {r["metric"]["service_name"]: float(r["value"][1]) for r in errs}
    p = {r["metric"]["service_name"]: float(r["value"][1]) for r in p95}
    rows = []
    for r in total:
        svc = r["metric"].get("service_name", "?")
        rps = float(r["value"][1])
        rate = e.get(svc, 0.0) / rps if rps else 0.0
        rows.append((rate, svc, rps, p.get(svc)))
    rows.sort(reverse=True)
    out = [f"Service health, last {w} (server spans), worst first:",
           "service | req/s | error % | p95 ms"]
    for rate, svc, rps, lat in rows:
        lat_s = f"{lat:.0f}" if lat is not None and lat == lat else "-"
        out.append(f"{svc} | {rps:.2f} | {rate * 100:.1f}% | {lat_s}")
    if not rows:
        out.append("(no data: are spans flowing?)")
    return "\n".join(out)


@server.tool()
def error_rate_by_operation(service: str, window_minutes: int = 5) -> str:
    """Error rate per span/operation for one service, to see which endpoints fail."""
    w = f"{max(3, window_minutes)}m"  # metrics arrive about once a minute; shorter windows are empty
    sel = f"service_name='{service}'"
    total = _prom(f"sum by (span_name) (rate({CALLS}{{{sel}}}[{w}]))")
    errs = _prom(f"sum by (span_name) (rate({CALLS}{{{sel},status_code='STATUS_CODE_ERROR'}}[{w}]))")
    e = {r["metric"].get("span_name"): float(r["value"][1]) for r in errs}
    rows = sorted(((e.get(r["metric"].get("span_name"), 0) / float(r["value"][1]) if float(r["value"][1]) else 0,
                    r["metric"].get("span_name"), float(r["value"][1])) for r in total), reverse=True)
    return "\n".join([f"{service} operations, last {w}: op | req/s | error %"] +
                     [f"{op} | {rps:.2f} | {rate * 100:.1f}%" for rate, op, rps in rows[:25]])


@server.tool()
def error_timeline(service: str, minutes: int = 30) -> str:
    """Error rate of a service over time (3-minute rolling rate; metrics arrive about once a minute), to find when errors started."""
    q = (f"(sum(rate({CALLS}{{service_name='{service}',status_code='STATUS_CODE_ERROR'}}[3m])) or vector(0)) / "
         f"sum(rate({CALLS}{{service_name='{service}'}}[3m]))")
    res = _prom_range(q, minutes, points=20)
    if not res:
        return f"No data for {service}."
    vals = res[0]["values"]
    lines = [f"{service} error ratio over last {minutes}m:"]
    for ts, v in vals:
        v = float(v) if v != "NaN" else 0.0
        lines.append(f"{time.strftime('%H:%M:%S', time.localtime(float(ts)))} ({_ago(float(ts))}): {v * 100:.1f}%")
    return "\n".join(lines)


@server.tool()
def query_metrics(promql: str, minutes: int = 15) -> str:
    """Run any PromQL query over the last N minutes. Returns, per series: first, min, max, last."""
    res = _prom_range(promql, minutes)
    out = [f"{len(res)} series (showing up to 20)"]
    for r in res[:20]:
        vs = [float(v) for _, v in r["values"] if v not in ("NaN", "+Inf", "-Inf")]
        if vs:
            out.append(f"{_fmt_labels(r['metric'])}: first={vs[0]:.4g} min={min(vs):.4g} "
                       f"max={max(vs):.4g} last={vs[-1]:.4g}")
    return "\n".join(out)


# ---------------- traces ----------------

def _span_error(span: dict) -> str | None:
    tags = {t["key"]: t.get("value") for t in span.get("tags", [])}
    if tags.get("error") is True or tags.get("otel.status_code") == "ERROR":
        msg = tags.get("otel.status_description") or ""
        for log in span.get("logs", []):
            f = {x["key"]: x.get("value") for x in log.get("fields", [])}
            msg = msg or f.get("exception.message", "")
        return msg or "error (no message)"
    return None


@server.tool()
def find_error_traces(service: str, minutes: int = 15, limit: int = 20) -> str:
    """Recent traces containing errors that pass through a service. Summarises where each
    trace failed (deepest failing span) and groups identical failures."""
    end = int(time.time() * 1e6)
    r = http.get(f"{JAEGER}/api/traces", params={
        "service": service, "start": end - minutes * 60_000_000, "end": end,
        "limit": limit, "tags": json.dumps({"error": "true"})})
    r.raise_for_status()
    traces = r.json().get("data", [])
    groups: Counter = Counter()
    example: dict = {}
    for t in traces:
        procs = {k: v["serviceName"] for k, v in t["processes"].items()}
        failing = [(s, _span_error(s)) for s in t["spans"] if _span_error(s)]
        if not failing:
            continue
        # deepest failing span = one with most references chain; approximate by latest start
        s, msg = max(failing, key=lambda x: x[0]["startTime"])
        key = (procs.get(s["processID"], "?"), s["operationName"], msg[:200])
        groups[key] += 1
        example.setdefault(key, t["traceID"])
    if not groups:
        return f"No error traces for {service} in the last {minutes}m ({len(traces)} traces scanned)."
    out = [f"{sum(groups.values())} error traces through {service}, grouped by deepest failing span:"]
    for (svc, op, msg), n in groups.most_common(10):
        out.append(f"- {n}x  service={svc} op={op} error={msg!r}  example_trace={example[(svc, op, msg)]}")
    return "\n".join(out)


@server.tool()
def get_trace(trace_id: str) -> str:
    """One trace as an indented span tree with service, operation, duration and errors."""
    r = http.get(f"{JAEGER}/api/traces/{trace_id}")
    r.raise_for_status()
    t = r.json()["data"][0]
    procs = {k: v["serviceName"] for k, v in t["processes"].items()}
    spans = {s["spanID"]: s for s in t["spans"]}
    children: dict = {}
    roots = []
    for s in t["spans"]:
        parent = next((ref["spanID"] for ref in s.get("references", []) if ref["refType"] == "CHILD_OF"), None)
        (children.setdefault(parent, []) if parent in spans else roots).append(s)
    out: list[str] = []

    def walk(s: dict, depth: int) -> None:
        if len(out) > 60:
            return
        err = _span_error(s)
        out.append(f"{'  ' * depth}{procs.get(s['processID'])}: {s['operationName']} "
                   f"{s['duration'] / 1000:.1f}ms" + (f"  ERROR: {err[:200]}" if err else ""))
        for c in sorted(children.get(s["spanID"], []), key=lambda x: x["startTime"]):
            walk(c, depth + 1)

    for root in roots:
        walk(root, 0)
    return "\n".join(out)


# ---------------- logs ----------------

@server.tool()
def search_logs(service: str = "", text: str = "", severity: str = "", minutes: int = 15,
                limit: int = 200) -> str:
    """Search application logs. Filters are optional: service name, free text, severity
    (e.g. ERROR, WARN). Identical messages are grouped with counts and first/last seen."""
    must: list[dict] = [{"range": {"@timestamp": {"gte": f"now-{minutes}m"}}}]
    if service:
        must.append({"term": {"resource.service.name": service}})
    if text:
        must.append({"match_phrase": {"body": text}})
    if severity:
        must.append({"match": {"severity.text": severity}})
    body = {"size": limit, "sort": [{"@timestamp": "desc"}], "query": {"bool": {"must": must}}}
    r = http.post(f"{OPENSEARCH}/otel-logs-*/_search", json=body)
    r.raise_for_status()
    hits = r.json()["hits"]["hits"]
    groups: dict = {}
    for h in hits:
        src = h["_source"]
        svc = (src.get("resource") or {}).get("service.name") or src.get("resource.service.name", "?")
        sev = (src.get("severity") or {}).get("text") or src.get("severityText", "")
        msg = str(src.get("body", ""))
        norm = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27,}|\b\d+\b", "#", msg)[:300]
        g = groups.setdefault((svc, sev, norm), {"n": 0, "first": src["@timestamp"], "last": src["@timestamp"], "msg": msg})
        g["n"] += 1
        g["first"] = src["@timestamp"]
    if not groups:
        return "No matching logs."
    out = [f"{len(hits)} log lines, {len(groups)} distinct (newest first):"]
    for (svc, sev, _), g in sorted(groups.items(), key=lambda kv: -kv[1]["n"])[:20]:
        out.append(f"- {g['n']}x [{svc}] {sev} first={g['first']} last={g['last']}: {g['msg'][:300]}")
    return "\n".join(out)


# ---------------- code & changes ----------------

@server.tool()
def list_commits(since_minutes: int = 1440, path: str = "") -> str:
    """Recent commits to the shop repository (newest first) with author, age and files
    changed. Optionally limit to a path such as src/payment."""
    args = ["log", f"--since={since_minutes} minutes ago", "--format=%x1e%h|%ct|%an|%s", "--name-only"]
    if path:
        args += ["--", path]
    raw = _git(*args)
    out = []
    for block in raw.split("\x1e"):
        block = block.strip()
        if not block:
            continue
        head, *files = block.splitlines()
        sha, ts, author, subject = head.split("|", 3)
        out.append(f"{sha} {_ago(int(ts))} by {author}: {subject}\n    files: {', '.join(f for f in files if f)}")
    return "\n".join(out) or "No commits in that window."


@server.tool()
def get_diff(sha: str) -> str:
    """Full diff of one commit."""
    if not re.fullmatch(r"[0-9a-fA-F]{4,40}", sha):
        return "Invalid sha."
    return _git("show", "--stat", "--patch", sha)[:12000]


@server.tool()
def read_file(path: str, start_line: int = 1, end_line: int = 200) -> str:
    """Read lines of a file in the shop repository (path relative to repo root)."""
    p = _safe_path(path)
    lines = p.read_text(errors="replace").splitlines()
    sel = lines[start_line - 1:end_line]
    return "\n".join(f"{i}: {l}" for i, l in enumerate(sel, start_line)) + \
        (f"\n... ({len(lines)} lines total)" if end_line < len(lines) else "")


@server.tool()
def search_code(pattern: str, path: str = "src") -> str:
    """Grep the shop repository for a regex (case-sensitive). Returns up to 50 matches."""
    _safe_path(path)
    res = _git("grep", "-n", "-E", pattern, "--", path)
    lines = res.splitlines()
    return "\n".join(lines[:50]) + (f"\n... {len(lines) - 50} more" if len(lines) > 50 else "") or "No matches."


# ---------------- runtime ----------------

def _docker(*args: str) -> str:
    res = subprocess.run(["docker", *args], capture_output=True, text=True)
    return (res.stdout or res.stderr).strip()


@server.tool()
def list_containers() -> str:
    """All shop containers with state, uptime, restart count and memory use vs limit.
    Use for crashed services, restarts (OOM) and memory leaks."""
    ids = _docker("ps", "-aq", "--filter", "label=com.docker.compose.project=firstwatch").split()
    if not ids:
        return "No containers."
    info = json.loads(_docker("inspect", *ids))
    stats = {}
    for line in _docker("stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}|{{.MemPerc}}").splitlines():
        name, mem, perc = line.split("|")
        stats[name] = f"{mem} ({perc})"
    out = ["name | state | started | restarts | oom_killed | memory"]
    for c in sorted(info, key=lambda c: c["Name"]):
        name = c["Name"].lstrip("/")
        st = c["State"]
        out.append(f"{name} | {st['Status']} (exit {st['ExitCode']}) | {st['StartedAt'][:19]} | "
                   f"{c['RestartCount']} | {st['OOMKilled']} | {stats.get(name, '-')}")
    return "\n".join(out)


@server.tool()
def get_service_config(service: str) -> str:
    """Environment variables the running container for a service was started with."""
    if not re.fullmatch(r"[a-z0-9-]+", service):
        return "Invalid service name."
    raw = _docker("inspect", "--format", "{{json .Config.Env}}", service)
    try:
        env = json.loads(raw)
    except json.JSONDecodeError:
        return raw
    keep = [e for e in env if not e.startswith(("PATH=", "HOME=", "HOSTNAME=", "NODE_VERSION", "YARN_VERSION"))]
    return "\n".join(sorted(keep))


@server.tool()
def container_logs(service: str, lines: int = 50) -> str:
    """Last lines of a container's stdout/stderr (useful when a service crashes before
    it can ship logs)."""
    if not re.fullmatch(r"[a-z0-9-]+", service):
        return "Invalid service name."
    res = subprocess.run(["docker", "logs", "--tail", str(min(lines, 200)), service],
                         capture_output=True, text=True)
    return ((res.stdout or "") + (res.stderr or "")).strip()[-8000:] or "(no output)"


def main() -> None:
    server.run()  # stdio


if __name__ == "__main__":
    main()
