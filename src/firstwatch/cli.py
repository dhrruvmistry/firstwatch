"""FirstWatch command line."""

from __future__ import annotations

import asyncio
import json
import time

import typer
from rich.console import Console
from rich.panel import Panel
from rich.table import Table

from firstwatch.injector import core as injector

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
    """Check the model provider works: key present, model reachable, tool calling OK."""
    from openai import OpenAI
    from firstwatch.agent import investigator as inv
    console.print(f"provider [bold]{inv.PROVIDER}[/bold], model [bold]{inv.MODEL}[/bold], {inv.BASE_URL}")
    if inv.PROVIDER != "ollama" and not inv.API_KEY:
        console.print(f"[red]No API key.[/red] Add {inv._key_env}=... to {inv.ROOT / '.env'}")
        raise typer.Exit(1)
    client = OpenAI(base_url=inv.BASE_URL, api_key=inv.API_KEY, timeout=120)
    try:
        names = sorted(m.id for m in client.models.list())
        flash = [n for n in names if "flash" in n or "qwen" in n or "llama" in n][:12]
        console.print(f"[dim]{len(names)} models available, e.g. {', '.join(flash) or ', '.join(names[:8])}[/dim]")
    except Exception as e:  # listing is optional on some providers
        console.print(f"[dim]could not list models: {e}[/dim]")
    tool = {"type": "function", "function": {"name": "service_health", "description": "Error rate per service",
                                             "parameters": {"type": "object", "properties": {}}}}
    t = time.time()
    try:
        r = client.chat.completions.create(model=inv.MODEL, tools=[tool], messages=[
            {"role": "user", "content": "An alert fired. Call the tool to check service health."}])
    except Exception as e:
        console.print(f"[red]Model call failed:[/red] {e}")
        raise typer.Exit(1)
    calls = r.choices[0].message.tool_calls or []
    ok = any(c.function.name == "service_health" for c in calls)
    console.print(("[green]OK[/green]: the model called the tool" if ok else "[red]The model did not call the tool[/red]")
                  + f" in {time.time() - t:.1f}s")
    if not ok:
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
    start, good = time.time(), 0
    while time.time() - start < max_s and good < 2:
        fe = _error_ratio("frontend")
        good = good + 1 if fe is not None and fe < 0.02 else 0
        time.sleep(20)
    time.sleep(extra_s)


@app.command("eval")
def eval_(
    scenario_ids: list[str] = typer.Argument(None, help="Scenarios to run (default: all)."),
    settle: int = typer.Option(120, help="Seconds to let errors build up after the fault, before alerting."),
    alert: str = typer.Option(DEFAULT_ALERT, help="Alert text given to the agent."),
    fix: bool = typer.Option(True, help="Also propose a fix, auto-approve it and check the shop recovers."),
) -> None:
    """Score the agent: for each scenario reset, break, wait, investigate, (fix), score, reset."""
    from firstwatch.agent.investigator import RUNS, investigate as run
    from firstwatch.scorer import score

    ids = scenario_ids or injector.list_scenarios()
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
        run_id: dict = {}

        def on_event(kind: str, data: dict) -> None:
            if kind == "done":
                run_id["id"] = data["run_id"]
            _print_event(kind, data)

        try:
            diag, stats = asyncio.run(run(alert, on_event=on_event))
            _print_diagnosis(diag, stats)
            sc = score(diag, gt)
            fixed = fix_plan = fix_attempts = None
            if fix:
                from firstwatch.fixer import agent as fixer
                f = asyncio.run(fixer.propose(run_id["id"], on_event=_print_event))
                fix_plan, fix_attempts = f.plan, len(f.attempts)
                console.print(f"[bold]Fix:[/bold] {f.plan}, {f.status}: {f.summary}")
                if f.status == "proposed":
                    f = asyncio.run(fixer.approve(run_id["id"], on_event=_print_event))
                fixed = f.status == "recovered"
                console.print(f"[bold]Recovered:[/bold] {fixed}")
            rows.append({"scenario": sid, "run_id": run_id.get("id"), **sc.as_dict(),
                         "fixed": fixed, "fix_plan": fix_plan, "fix_attempts": fix_attempts, "confidence": diag.confidence,
                         "tool_calls": stats.tool_calls, "seconds": round(stats.seconds),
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
            rows.append({"scenario": sid, "correct": False, "error": f"{type(e).__name__}: {e}", "expected": gt})
        finally:
            with console.status("Reverting..."):
                injector.reset()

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
    RUNS.mkdir(exist_ok=True)
    out = RUNS / f"eval-{time.strftime('%Y%m%d-%H%M%S')}.json"
    out.write_text(json.dumps(rows, indent=2, default=str))
    console.print(f"[dim]saved {out}[/dim]")


if __name__ == "__main__":
    app()
