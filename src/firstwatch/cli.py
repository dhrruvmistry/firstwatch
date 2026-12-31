"""FirstWatch command line."""

from __future__ import annotations

import asyncio
import json
import os
import time

import logging

import typer
from rich.console import Console
from rich.panel import Panel
from rich.table import Table

from firstwatch.injector import core as injector

logging.getLogger("httpx").setLevel(logging.WARNING)  # one line per API call drowns the output

app = typer.Typer(help="FirstWatch: AI on-call engineer for the Astronomy Shop.", no_args_is_help=True)
console = Console()

DEFAULT_ALERT = "High error rate detected on the storefront (frontend 5xx above 5%)."


@app.command()
def scenarios() -> None:
    """List available fault scenarios."""
    for s in injector.list_scenarios():
        console.print(s)


@app.command("break")
def break_(scenario: str = typer.Argument(..., help="Scenario id, see `firstwatch scenarios`")) -> None:
    """Inject a fault into the running shop."""
    with console.status(f"Injecting {scenario}..."):
        res = injector.break_app(scenario)
    console.print(f"[red]Broke the shop[/red] with {res['scenario']}. Waiting for alerts is up to you now.")


@app.command()
def reset() -> None:
    """Revert the active fault and redeploy."""
    with console.status("Reverting..."):
        sc = injector.reset()
    console.print(f"Reverted {sc}." if sc else "Nothing to revert.")


@app.command()
def status() -> None:
    """Show whether a fault is active (shows the answer: lab use only)."""
    inj = injector.active_injection()
    console.print(inj or "No active fault.")


def _print_event(kind: str, data: dict) -> None:
    if kind == "start":
        console.print(f"[dim]model: {data['model']}[/dim]")
    elif kind == "tool_call":
        args = ", ".join(f"{k}={v!r}" for k, v in data["input"].items())
        console.print(f"[cyan]→ {data['name']}[/cyan]({args})")
    elif kind == "tool_result":
        first = data["text"].splitlines()[0][:140] if data["text"] else ""
        style = "red" if data["is_error"] else "dim"
        console.print(f"  [{style}]{first}[/{style}]", markup=True, highlight=False)
    elif kind == "thought":
        console.print(f"[yellow]{data['text'].strip()[:1500]}[/yellow]")
    elif kind == "attempt":
        console.print(f"[{'green' if data['ok'] else 'red'}]{data['text'].splitlines()[0]}[/]")
    elif kind == "confirm_sample":
        fe = data["frontend"]
        console.print(f"[dim]  recovery check {data['t']}s: storefront errors {'-' if fe is None else f'{fe:.1%}'}[/dim]")
    elif kind == "budget":
        console.print(f"[magenta]{data['text']}[/magenta]")


def _print_diagnosis(diag, stats) -> None:
    colour = "red" if diag.escalate else "green"
    console.print(Panel(diag.summary, title=f"Diagnosis ({diag.category}, confidence {diag.confidence:.0%})",
                        border_style=colour))
    t = Table("Hypothesis", "Status", "For", "Against", show_lines=True)
    for h in diag.hypotheses:
        st = {"supported": "[green]supported", "ruled_out": "[red]ruled out", "uncertain": "[yellow]uncertain"}[h.status]
        t.add_row(h.cause, st, "\n".join(h.evidence_for), "\n".join(h.evidence_against))
    console.print(t)
    e = Table("Source", "Evidence")
    for ev in diag.evidence:
        e.add_row(ev.source, ev.finding)
    console.print(e)
    console.print(f"Root cause service: [bold]{diag.root_cause_service}[/bold]   culprit: "
                  f"[bold]{diag.culprit_commit or '-'}[/bold] {diag.culprit_detail}")
    console.print(f"Recommended action: [bold]{diag.recommended_action}[/bold]"
                  + ("  [red](escalating to a human)[/red]" if diag.escalate else ""))
    console.print(f"[dim]{stats.tool_calls} tool calls, {stats.llm_calls} model calls, {stats.seconds:.0f}s, "
                  f"{stats.input_tokens} in / {stats.output_tokens} out tokens, $0.00[/dim]")


