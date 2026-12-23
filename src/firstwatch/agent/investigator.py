"""The investigating agent: Claude + FirstWatch MCP tools, run as an explicit loop.

Steps: triage -> investigate -> hypothesise -> decide. The loop is ours (not the SDK tool
runner) so every tool call can be logged as evidence, and spend/tool-call caps enforced.
"""

from __future__ import annotations

import json
import os
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

import anthropic
from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client

from firstwatch.agent.models import Diagnosis

ROOT = Path(__file__).resolve().parents[3]
RUNS = ROOT / "runs"

MODEL = os.environ.get("FW_MODEL", "claude-opus-5-5")
EFFORT = os.environ.get("FW_EFFORT", "medium")
MAX_TOOL_CALLS = int(os.environ.get("FW_MAX_TOOL_CALLS", "30"))
MAX_DOLLARS = float(os.environ.get("FW_MAX_DOLLARS", "2.0"))
CONFIDENCE_THRESHOLD = float(os.environ.get("FW_CONFIDENCE_THRESHOLD", "0.7"))

# $ per million tokens: input, output, cache write (5m), cache read
PRICES = {
    "claude-opus-5-5": (4.0, 20.0, 5.0, 0.20),
    "claude-sonnet-5-5": (2.0, 10.0, 2.5, 0.10),
    "claude-haiku-5-5": (0.10, 0.50, 0.125, 0.01),
}

SYSTEM = """You are FirstWatch, an on-call site reliability engineer for the Astronomy Shop, \
an online store made of microservices (frontend, checkout, payment, cart, shipping, currency, \
product-catalog, recommendation, ad, quote, email, ...) running in Docker.

An alert has fired. Find what broke, why, and which change caused it. You have read-only \
tools over metrics (Prometheus span metrics), traces (Jaeger), logs (OpenSearch), the shop's \
git history and code, running container state and container environment variables.

Method:
1. Triage: call service_health to see which services are unhealthy and how badly.
2. Investigate, following the failure to its source: error traces show where requests die \
(a frontend error is often a symptom of a deeper service); logs give the error text; \
error_timeline shows when it started; then check what changed around that time: commits \
(list_commits, get_diff), config (get_service_config) and container state (list_containers).
3. Hypothesise: keep several candidate causes and actively look for evidence that would \
rule each one out. A recent commit is not guilty just because it is recent: check that it \
touches the failing service and code path, and that its timing matches the error onset.
4. Stop investigating when the evidence points to one cause and the alternatives are ruled \
out, or when more tool calls would not change your conclusion.

Be efficient: prefer the summarising tools, do not repeat calls, and call independent tools \
in parallel. When you are done, reply with a short plain-text summary of your conclusion. \
If the evidence is insufficient, say so plainly instead of guessing."""

FINAL_PROMPT = f"""Now write the final diagnosis. Base every claim on what the tools returned. \
List every hypothesis you considered, including ruled-out ones. Set confidence honestly; \
if it is below {CONFIDENCE_THRESHOLD}, set escalate=true and recommended_action=escalate."""


@dataclass
class RunStats:
    tool_calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    cache_write_tokens: int = 0
    cache_read_tokens: int = 0
    dollars: float = 0.0
    started: float = field(default_factory=time.time)

    def add_usage(self, usage, model: str) -> None:
        p_in, p_out, p_cw, p_cr = PRICES.get(model, PRICES["claude-opus-5-5"])
        cw = getattr(usage, "cache_creation_input_tokens", 0) or 0
        cr = getattr(usage, "cache_read_input_tokens", 0) or 0
        self.input_tokens += usage.input_tokens
        self.output_tokens += usage.output_tokens
        self.cache_write_tokens += cw
        self.cache_read_tokens += cr
        self.dollars += (usage.input_tokens * p_in + usage.output_tokens * p_out
                         + cw * p_cw + cr * p_cr) / 1e6

    @property
    def seconds(self) -> float:
        return time.time() - self.started


Event = Callable[[str, dict], None]


def _noop(kind: str, data: dict) -> None:
    pass


def _tool_text(result) -> str:
    parts = [getattr(c, "text", "") for c in result.content]
    return "\n".join(p for p in parts if p) or "(empty result)"


