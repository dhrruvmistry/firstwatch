"""The investigating agent: an LLM + FirstWatch MCP tools, run as an explicit loop.

Steps: triage -> investigate -> hypothesise -> decide. The loop is ours (not a framework's)
so every tool call can be logged as evidence and tool-call / token caps enforced.

The model is reached through any OpenAI-compatible chat endpoint, so it runs for free:
by default a local Ollama model, or a free hosted tier (Gemini, Groq, OpenRouter).
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client
from openai import AsyncOpenAI
from pydantic import ValidationError

import firstwatch.config  # noqa: F401  (loads .env before the settings below are read)
from firstwatch.agent.models import Diagnosis

ROOT = Path(__file__).resolve().parents[3]
RUNS = ROOT / "runs"

# Free providers, all OpenAI-compatible. Pick with FW_PROVIDER; override with FW_BASE_URL/FW_MODEL.
PROVIDERS = {
    # local, no key, no limits; model created by infra/ollama/setup.sh (qwen3:8b, 16k context)
    "ollama": ("http://localhost:11434/v1", "firstwatch-qwen3", None),
    # free tier of Google AI Studio (key from aistudio.google.com, no card)
    "gemini": ("https://generativelanguage.googleapis.com/v1beta/openai/", "gemini-3-flash-preview", "GEMINI_API_KEY"),
    # free tier of Groq (key from console.groq.com, no card)
    "groq": ("https://api.groq.com/openai/v1", "qwen/qwen3-32b", "GROQ_API_KEY"),
    # OpenRouter ":free" models
    "openrouter": ("https://openrouter.ai/api/v1", "qwen/qwen3-coder:free", "OPENROUTER_API_KEY"),
}
PROVIDER = os.environ.get("FW_PROVIDER", "ollama")
_base, _model, _key_env = PROVIDERS[PROVIDER]
BASE_URL = os.environ.get("FW_BASE_URL", _base)
MODEL = os.environ.get("FW_MODEL", _model)
API_KEY = os.environ.get(_key_env, "") if _key_env else "ollama"

MAX_TOOL_CALLS = int(os.environ.get("FW_MAX_TOOL_CALLS", "25"))
MAX_TOKENS_TOTAL = int(os.environ.get("FW_MAX_TOKENS", "400000"))
CONFIDENCE_THRESHOLD = float(os.environ.get("FW_CONFIDENCE_THRESHOLD", "0.7"))
TEMPERATURE = float(os.environ.get("FW_TEMPERATURE", "0.2"))

SYSTEM = """You are FirstWatch, an on-call site reliability engineer for the Astronomy Shop, \
an online store made of microservices (frontend, checkout, payment, cart, shipping, currency, \
product-catalog, recommendation, ad, quote, email, ...) running in Docker.

An alert has fired. Find what broke, why, and which change caused it. You have read-only \
tools over metrics (Prometheus span metrics), traces (Jaeger), logs (OpenSearch), the shop's \
git history and code, running container state and container environment variables.

Method:
1. Triage: call service_health to see which services are unhealthy and how badly. Also call \
list_containers: a service that is not running sends no metrics at all, so it will not show \
up as unhealthy in service_health.
2. Investigate, following the failure to its source: error traces show where requests die \
(a frontend error is often a symptom of a deeper service); logs give the error text; \
error_timeline shows when it started; then check what changed around that time: commits \
(list_commits, get_diff), config (get_service_config) and container state (list_containers).
3. Hypothesise: keep several candidate causes and actively look for evidence that would \
rule each one out. A recent commit is not guilty just because it is recent: check that it \
touches the failing service and code path, and that its timing matches the error onset.
4. Stop investigating when the evidence points to one cause and the alternatives are ruled \
out, or when more tool calls would not change your conclusion.