@app.command()
def investigate(alert: str = typer.Option(DEFAULT_ALERT, help="Alert text that starts the investigation.")) -> None:
    """Run the agent: diagnose what is broken right now."""
    from firstwatch.agent.investigator import investigate as run
    diag, stats = asyncio.run(run(alert, on_event=_print_event))
    _print_diagnosis(diag, stats)


@app.command()
def check() -> None:
    """Check the free model pool: which models answer and can call tools."""
    from firstwatch.llm import LLM, _exhausted, pool
    models = pool()
    if not models:
        console.print("[red]No model configured.[/red] Add GEMINI_API_KEY=... to .env, or run infra/ollama/setup.sh")
        raise typer.Exit(1)
    gone = _exhausted()
    tool = {"type": "function", "function": {"name": "service_health", "description": "Error rate per service",
                                             "parameters": {"type": "object", "properties": {}}}}
    async def probe_all() -> bool:
        ok_any = False
        for m in models:
            if str(m) in gone:
                console.print(f"[yellow]{m}[/yellow]: daily free quota used up, skipped until tomorrow")
                continue
            llm = LLM()
            llm.models = [m]
            t = time.time()
            try:
                r, _ = await llm.chat(tools=[tool], messages=[
                    {"role": "user", "content": "An alert fired. Call the tool to check service health."}])
                called = any(c.function.name == "service_health" for c in (r.choices[0].message.tool_calls or []))
                ok_any |= called
                console.print(f"[{'green' if called else 'red'}]{m}[/]: "
                              f"{'calls tools' if called else 'answered but did not call the tool'} ({time.time() - t:.1f}s)")
            except Exception as e:
                console.print(f"[red]{m}[/red]: {str(e)[:140]}")
        return ok_any

    ok_any = asyncio.run(probe_all())
    if not ok_any:
        raise typer.Exit(1)


@app.command()
def dashboard(port: int = typer.Option(8000, help="Port to serve on."),
              host: str = typer.Option("127.0.0.1", help="Interface to bind.")) -> None:
    """Open the web dashboard: live investigation, history and results."""
    import uvicorn
    console.print(f"FirstWatch dashboard on http://{host}:{port}")
    uvicorn.run("firstwatch.dashboard.app:app", host=host, port=port, log_level="warning")


def _wait_healthy(max_s: int = 420, extra_s: int = 90) -> None:
    """Cool-down between scenarios so one fault's errors do not leak into the next investigation."""
    from firstwatch.fixer.agent import _error_ratio
    os.environ.pop("FW_SINCE", None)
    start, good = time.time(), 0
    # at least 100s, so the last fault is out of every 5-minute window by the time the next alert fires
    while time.time() - start < max_s and (good < 2 or time.time() - start < 100):
        fe = _error_ratio("frontend")
        good = good + 1 if fe is not None and fe < 0.02 else 0
        time.sleep(20)
    os.environ["FW_SINCE"] = str(time.time())  # the agent's tools see nothing older than this
    injector._psql("SELECT pg_stat_statements_reset();", stop_on_error=False)
    time.sleep(extra_s)


VALIDATION = injector.DATA / "validation.json"