async def investigate(alert: str, on_event: Event = _noop) -> tuple[Diagnosis, RunStats]:
    client = anthropic.AsyncAnthropic()
    stats = RunStats()
    params = StdioServerParameters(command=sys.executable,
                                   args=["-m", "firstwatch.mcp_server.server"], cwd=str(ROOT))

    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as mcp:
            await mcp.initialize()
            listed = await mcp.list_tools()
            tools = [{"name": t.name, "description": t.description or "", "input_schema": t.input_schema}
                     for t in sorted(listed.tools, key=lambda t: t.name)]

            messages: list[dict] = [{"role": "user", "content": f"ALERT: {alert}\n\nInvestigate."}]
            on_event("start", {"alert": alert, "model": MODEL})

            while True:
                response = await client.messages.create(
                    model=MODEL, max_tokens=16000, system=SYSTEM, tools=tools,
                    messages=messages, output_config={"effort": EFFORT},
                    cache_control={"type": "ephemeral"},
                )
                stats.add_usage(response.usage, MODEL)
                messages.append({"role": "assistant", "content": response.content})

                for b in response.content:
                    if b.type == "text" and b.text.strip():
                        on_event("thought", {"text": b.text})

                if response.stop_reason == "refusal":
                    raise RuntimeError(f"Model refused: {response.stop_details}")
                calls = [b for b in response.content if b.type == "tool_use"]
                if response.stop_reason != "tool_use" or not calls:
                    break

                results = []
                for c in calls:
                    stats.tool_calls += 1
                    on_event("tool_call", {"name": c.name, "input": c.input})
                    try:
                        res = await mcp.call_tool(c.name, c.input)
                        text, is_err = _tool_text(res), bool(res.is_error)
                    except Exception as e:  # tool failure goes back to the model
                        text, is_err = f"Tool error: {e}", True
                    on_event("tool_result", {"name": c.name, "text": text, "is_error": is_err})
                    results.append({"type": "tool_result", "tool_use_id": c.id,
                                    "content": text, "is_error": is_err})

                over = None
                if stats.tool_calls >= MAX_TOOL_CALLS:
                    over = f"Tool-call budget ({MAX_TOOL_CALLS}) used up."
                elif stats.dollars >= MAX_DOLLARS:
                    over = f"Spend budget (${MAX_DOLLARS:.2f}) used up."
                if over:
                    on_event("budget", {"text": over})
                    results.append({"type": "text", "text": f"{over} Stop investigating and conclude."})
                messages.append({"role": "user", "content": results})
                if over:
                    # one more turn to let it wrap up without tools
                    response = await client.messages.create(
                        model=MODEL, max_tokens=8000, system=SYSTEM, tools=tools,
                        tool_choice={"type": "none"}, messages=messages,
                        output_config={"effort": EFFORT}, cache_control={"type": "ephemeral"})
                    stats.add_usage(response.usage, MODEL)
                    messages.append({"role": "assistant", "content": response.content})
                    break

            messages.append({"role": "user", "content": FINAL_PROMPT})
            final = await client.messages.parse(
                model=MODEL, max_tokens=16000, system=SYSTEM, tools=tools,
                tool_choice={"type": "none"}, messages=messages,
                output_config={"effort": EFFORT}, output_format=Diagnosis,
                cache_control={"type": "ephemeral"},
            )
            stats.add_usage(final.usage, MODEL)
            diagnosis = final.parsed_output
            if diagnosis.confidence < CONFIDENCE_THRESHOLD:
                diagnosis.escalate = True
                diagnosis.recommended_action = "escalate"

    _save(alert, diagnosis, stats)
    on_event("done", {"diagnosis": diagnosis.model_dump(), "dollars": stats.dollars})
    return diagnosis, stats


def _save(alert: str, d: Diagnosis, s: RunStats) -> Path:
    RUNS.mkdir(exist_ok=True)
    path = RUNS / f"{time.strftime('%Y%m%d-%H%M%S')}.json"
    path.write_text(json.dumps({
        "alert": alert, "model": MODEL, "effort": EFFORT, "diagnosis": d.model_dump(),
        "stats": {**s.__dict__, "seconds": s.seconds},
    }, indent=2))
    return path
