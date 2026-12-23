"""FirstWatch command line."""

from __future__ import annotations

import typer
from rich.console import Console

import asyncio

from rich.panel import Panel
from rich.table import Table

from firstwatch.injector import core as injector

app = typer.Typer(help="FirstWatch: AI on-call engineer for the Astronomy Shop.", no_args_is_help=True)
console = Console()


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
    if kind == "tool_call":
        args = ", ".join(f"{k}={v!r}" for k, v in data["input"].items())
        console.print(f"[cyan]→ {data['name']}[/cyan]({args})")
    elif kind == "tool_result":
        first = data["text"].splitlines()[0][:140] if data["text"] else ""
        style = "red" if data["is_error"] else "dim"
        console.print(f"  [{style}]{first}[/{style}]")
    elif kind == "thought":
        console.print(f"[yellow]{data['text'].strip()}[/yellow]")
    elif kind == "budget":
        console.print(f"[magenta]{data['text']}[/magenta]")


@app.command()
def investigate(
    alert: str = typer.Option("High error rate detected on the storefront (frontend 5xx above 5%).",
                              help="Alert text that starts the investigation."),
) -> None:
    """Run the agent: diagnose what is broken right now."""
    diag, stats = asyncio.run(_investigate(alert))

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
    console.print(f"[dim]{stats.tool_calls} tool calls, {stats.seconds:.0f}s, ${stats.dollars:.3f} "
                  f"({stats.input_tokens} in / {stats.output_tokens} out / {stats.cache_read_tokens} cached)[/dim]")


async def _investigate(alert: str):
    from firstwatch.agent.investigator import investigate as run
    return await run(alert, on_event=_print_event)


if __name__ == "__main__":
    app()