@app.command()
def validate(
    scenario_ids: list[str] = typer.Argument(None, help="Scenarios to check (default: all)."),
    settle: int = typer.Option(120, help="Seconds to wait after the fault before measuring."),
    match: str = typer.Option("", help="Only scenarios whose id contains this text."),
) -> None:
    """Check each scenario produces a visible symptom (no LLM): break, wait, measure, reset."""
    from firstwatch.fixer.agent import _error_ratio
    from firstwatch.mcp_server import server as tools
    results = json.loads(VALIDATION.read_text()) if VALIDATION.is_file() else {}
    ids = [i for i in (scenario_ids or injector.list_scenarios()) if match in i]
    for sid in ids:
        console.rule(sid)
        injector.reset()
        with console.status("cool-down"):
            _wait_healthy()
        try:
            injector.break_app(sid)
            time.sleep(settle)
            fe = _error_ratio("frontend") or 0.0
            p95 = tools._prom("histogram_quantile(0.95, sum by (le) (rate(" + tools.DURATION +
                              "{service_name='frontend',span_kind='SPAN_KIND_SERVER'}[3m])))")
            p95 = float(p95[0]["value"][1]) if p95 and p95[0]["value"][1] not in ("NaN",) else 0.0
            sc = injector.Scenario.load(sid)
            root = _error_ratio(sc.service)
            visible = fe >= 0.05 or p95 >= 2000
            results[sid] = {"visible": visible, "frontend_error": round(fe, 4), "frontend_p95_ms": round(p95),
                            "service_error": None if root is None else round(root, 4), "at": time.time()}
            console.print(f"{'[green]visible' if visible else '[red]NOT visible'}[/]: frontend errors {fe:.1%}, "
                          f"p95 {p95:.0f} ms, {sc.service} errors {'-' if root is None else f'{root:.1%}'}")
        except Exception as e:
            results[sid] = {"visible": False, "error": str(e)[:300], "at": time.time()}
            console.print(f"[red]failed: {e}[/red]")
        finally:
            injector.reset()
            VALIDATION.parent.mkdir(exist_ok=True)
            VALIDATION.write_text(json.dumps(results, indent=2))
    ok = sum(1 for i in ids if results.get(i, {}).get("visible"))
    console.print(f"[bold]{ok}/{len(ids)} scenarios produce a visible symptom[/bold]")


@app.command()
def export(out: str = typer.Option("site", help="Folder to write the static replay site to.")) -> None:
    """Write a static replay of recorded incidents and results (for GitHub Pages, no server)."""
    import hashlib
    import re
    import shutil
    from pathlib import Path
    from firstwatch.dashboard import app as dash
    from starlette.testclient import TestClient

    dest = Path(out).resolve()
    if dest.exists():
        shutil.rmtree(dest)
    (dest / "data" / "runs").mkdir(parents=True)
    (dest / "data" / "trace").mkdir(parents=True)
    shutil.copytree(dash.STATIC, dest / "static")
    html = (dash.STATIC / "index.html").read_text()
    html = html.replace('href="/static/', 'href="static/').replace('src="/static/', 'src="static/')
    html = html.replace('<html lang="en">', '<html lang="en" data-static="1">')
    # version every style and script link, so a browser never pairs a new page with an old cached file
    files = sorted((dest / "static").iterdir())
    version = hashlib.sha256(b"".join(f.read_bytes() for f in files)).hexdigest()[:10]
    html = re.sub(r'(static/[\w-]+\.(?:css|js))"', rf'\1?v={version}"', html)
    for f in (dest / "static").glob("*.js"):
        f.write_text(re.sub(r'(from "\./[\w-]+\.js)"', rf'\1?v={version}"', f.read_text()))
    (dest / "index.html").write_text(html)
    (dest / ".nojekyll").write_text("")

    client = TestClient(dash.app)
    get = lambda path: client.get(path).json()  # noqa: E731
    results = get("/api/results")
    scored = {r.get("run_id") for r in results["rows"]}
    runs = [r for r in get("/api/runs") if r["id"] in scored]  # the published score's own runs, not later retests
    (dest / "data" / "runs.json").write_text(json.dumps(runs))
    for r in runs:
        run = get(f"/api/runs/{r['id']}")
        (dest / "data" / "runs" / f"{r['id']}.json").write_text(json.dumps(run))
        fix = run.get("fix") or {}
        fix_end = fix.get("updated_at", 0) if fix.get("status") in ("recovered", "not_recovered") else 0
        end = min(max(run["started_at"] + run["stats"]["seconds"] + 300, fix_end + 60), time.time())
        (dest / "data" / "trace" / f"{r['id']}.json").write_text(json.dumps(get(f"/api/error-rate?minutes=30&end={end}")))
    (dest / "data" / "trace" / "latest.json").write_text(json.dumps(get("/api/error-rate?minutes=30")))
    (dest / "data" / "results.json").write_text(json.dumps(results))
    (dest / "data" / "services.json").write_text(json.dumps(get("/api/services")))
    (dest / "data" / "state.json").write_text(json.dumps({"fault_active": False, "investigating": False, "busy": False}))
    console.print(f"Exported {len(runs)} incidents to {dest}. Preview: python3 -m http.server -d {out} 8090")