Be efficient: prefer the summarising tools and do not repeat calls. When you are done, reply \
with a short plain-text summary of your conclusion (no tool call). If the evidence is \
insufficient, say so plainly instead of guessing."""

FINAL_PROMPT = """Now write the final diagnosis as ONE JSON object, nothing else (no prose, \
no code fence). Base every claim on what the tools returned. List every hypothesis you \
considered, including ruled-out ones. Set confidence honestly; if it is below {th}, set \
"escalate": true and "recommended_action": "escalate".

The JSON must match this JSON Schema:
{schema}"""


@dataclass
class RunStats:
    tool_calls: int = 0
    llm_calls: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    started: float = field(default_factory=time.time)

    def add_usage(self, usage) -> None:
        self.llm_calls += 1
        if usage:
            self.input_tokens += usage.prompt_tokens or 0
            self.output_tokens += usage.completion_tokens or 0

    @property
    def seconds(self) -> float:
        return time.time() - self.started

    @property
    def dollars(self) -> float:
        return 0.0  # free providers only


Event = Callable[[str, dict], None]


def _noop(kind: str, data: dict) -> None:
    pass


def _tool_text(result) -> str:
    parts = [getattr(c, "text", "") for c in result.content]
    return "\n".join(p for p in parts if p) or "(empty result)"


_THINK = re.compile(r"<think>.*?</think>", re.S)


def _clean(text: str | None) -> str:
    return _THINK.sub("", text or "").strip()


def _extract_json(text: str) -> str:
    text = _clean(text)
    m = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    if m:
        return m.group(1)
    start, end = text.find("{"), text.rfind("}")
    return text[start:end + 1] if start != -1 and end > start else text


def _assistant_msg(msg) -> dict:
    d: dict = {"role": "assistant", "content": msg.content or ""}
    if msg.tool_calls:
        # keep provider extras: Gemini 3 rejects the next turn unless each call's
        # extra_content.google.thought_signature is sent back unchanged
        d["tool_calls"] = [tc.model_dump(exclude_none=True) for tc in msg.tool_calls]
        for tc in d["tool_calls"]:
            tc["function"]["arguments"] = tc["function"].get("arguments") or "{}"
    return d


async def investigate(alert: str, on_event: Event = _noop) -> tuple[Diagnosis, RunStats]:
    if PROVIDER != "ollama" and not API_KEY:
        raise RuntimeError(f"FW_PROVIDER={PROVIDER} needs {_key_env}: add {_key_env}=... to {ROOT / '.env'} (free key, see README).")
    # free tiers rate-limit (429): the client retries with exponential backoff
    client = AsyncOpenAI(base_url=BASE_URL, api_key=API_KEY, timeout=600, max_retries=8)
    stats = RunStats()
    events: list[dict] = []
    forward = on_event

    def on_event(kind: str, data: dict) -> None:  # record every step for replay, then forward
        events.append({"t": round(time.time() - stats.started, 2), "kind": kind, **data})
        forward(kind, data)

    params = StdioServerParameters(command=sys.executable,
                                   args=["-m", "firstwatch.mcp_server.server"], cwd=str(ROOT))

    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as mcp:
            await mcp.initialize()
            listed = await mcp.list_tools()
            tools = [{"type": "function", "function": {
                        "name": t.name, "description": t.description or "", "parameters": t.input_schema}}
                     for t in sorted(listed.tools, key=lambda t: t.name)]
            tool_names = {t["function"]["name"] for t in tools}

            messages: list[dict] = [{"role": "system", "content": SYSTEM},
                                    {"role": "user", "content": f"ALERT: {alert}\n\nInvestigate."}]
            on_event("start", {"alert": alert, "model": f"{PROVIDER}/{MODEL}"})
            seen_calls: set[str] = set()

            while True:
                response = await client.chat.completions.create(
                    model=MODEL, messages=messages, tools=tools, temperature=TEMPERATURE)
                stats.add_usage(response.usage)
                msg = response.choices[0].message
                messages.append(_assistant_msg(msg))
                if _clean(msg.content):
                    on_event("thought", {"text": _clean(msg.content)})
                if not msg.tool_calls:
                    break

                for tc in msg.tool_calls:
                    stats.tool_calls += 1
                    name = tc.function.name
                    try:
                        args = json.loads(tc.function.arguments or "{}") or {}
                    except json.JSONDecodeError:
                        args = {}
                    on_event("tool_call", {"name": name, "input": args})
                    key = f"{name}:{json.dumps(args, sort_keys=True)}"
                    if name not in tool_names:
                        text, is_err = f"Unknown tool {name}. Available: {', '.join(sorted(tool_names))}", True
                    elif key in seen_calls:
                        text, is_err = "You already made this exact call; its result is above. Do something else.", True
                    else:
                        seen_calls.add(key)
                        try:
                            res = await mcp.call_tool(name, args)
                            text, is_err = _tool_text(res), bool(res.is_error)
                        except Exception as e:  # tool failure goes back to the model
                            text, is_err = f"Tool error: {e}", True
                    on_event("tool_result", {"name": name, "text": text, "is_error": is_err})
                    messages.append({"role": "tool", "tool_call_id": tc.id,
                                     "content": ("ERROR: " if is_err else "") + text})

                over = None
                if stats.tool_calls >= MAX_TOOL_CALLS:
                    over = f"Tool-call budget ({MAX_TOOL_CALLS}) used up."
                elif stats.input_tokens + stats.output_tokens >= MAX_TOKENS_TOTAL:
                    over = f"Token budget ({MAX_TOKENS_TOTAL}) used up."
                if over:
                    on_event("budget", {"text": over})
                    messages.append({"role": "user", "content": f"{over} Stop investigating and conclude."})
                    response = await client.chat.completions.create(
                        model=MODEL, messages=messages, temperature=TEMPERATURE)
                    stats.add_usage(response.usage)
                    messages.append({"role": "assistant", "content": _clean(response.choices[0].message.content)})
                    break

            diagnosis = await _final_diagnosis(client, messages, stats)
            if diagnosis.confidence < CONFIDENCE_THRESHOLD:
                diagnosis.escalate = True
                diagnosis.recommended_action = "escalate"

    run_id = time.strftime("%Y%m%d-%H%M%S")
    on_event("done", {"diagnosis": diagnosis.model_dump(), "run_id": run_id,
                      "stats": {**stats.__dict__, "seconds": stats.seconds}})
    _save(run_id, alert, diagnosis, stats, messages, events)
    return diagnosis, stats


async def _final_diagnosis(client: AsyncOpenAI, messages: list[dict], stats: RunStats) -> Diagnosis:
    """Ask for the Diagnosis as JSON, validate with pydantic, retry with the error up to 3 times."""
    schema = json.dumps(Diagnosis.model_json_schema())
    messages.append({"role": "user", "content": FINAL_PROMPT.format(th=CONFIDENCE_THRESHOLD, schema=schema)})
    last_err = ""
    for _ in range(3):
        response = await client.chat.completions.create(
            model=MODEL, messages=messages, temperature=0.0,
            response_format={"type": "json_object"})
        stats.add_usage(response.usage)
        raw = response.choices[0].message.content or ""
        try:
            return Diagnosis.model_validate_json(_extract_json(raw))
        except (ValidationError, ValueError) as e:
            last_err = str(e)[:2000]
            messages.append({"role": "assistant", "content": raw})
            messages.append({"role": "user", "content": f"That JSON is invalid:\n{last_err}\nReply with corrected JSON only."})
    raise RuntimeError(f"Model did not produce a valid diagnosis: {last_err}")


def _save(run_id: str, alert: str, d: Diagnosis, s: RunStats, messages: list[dict],
          events: list[dict]) -> Path:
    RUNS.mkdir(exist_ok=True)
    path = RUNS / f"{run_id}.json"
    path.write_text(json.dumps({
        "id": run_id, "alert": alert, "provider": PROVIDER, "model": MODEL,
        "started_at": s.started, "diagnosis": d.model_dump(),
        "stats": {**s.__dict__, "seconds": s.seconds}, "events": events, "transcript": messages,
    }, indent=2, default=str))
    return path
