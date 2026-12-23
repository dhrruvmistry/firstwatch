"""Baseline: a simple rule-based on-call heuristic to compare FirstWatch against. No LLM.

1. If a shop container is not running, blame it: crashed service, restart.
2. Otherwise blame the most recent commit (last 60 minutes):
   .env -> bad config of the worst service; a migration -> slow query; src/<svc>/ -> bad commit in <svc>.
3. Otherwise restart the service with the highest error rate.

Same inputs as the agent (the MCP tool functions), same output shape (Diagnosis), so the
scorer marks both the same way.
"""

from __future__ import annotations

import json
import re
import subprocess
import time

from firstwatch.agent.models import Diagnosis
from firstwatch.mcp_server import server as tools

IGNORE = {"load-generator", "frontend-proxy", "otel-collector", "jaeger", "prometheus", "grafana", "opensearch",
          "flagd-ui", "telemetry-docs", "opamp-server", "image-provider"}


def _stopped() -> list[str]:
    ids = subprocess.run(["docker", "ps", "-aq", "--filter", "label=com.docker.compose.project=firstwatch"],
                         capture_output=True, text=True).stdout.split()
    if not ids:
        return []
    info = json.loads(subprocess.run(["docker", "inspect", *ids], capture_output=True, text=True).stdout)
    return [c["Name"].lstrip("/") for c in info
            if not c["State"]["Running"] and c["Name"].lstrip("/") not in IGNORE]


def _worst_service() -> tuple[str, float]:
    text = tools.service_health(5)
    rows = []
    for line in text.splitlines()[2:]:
        parts = [p.strip() for p in line.split("|")]
        if len(parts) == 4 and parts[2].endswith("%") and parts[0] not in IGNORE:
            rows.append((float(parts[2].rstrip("%")), parts[0]))
    rows.sort(reverse=True)
    # prefer a backend over the frontend when both fail: the frontend is usually the symptom
    backends = [r for r in rows if r[1] != "frontend" and r[0] >= 5]
    best = backends[0] if backends else (rows[0] if rows else (0.0, "frontend"))
    return best[1], best[0] / 100


def _last_commit(minutes: int = 60) -> tuple[str, list[str], str] | None:
    raw = tools._git("log", f"--since={minutes} minutes ago", "-1", "--format=%h|%s", "--name-only")
    lines = [l for l in raw.splitlines() if l.strip()]
    if not lines or "|" not in lines[0]:
        return None
    sha, subject = lines[0].split("|", 1)
    return sha, lines[1:], subject


def diagnose() -> Diagnosis:
    started = time.time()
    stopped = _stopped()
    base = dict(symptom="storefront errors", started_at=None, hypotheses=[], evidence=[], confidence=0.6,
                escalate=False, affected_services=[])
    if stopped:
        svc = stopped[0]
        return Diagnosis(**base, summary=f"{svc} is not running. Restart it.", root_cause_service=svc,
                         category="crashed_service", culprit_commit=None, culprit_detail=f"container {svc} stopped",
                         recommended_action="restart")
    worst, rate = _worst_service()
    commit = _last_commit()
    if commit:
        sha, files, subject = commit
        if any(f == ".env" for f in files):
            return Diagnosis(**base, summary=f"Latest change {sha} edited .env; {worst} is failing.",
                             root_cause_service=worst, category="bad_config", culprit_commit=sha,
                             culprit_detail=subject, recommended_action="config_fix")
        if any("migrations/" in f for f in files):
            return Diagnosis(**base, summary=f"Latest change {sha} is a database migration.",
                             root_cause_service="product-catalog", category="slow_query", culprit_commit=sha,
                             culprit_detail=subject, recommended_action="rollback")
        m = next((re.match(r"src/([^/]+)/", f) for f in files if f.startswith("src/")), None)
        if m:
            svc = m.group(1)
            return Diagnosis(**base, summary=f"Latest change {sha} touched {svc}. Roll it back.",
                             root_cause_service=svc, category="bad_commit", culprit_commit=sha,
                             culprit_detail=subject, recommended_action="rollback")
    _ = started
    return Diagnosis(**base, summary=f"{worst} has the highest error rate ({rate:.0%}). Restart it.",
                     root_cause_service=worst, category="crashed_service", culprit_commit=None,
                     culprit_detail="highest error rate", recommended_action="restart")