@app.command("eval")
def eval_(
    scenario_ids: list[str] = typer.Argument(None, help="Scenarios to run (default: all)."),
    settle: int = typer.Option(120, help="Seconds to let errors build up after the fault, before alerting."),
    alert: str = typer.Option(DEFAULT_ALERT, help="Alert text given to the agent."),
    fix: bool = typer.Option(True, help="Also propose a fix, auto-approve it and check the shop recovers."),
    match: str = typer.Option("", help="Only scenarios whose id contains this text."),
    skip_done: bool = typer.Option(False, help="Skip scenarios already scored in an earlier eval file."),
    retest: bool = typer.Option(False, help="Save as runs/retest-*.json, which never changes the published score."),
    only_visible: bool = typer.Option(True, help="Skip scenarios that `firstwatch validate` found invisible."),
) -> None:
    """Score the agent: for each scenario reset, break, wait, investigate, (fix), score, reset.
    The rule-based baseline is scored on the same broken shop, just before the agent."""
    from firstwatch import baseline
    from firstwatch.agent.investigator import RUNS, investigate as run
    from firstwatch.scorer import ACCEPTABLE_ACTIONS, score

    ids = [i for i in (scenario_ids or injector.list_scenarios()) if match in i]
    if only_visible and VALIDATION.is_file():
        seen = json.loads(VALIDATION.read_text())
        hidden = [i for i in ids if i in seen and not seen[i]["visible"]]
        if hidden:
            console.print(f"[dim]skipping {len(hidden)} scenarios with no visible symptom: {', '.join(hidden)}[/dim]")
        ids = [i for i in ids if i not in hidden]
    if skip_done:
        done = {r["scenario"] for p in RUNS.glob("eval-*.json") for r in json.loads(p.read_text()) if "error" not in r}
        ids = [i for i in ids if i not in done]
    console.print(f"[bold]{len(ids)} scenarios[/bold]")
    started_tag = time.strftime("%Y%m%d-%H%M%S")
    out_path = RUNS / f"{'retest' if retest else 'eval'}-{started_tag}.json"
    rows = []
    for sid in ids:
        console.rule(f"[bold]{sid}")
        injector.reset()
        with console.status("Waiting for the shop to be healthy before the next fault..."):
            _wait_healthy()
        with console.status(f"Injecting {sid}..."):
            injector.break_app(sid)
        with console.status(f"Letting errors build up for {settle}s..."):
            time.sleep(settle)
        gt = injector.active_injection()["ground_truth"]
        try:
            b = baseline.diagnose()
            bs = score(b, gt)
            base_row = {"baseline_correct": bs.correct, "baseline": {"service": b.root_cause_service,
                        "commit": b.culprit_commit, "action": b.recommended_action, **bs.as_dict()}}
            console.print(f"[dim]baseline: {b.root_cause_service}, {b.recommended_action}, "
                          f"{'correct' if bs.correct else 'wrong'}[/dim]")
        except Exception as e:
            base_row = {"baseline_correct": False, "baseline": {"error": str(e)}}
        run_id: dict = {}

        def on_event(kind: str, data: dict) -> None:
            if kind == "done":
                run_id["id"] = data["run_id"]
            _print_event(kind, data)

        sc_alert = injector.Scenario.load(sid).alert or alert
        try:
            diag, stats = asyncio.run(run(sc_alert, on_event=on_event))
            _print_diagnosis(diag, stats)
            diagnose_seconds = round(stats.seconds)  # the clock keeps running while the fix is made
            sc = score(diag, gt)
            fixed = fix_plan = fix_attempts = None
            if fix:
                from firstwatch.fixer import agent as fixer
                f = asyncio.run(fixer.propose(run_id["id"], on_event=_print_event))
                fix_plan, fix_attempts = f.plan, len(f.attempts)
                console.print(f"[bold]Fix:[/bold] {f.plan}, {f.status}: {f.summary}")
                if f.status == "proposed":
                    f = asyncio.run(fixer.approve(run_id["id"], on_event=_print_event))
                # quiet storefront metrics are not enough: the fix must also suit the real fault
                fixed = f.status == "recovered" and sc.service and f.plan in ACCEPTABLE_ACTIONS[gt["fix_type"]]
                console.print(f"[bold]Recovered:[/bold] {fixed}")
            rows.append({"scenario": sid, "run_id": run_id.get("id"), **base_row,
                         "category_expected": gt.get("category"), **sc.as_dict(),
                         "fixed": fixed, "fix_plan": fix_plan, "fix_attempts": fix_attempts, "confidence": diag.confidence,
                         "tool_calls": stats.tool_calls, "seconds": diagnose_seconds,
                         "tokens": stats.input_tokens + stats.output_tokens,
                         "got": {"service": diag.root_cause_service, "category": diag.category,
                                 "commit": diag.culprit_commit, "action": diag.recommended_action},
                         "expected": gt})
        except Exception as e:  # one failed run should not stop the batch
            while isinstance(e, BaseExceptionGroup) and e.exceptions:  # unwrap anyio task groups
                e = e.exceptions[0]
            import traceback
            console.print(f"[red]Run failed: {type(e).__name__}: {e}[/red]")
            console.print("".join(traceback.format_exception(e)[-6:]), markup=False, highlight=False)
            rows.append({"scenario": sid, "correct": False, "error": f"{type(e).__name__}: {e}", "expected": gt,
                         **base_row, "category_expected": gt.get("category")})
        finally:
            with console.status("Reverting..."):
                injector.reset()
        # save after every scenario so a long run can stop and resume (--skip-done)
        RUNS.mkdir(exist_ok=True)
        out_path.write_text(json.dumps(rows, indent=2, default=str))

    t = Table("Scenario", "Correct", "Service", "Category", "Culprit", "Action", "Fixed", "Conf", "Tools", "Time")
    yn = lambda b: "[green]✓" if b else "[red]✗"  # noqa: E731
    for r in rows:
        if "error" in r:
            t.add_row(r["scenario"], yn(False), "", "", "", "", "", "", "", "[red]error")
            continue
        t.add_row(r["scenario"], yn(r["correct"]), yn(r["service"]), yn(r["category"]), yn(r["culprit"]),
                  yn(r["action"]), "-" if r["fixed"] is None else yn(r["fixed"]), f"{r['confidence']:.0%}", str(r["tool_calls"]), f"{r['seconds']}s")
    console.print(t)
    n = sum(r["correct"] for r in rows)
    nf = sum(bool(r.get("fixed")) for r in rows)
    console.print(f"[bold]{n}/{len(rows)} diagnosed correctly" + (f", {nf}/{len(rows)} fixed" if fix else "") + "[/bold]")
    nb = sum(bool(r.get("baseline_correct")) for r in rows)
    console.print(f"[bold]baseline: {nb}/{len(rows)} diagnosed correctly[/bold]")
    console.print(f"[dim]saved {out_path}[/dim]")


if __name__ == "__main__":
    app()
