"""FirstWatch dashboard: a small Starlette app over the injector, agent and run files.

Pages are static (dashboard/static); everything else is JSON under /api and one
server-sent-events stream (/api/live) for the investigation in progress.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import time
from pathlib import Path

import httpx
from sse_starlette.sse import EventSourceResponse
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from firstwatch.injector import core as injector

STATIC = Path(__file__).parent / "static"


class FreshFiles(StaticFiles):
    """Makes the browser ask whether a file changed, so it never mixes old styles with a new page."""

    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response

RUNS = Path(os.environ.get("FW_RUNS_DIR", injector.ROOT / "runs"))
PROMETHEUS = os.environ.get("FW_PROMETHEUS", "http://localhost:9090")


class Live:
    """The one agent job (investigate, propose a fix, or deploy one) that can run at a time,
    fanned out to every open page."""

    def __init__(self) -> None:
        self.running = False
        self.job = ""
        self.run_id = ""
        self.events: list[dict] = []
        self.subscribers: set[asyncio.Queue] = set()
        self.started = time.time()

    def publish(self, kind: str, data: dict) -> None:
        ev = {"kind": kind, "job": self.job, "t": round(time.time() - self.started, 2), **data}
        if kind == "done":
            self.run_id = data.get("run_id", self.run_id)
        self.events.append(ev)
        for q in self.subscribers:
            q.put_nowait(ev)

    def _begin(self, job: str, run_id: str = "") -> None:
        self.running, self.job, self.run_id, self.events, self.started = True, job, run_id, [], time.time()

    def _end(self) -> None:
        self.running = False
        self.publish("end", {"run_id": self.run_id})

    async def investigate(self, alert: str) -> None:
        from firstwatch.agent.investigator import investigate
        from firstwatch.fixer import agent as fixer
        self._begin("investigate")
        try:
            await investigate(alert, on_event=self.publish)
            # straight on to proposing a fix; nothing is applied until a human approves
            self.job = "fix"
            await fixer.propose(self.run_id, on_event=self.publish)
        except Exception as e:  # surfaced to the page, not swallowed
            self.publish("error", {"text": f"{type(e).__name__}: {e}"})
        finally:
            self._end()

    async def fix_job(self, run_id: str, job: str) -> None:
        from firstwatch.fixer import agent as fixer
        self._begin(job, run_id)
        try:
            if job == "fix":
                await fixer.propose(run_id, on_event=self.publish)
            else:
                async with busy:
                    await fixer.approve(run_id, on_event=self.publish)
        except Exception as e:
            self.publish("error", {"text": f"{type(e).__name__}: {e}"})
        finally:
            self._end()


live = Live()
busy = asyncio.Lock()  # break/reset redeploy containers; one at a time


def _json_file(p: Path) -> dict | list:
    return json.loads(p.read_text(), parse_constant=lambda _: None)  # NaN is not valid JSON for browsers


# ---------- runs & results ----------

async def runs(_: Request) -> JSONResponse:
    out = []
    for p in sorted(RUNS.glob("2*.json"), reverse=True)[:400]:
        if "." in p.stem:  # 2026...fix.json belongs to its run
            continue
        d = _json_file(p)
        fix = RUNS / f"{p.stem}.fix.json"
        fix_status = _json_file(fix).get("status") if fix.is_file() else None
        diag = d["diagnosis"]
        out.append({"id": p.stem, "alert": d["alert"], "model": d.get("model"),
                    "started_at": d.get("started_at") or p.stat().st_mtime,
                    "summary": diag["summary"], "service": diag["root_cause_service"],
                    "confidence": diag["confidence"], "escalate": diag["escalate"],
                    "action": diag["recommended_action"], "seconds": d["stats"]["seconds"],
                    "tool_calls": d["stats"]["tool_calls"], "fix_status": fix_status})
    return JSONResponse(out)


async def run(request: Request) -> JSONResponse:
    p = RUNS / f"{request.path_params['id']}.json"
    if not p.is_file() or p.parent != RUNS:
        return JSONResponse({"error": "No run with that id."}, status_code=404)
    d = _json_file(p)
    d.pop("transcript", None)
    fix = RUNS / f"{p.stem}.fix.json"
    d["fix"] = _json_file(fix) if fix.is_file() else None
    return JSONResponse(d)


def _run_exists(run_id: str) -> bool:
    p = RUNS / f"{run_id}.json"
    return p.is_file() and p.parent == RUNS and "." not in run_id


async def fix_action(request: Request) -> JSONResponse:
    """POST /api/runs/{id}/fix/{action}: propose | approve | reject."""
    from firstwatch.fixer import agent as fixer
    run_id, action = request.path_params["id"], request.path_params["action"]
    if not _run_exists(run_id):
        return JSONResponse({"error": "No run with that id."}, status_code=404)
    if action == "reject":
        try:
            return JSONResponse({"ok": True, "fix": fixer.reject(run_id).__dict__})
        except RuntimeError as e:
            return JSONResponse({"error": str(e)}, status_code=409)
    if action not in ("propose", "approve"):
        return JSONResponse({"error": "Unknown action."}, status_code=404)
    if live.running:
        return JSONResponse({"error": "FirstWatch is already working on something. Wait for it to finish."}, status_code=409)
    if action == "approve":
        f = fixer.Fix.load(run_id)
        if not f or f.status != "proposed":
            return JSONResponse({"error": "There is no proposed fix waiting for approval."}, status_code=409)
    asyncio.create_task(live.fix_job(run_id, "fix" if action == "propose" else "approve"))
    return JSONResponse({"ok": True})


async def evals(_: Request) -> JSONResponse:
    out = []
    for p in sorted(RUNS.glob("eval-*.json"), reverse=True):
        rows = _json_file(p)
        out.append({"id": p.stem, "at": p.stat().st_mtime, "rows": rows})
    return JSONResponse(out)


def results_data() -> dict:
    """Latest scored result per scenario across all eval files, with library metadata."""
    latest: dict[str, dict] = {}
    for p in sorted(RUNS.glob("eval-*.json"), key=lambda p: p.stat().st_mtime):
        for r in _json_file(p):
            if "error" in r and r["scenario"] in latest and "error" not in latest[r["scenario"]]:
                continue  # keep an earlier real result over a later crash
            latest[r["scenario"]] = {**r, "at": p.stat().st_mtime}
    library = {}
    for sid in injector.list_scenarios():
        try:
            sc = injector.Scenario.load(sid)
            library[sid] = {"category": sc.category, "difficulty": sc.difficulty, "description": sc.description}
        except Exception:
            pass
    rows = []
    for sid, r in sorted(latest.items()):
        row = {**r, **library.get(sid, {})}  # the scored row has its own true/false "category"
        rec = RUNS / f"{r.get('run_id')}.json"
        if rec.is_file():
            row["seconds"] = round(_json_file(rec)["stats"]["seconds"])
        rows.append(row)
    done = [r for r in rows if "error" not in r]

    def rate(rs: list[dict], key: str) -> float | None:
        return round(sum(bool(r.get(key)) for r in rs) / len(rs), 4) if rs else None

    cats: dict[str, dict] = {}
    for cat in sorted({r.get("category") or r.get("category_expected") or "?" for r in rows}):
        rs = [r for r in rows if (r.get("category") or r.get("category_expected")) == cat]
        cats[cat] = {"n": len(rs), "agent": rate(rs, "correct"), "baseline": rate(rs, "baseline_correct"),
                     "fixed": rate([r for r in rs if r.get("fixed") is not None], "fixed")}
    secs = sorted(r["seconds"] for r in done if r.get("seconds"))
    return {
        "library_size": len(library), "scored": len(rows),
        "agent": rate(rows, "correct"), "baseline": rate(rows, "baseline_correct"),
        "fixed": rate([r for r in rows if r.get("fixed") is not None], "fixed"),
        "escalated": sum(bool(r.get("escalated")) for r in rows),
        "median_seconds": secs[len(secs) // 2] if secs else None,
        "hard": {"agent": rate([r for r in rows if r.get("difficulty") == "hard"], "correct"),
                 "baseline": rate([r for r in rows if r.get("difficulty") == "hard"], "baseline_correct")},
        "categories": cats, "rows": rows,
    }


async def results(_: Request) -> JSONResponse:
    return JSONResponse(results_data())


# ---------- lab controls ----------

async def state(_: Request) -> JSONResponse:
    inj = injector.active_injection()
    return JSONResponse({
        "fault_active": bool(inj), "injected_at": inj["injected_at"] if inj else None,
        "investigating": live.running, "job": live.job if live.running else None,
        "job_run": live.run_id if live.running else None, "busy": busy.locked(),
        "scenarios": len(injector.list_scenarios()),
    })


async def break_shop(request: Request) -> JSONResponse:
    body = await request.json() if await request.body() else {}
    sid = body.get("scenario") or random.choice(injector.list_scenarios())
    if busy.locked():
        return JSONResponse({"error": "The shop is already being changed. Wait for it to finish."}, status_code=409)
    async with busy:
        try:
            await asyncio.to_thread(injector.break_app, sid)
        except Exception as e:
            return JSONResponse({"error": str(e)}, status_code=400)
    return JSONResponse({"ok": True})  # scenario id withheld: the page must not show the answer


async def reset(_: Request) -> JSONResponse:
    async with busy:
        sid = await asyncio.to_thread(injector.reset)
    return JSONResponse({"ok": True, "reverted": bool(sid)})


async def investigate(request: Request) -> JSONResponse:
    if live.running:
        return JSONResponse({"error": "An investigation is already running."}, status_code=409)
    body = await request.json() if await request.body() else {}
    alert = body.get("alert") or "High error rate detected on the storefront (frontend 5xx above 5%)."
    asyncio.create_task(live.investigate(alert))
    return JSONResponse({"ok": True})


async def live_stream(request: Request) -> EventSourceResponse:
    q: asyncio.Queue = asyncio.Queue()
    backlog = list(live.events) if live.running else []
    live.subscribers.add(q)

    async def gen():
        try:
            for ev in backlog:
                yield {"data": json.dumps(ev, default=str)}
            while True:
                ev = await q.get()
                yield {"data": json.dumps(ev, default=str)}
        finally:
            live.subscribers.discard(q)

    return EventSourceResponse(gen(), ping=15)


# ---------- the error-rate trace ----------

async def error_rate(request: Request) -> JSONResponse:
    """Storefront error ratio over the last N minutes, for the chart at the top of the page."""
    minutes = min(int(request.query_params.get("minutes", "30")), 180)
    end = min(float(request.query_params.get("end", time.time())), time.time())
    # "or vector(0)": with no errors at all the error series does not exist, and x/nothing is empty
    q = ("(sum(rate(traces_span_metrics_calls_total{service_name='frontend',span_kind='SPAN_KIND_SERVER',"
         "status_code='STATUS_CODE_ERROR'}[3m])) or vector(0)) / sum(rate(traces_span_metrics_calls_total{"
         "service_name='frontend',span_kind='SPAN_KIND_SERVER'}[3m]))")
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            r = await c.get(f"{PROMETHEUS}/api/v1/query_range",
                            params={"query": q, "start": end - minutes * 60, "end": end, "step": 15})
        res = r.json()["data"]["result"]
        pts = [[float(t), float(v) if v != "NaN" else 0.0] for t, v in (res[0]["values"] if res else [])]
        return JSONResponse({"points": pts, "ok": True})
    except Exception as e:
        return JSONResponse({"points": [], "ok": False, "error": f"Prometheus unreachable: {e}"})


# ---------- the service map ----------

CALLS = "traces_span_metrics_calls_total"
DUR = "traces_span_metrics_duration_milliseconds_bucket"


async def _prom_vector(c: httpx.AsyncClient, q: str) -> dict[str, float]:
    r = await c.get(f"{PROMETHEUS}/api/v1/query", params={"query": q})
    return {x["metric"].get("service_name", "?"): float(x["value"][1]) for x in r.json()["data"]["result"]}


async def services(_: Request) -> JSONResponse:
    """Per-service request rate, error ratio, p95 and container state, for the live map."""
    out: dict[str, dict] = {}
    try:
        async with httpx.AsyncClient(timeout=5) as c:
            sel = "span_kind='SPAN_KIND_SERVER'"
            total, errs, p95 = await asyncio.gather(
                _prom_vector(c, f"sum by (service_name) (rate({CALLS}{{{sel}}}[3m]))"),
                _prom_vector(c, f"sum by (service_name) (rate({CALLS}{{{sel},status_code='STATUS_CODE_ERROR'}}[3m]))"),
                _prom_vector(c, f"histogram_quantile(0.95, sum by (service_name, le) (rate({DUR}{{{sel}}}[3m])))"))
        for svc, rps in total.items():
            out[svc] = {"rps": rps, "error": (errs.get(svc, 0.0) / rps) if rps else 0.0,
                        "p95": p95.get(svc) if p95.get(svc) == p95.get(svc) else None}
        ok = True
    except Exception:
        ok = False
    proc = await asyncio.create_subprocess_exec(
        "docker", "ps", "-a", "--filter", "label=com.docker.compose.project=firstwatch",
        "--format", "{{.Names}}|{{.State}}", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    raw, _ = await proc.communicate()
    for line in raw.decode().splitlines():
        name, st = line.split("|", 1)
        out.setdefault(name, {"rps": 0.0, "error": 0.0, "p95": None})["state"] = st
    return JSONResponse({"ok": ok, "services": out, "at": time.time()})


async def index(_: Request) -> FileResponse:
    return FileResponse(STATIC / "index.html")


app = Starlette(routes=[
    Route("/", index),
    Route("/api/runs", runs),
    Route("/api/runs/{id}", run),
    Route("/api/runs/{id}/fix/{action}", fix_action, methods=["POST"]),
    Route("/api/evals", evals),
    Route("/api/results", results),
    Route("/api/state", state),
    Route("/api/break", break_shop, methods=["POST"]),
    Route("/api/reset", reset, methods=["POST"]),
    Route("/api/investigate", investigate, methods=["POST"]),
    Route("/api/live", live_stream),
    Route("/api/error-rate", error_rate),
    Route("/api/services", services),
    Mount("/static", FreshFiles(directory=STATIC), name="static"),
])
