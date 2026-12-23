"""One chat client over a pool of free models, so free-tier limits don't stop an investigation.

Each free model has its own quota. The pool is tried in order:
- daily quota used up (429 mentioning a per-day limit): the model is skipped until tomorrow
  (remembered in data/quota.json);
- per-minute limit (other 429s): wait and retry the same model a couple of times;
- outage (5xx, timeouts, connection errors): retry once, then move to the next model;
- a 400 about Gemini thought signatures after switching models: drop the signatures and retry.

Configure with FW_PROVIDER (first choice) and FW_MODELS (comma list of provider:model to try,
in order). The local Ollama model is always the last resort when it is installed.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from dataclasses import dataclass

import httpx
import openai
from openai import AsyncOpenAI

import firstwatch.config  # noqa: F401  (loads .env)
from firstwatch.config import ROOT

ENDPOINTS = {
    "gemini": ("https://generativelanguage.googleapis.com/v1beta/openai/", "GEMINI_API_KEY"),
    "groq": ("https://api.groq.com/openai/v1", "GROQ_API_KEY"),
    "openrouter": ("https://openrouter.ai/api/v1", "OPENROUTER_API_KEY"),
    "ollama": ("http://localhost:11434/v1", None),
}

# free-tier models worth using, best first; each has its own quota
DEFAULT_POOL = {
    "gemini": ["gemini-3-flash-preview", "gemini-3.1-flash-lite", "gemini-3.1-flash-lite-preview",
               "gemini-flash-lite-latest", "gemini-3.5-flash-lite"],
    "groq": ["qwen/qwen3-32b", "llama-3.3-70b-versatile"],
    "openrouter": ["qwen/qwen3-coder:free"],
    "ollama": ["firstwatch-qwen3"],
}

QUOTA_FILE = ROOT / "data" / "quota.json"


@dataclass(frozen=True)
class Model:
    provider: str
    name: str

    def __str__(self) -> str:
        return f"{self.provider}/{self.name}"


def _ollama_up() -> bool:
    try:
        return httpx.get("http://localhost:11434/api/tags", timeout=2).status_code == 200
    except httpx.HTTPError:
        return False


def pool() -> list[Model]:
    if os.environ.get("FW_MODELS"):
        out = []
        for item in os.environ["FW_MODELS"].split(","):
            prov, _, name = item.strip().partition(":")
            out.append(Model(prov, name))
        return out
    first = os.environ.get("FW_PROVIDER", "ollama")
    out: list[Model] = []
    order = [first] + [p for p in ("gemini", "groq", "openrouter") if p != first]
    for prov in order:
        base, key = ENDPOINTS[prov]
        if prov != "ollama" and not os.environ.get(key or ""):
            continue
        models = [os.environ["FW_MODEL"]] if prov == first and os.environ.get("FW_MODEL") else DEFAULT_POOL[prov]
        out += [Model(prov, m) for m in models]
    if not any(m.provider == "ollama" for m in out) and _ollama_up():
        out.append(Model("ollama", DEFAULT_POOL["ollama"][0]))
    return out


def _today() -> str:
    return time.strftime("%Y-%m-%d")


def _exhausted() -> dict:
    try:
        d = json.loads(QUOTA_FILE.read_text())
        return {k: v for k, v in d.items() if v == _today()}
    except (OSError, ValueError):
        return {}


def _mark_exhausted(m: Model) -> None:
    d = _exhausted()
    d[str(m)] = _today()
    QUOTA_FILE.parent.mkdir(exist_ok=True)
    QUOTA_FILE.write_text(json.dumps(d, indent=2))


def _strip_signatures(messages: list[dict]) -> None:
    for msg in messages:
        for tc in msg.get("tool_calls") or []:
            tc.pop("extra_content", None)


class NoModelAvailable(RuntimeError):
    pass


class LLM:
    """chat(**kwargs) -> (response, model). Remembers the model that last worked for this run."""

    def __init__(self) -> None:
        self.models = pool()
        self._clients: dict[str, AsyncOpenAI] = {}
        self.used: list[str] = []
        self._current: Model | None = None
        if not self.models:
            raise NoModelAvailable("No model configured: add GEMINI_API_KEY (or GROQ_API_KEY) to .env, "
                                   "or install the local model with infra/ollama/setup.sh.")

    def _client(self, m: Model) -> AsyncOpenAI:
        if m.provider not in self._clients:
            base, key = ENDPOINTS[m.provider]
            self._clients[m.provider] = AsyncOpenAI(
                base_url=base, api_key=os.environ.get(key, "") if key else "ollama",
                timeout=600 if m.provider == "ollama" else 150, max_retries=0)
        return self._clients[m.provider]

    @property
    def label(self) -> str:
        return str(self._current or self.models[0])

    def _candidates(self) -> list[Model]:
        gone = _exhausted()
        ms = [m for m in self.models if str(m) not in gone]
        if self._current in ms:  # stick with what worked, to keep one model per conversation
            ms.remove(self._current)
            ms.insert(0, self._current)
        return ms

    async def chat(self, **kwargs):
        errors = []
        for m in self._candidates():
            stripped = False
            for attempt in range(3):
                try:
                    resp = await self._client(m).chat.completions.create(model=m.name, **kwargs)
                    if not resp.choices:
                        raise openai.APIError("empty response", request=None, body=None)
                    if self._current != m:
                        self.used.append(str(m))
                    self._current = m
                    return resp, m
                except openai.RateLimitError as e:
                    text = str(getattr(e, "body", "")) + str(e)
                    per_minute = "PerMinute" in text or "per minute" in text.lower() or "rate limit" in text.lower()
                    if per_minute and attempt < 2:
                        await asyncio.sleep(20 * (attempt + 1))  # short-term limit: wait it out
                        continue
                    if not per_minute:
                        _mark_exhausted(m)  # daily quota: skip this model until tomorrow
                    errors.append(f"{m}: {'rate limited' if per_minute else 'daily quota used up'}")
                    break
                except openai.BadRequestError as e:
                    if "thought_signature" in str(e) and not stripped:
                        _strip_signatures(kwargs.get("messages", []))
                        stripped = True
                        continue
                    if "response_format" in kwargs and attempt == 0:
                        kwargs = {k: v for k, v in kwargs.items() if k != "response_format"}
                        continue
                    errors.append(f"{m}: {str(e)[:160]}")
                    break
                except (openai.APIConnectionError, openai.APITimeoutError, openai.InternalServerError,
                        openai.NotFoundError, openai.APIError) as e:
                    errors.append(f"{m}: {type(e).__name__}")
                    if attempt >= 1 or isinstance(e, openai.NotFoundError):
                        break
                    await asyncio.sleep(3)
        raise NoModelAvailable("Every model in the free pool failed: " + "; ".join(errors[-6:]))
