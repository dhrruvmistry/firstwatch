# FirstWatch

An AI on-call engineer for a running online shop. When something breaks, FirstWatch works out
what broke, why, and which change caused it, then proposes a tested fix for a human to approve.

It is built and tested on the [OpenTelemetry Astronomy Shop](https://github.com/open-telemetry/opentelemetry-demo)
(microservices + Prometheus, Jaeger and OpenSearch). The shop, the monitoring stack and the language
model already exist. FirstWatch adds the fault injector, the MCP investigation tools, the agent and the scorer.

**Everything is free:** the model runs locally with [Ollama](https://ollama.com) by default, or on
a free hosted tier (Gemini, Groq, OpenRouter) through the same OpenAI-compatible client.

## Status

Milestone 1, in progress: diagnose three failures from the command line (no dashboard or automatic fixes yet).

| Scenario | Failure | Expected action |
|---|---|---|
| `m1-payment-expiry-year` | bad commit: payment reads card expiry year as 2 digits | code fix or rollback |
| `m1-cart-valkey-addr` | bad config: cart points at a non-existent Valkey host | config fix |
| `m1-shipping-down` | crashed service: shipping container stopped | restart |

## How it works

```
firstwatch break <scenario>   fault injector: commits/deploys a fault into ./shop, stores the answer in data/answers.db
firstwatch investigate        agent: LLM + MCP tools (metrics, traces, logs, commits, code, containers) -> Diagnosis
firstwatch eval               scorer: reset -> break -> wait -> investigate -> score vs answer -> reset
```

- `src/firstwatch/injector/`: applies scenarios from `scenarios/*.yaml`. The answer is written where the agent's tools can't read it.
- `src/firstwatch/mcp_server/`: read-only MCP tools that return compact summaries, not raw dumps, so a small local model can cope.
- `src/firstwatch/agent/`: an explicit triage → investigate → hypothesise → decide loop with tool-call and token caps. The output is a structured `Diagnosis` with hypotheses, evidence and confidence, and it escalates to a human when confidence is below 0.7.
- `src/firstwatch/scorer.py`: correct = right root-cause service + right culprit commit (or none) + acceptable action.

## Setup (all free)

Requirements: Docker (OrbStack or Docker Desktop), [uv](https://docs.astral.sh/uv/), [Ollama](https://ollama.com), at least 16 GB RAM.

```bash
git clone https://github.com/open-telemetry/opentelemetry-demo shop   # the shop under test
(cd shop && git init -q 2>/dev/null; git add -A && git commit -qm "Initial import")  # if not already a repo
uv sync
# model: add a free key to .env (see below), or run infra/ollama/setup.sh for the offline local model
uv run firstwatch check      # confirms the model works
infra/shop.sh up             # starts the shop + monitoring (first build takes a while)
uv run firstwatch eval       # runs and scores all scenarios
```

### Choosing the model

Settings live in a git-ignored `.env` file in the project root, for example:

```bash
FW_PROVIDER=gemini
GEMINI_API_KEY=your-free-key
```

`uv run firstwatch check` confirms the key works and that the model can call tools.

| `FW_PROVIDER` | Default model | Key (free, no card) |
|---|---|---|
| `ollama` (default) | `firstwatch-qwen3` | none, runs locally |
| `gemini` | `gemini-3-flash-preview` | `GEMINI_API_KEY` from aistudio.google.com |
| `groq` | `qwen/qwen3-32b` | `GROQ_API_KEY` from console.groq.com |
| `openrouter` | `qwen/qwen3-coder:free` | `OPENROUTER_API_KEY` from openrouter.ai |

Override with `FW_MODEL` / `FW_BASE_URL`. Free hosted tiers have rate limits, and their providers may use the
requests to improve their models. The shop's data is synthetic, so that is fine here.

Other knobs: `FW_MAX_TOOL_CALLS` (25), `FW_MAX_TOKENS` (400000), `FW_CONFIDENCE_THRESHOLD` (0.7), `FW_TEMPERATURE` (0.2).
