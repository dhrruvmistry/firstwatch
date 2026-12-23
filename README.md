# FirstWatch

**An AI on-call engineer.** When a live system breaks, FirstWatch works out what broke, why, and which
change caused it. It then writes a fix, proves it in a sandbox, and waits for a human to approve it.

It is built and tested on the [OpenTelemetry Astronomy Shop](https://github.com/open-telemetry/opentelemetry-demo),
a 16-service online store with real metrics, traces and logs. **Everything runs for free:** free-tier Gemini
models, with a local Ollama model as the fallback, and no paid services.

<!-- results:start -->
Results are on the dashboard's Results page, and in `runs/eval-*.json` after `firstwatch eval`.
<!-- results:end -->

## One incident, start to finish

1. **Break.** A hidden script injects a fault, for example a payment commit that reads the card expiry year wrong.
   The right answer is written where the agent's tools cannot read it.
2. **Detect.** Storefront errors climb past 5% and an alert starts FirstWatch.
3. **Investigate.** It follows the evidence: metrics (which services fail), traces (where requests die), logs
   (the error text), commits and config (what changed, and when), containers (what is down or out of memory),
   and the database (slow queries).
4. **Decide.** It lists hypotheses, rules out the ones the evidence contradicts, and names the root cause, the
   culprit commit and a confidence. Below 70% confidence it hands its evidence to a human instead of guessing.
5. **Fix.** It writes a patch and a regression test, and runs both in a sandbox: the service's own image, with
   no network. The test must fail on the broken code and pass on the patched code. It gets three tries, then
   falls back to rolling back the culprit commit. Config fixes are checked by probing the new address;
   crashes get a restart.
6. **Hand over.** The change goes on a branch with a pull-request description: cause, evidence and test
   results. Nothing in the shop changes until you click **Approve and deploy**.
7. **Confirm.** After deploying, it watches error rates until they are back to normal, then writes a short
   incident report.

## What it handles

| Failure | Scenarios | What FirstWatch proposes |
|---|---|---|
| Bug in a recent commit | 10 | Code fix with a regression test, or rollback |
| Wrong config or environment variable | 19 | Config fix, verified by probing the address |
| Slow database query | 2 | Roll back the migration (or fix the query) |
| Memory leak | 4 | Code fix, then restart |
| Crashed or unreachable service | 15 | Restart |

There are 50 scenarios in all. Nine are **hard**: decoy commits land just before the real fault, to punish
"blame the latest commit" reasoning.

## Architecture

```mermaid
flowchart LR
  subgraph Shop["Astronomy Shop (Docker)"]
    S[16 services] --> OTel[OTel Collector]
    OTel --> P[(Prometheus)]
    OTel --> J[(Jaeger)]
    OTel --> O[(OpenSearch)]
    DB[(Postgres)]
  end
  INJ[Fault injector] -- commits / deploys / stops --> S
  INJ -- hidden answers --> A[(data/answers.db)]
  MCP[MCP tool server<br/>15 read-only tools] --> P & J & O & DB
  MCP --> G[shop git repo] & D[docker]
  AG[Investigator agent] <--> MCP
  AG --> FX[Fixer agent] --> SB[Sandbox containers]
  FX --> BR[fix branch + PR text]
  UI[Dashboard] --> AG & FX
  UI -- Approve --> DEP[deploy + confirm + report]
  SC[Scorer + baseline] --> A
  LLM[Free model pool<br/>Gemini free tier, Ollama] <--> AG & FX
```

| Part | Where | What it does |
|---|---|---|
| Fault injector | `src/firstwatch/injector/` | Applies a scenario (commit, `.env` change, container stop, SQL migration) and stores the hidden answer |
| Scenario library | `scenarios/` | 50 YAML scenarios; `scenarios/generate.py` builds them |
| MCP tools | `src/firstwatch/mcp_server/` | Read-only tools that return compact summaries: `service_health`, `find_error_traces`, `search_logs`, `list_commits`, `get_diff`, `get_service_config`, `list_containers`, `db_slow_queries` and more |
| Investigator | `src/firstwatch/agent/` | An explicit triage → investigate → hypothesise → decide loop with tool and token caps; outputs a structured `Diagnosis` |
| Fixer and sandbox | `src/firstwatch/fixer/` | Patch + regression test in the service's own image (no network), up to 3 tries; PR branch; approve → deploy → confirm → report |
| Free model pool | `src/firstwatch/llm.py` | Rotates across free models on quota limits or outages; local model as the last resort |
| Scorer and baseline | `src/firstwatch/scorer.py`, `baseline.py` | Marks each run against the hidden answer; a rule-based on-call heuristic for comparison |
| Dashboard | `src/firstwatch/dashboard/` | Live investigation, service map, evidence, approve button, results; also exports a static replay site |

**Built for this project:** everything above. **Already existed:** the shop, its monitoring stack
(OpenTelemetry, Prometheus, Jaeger, OpenSearch) and the language models.

## Run it

Requirements: Docker (OrbStack or Docker Desktop), [uv](https://docs.astral.sh/uv/), 16 GB of RAM, and a free
[Gemini API key](https://aistudio.google.com/apikey) (or [Ollama](https://ollama.com) for fully offline use).

```bash
git clone https://github.com/open-telemetry/opentelemetry-demo shop
(cd shop && git init -q && git add -A && git commit -qm "Initial import")   # the shop is its own repo
uv sync
printf 'FW_PROVIDER=gemini\nGEMINI_API_KEY=your-free-key\n' > .env       # git-ignored
uv run firstwatch check          # which free models answer and can call tools
infra/shop.sh up                 # start the shop and its monitoring
uv run firstwatch dashboard      # http://localhost:8000: Break the shop, then Investigate now
```

Other commands:

```bash
uv run firstwatch validate        # check every scenario produces a visible symptom (no AI)
uv run firstwatch eval            # inject, investigate, fix and score every scenario, with the baseline
uv run firstwatch eval --match payment --skip-done   # a subset, resuming where a run stopped
uv run firstwatch export          # static replay site in site/ (for GitHub Pages)
```

Optional: `infra/ollama/setup.sh` installs the local fallback model (Qwen3 8B, about 5 GB).

## Design notes

- **The agent never sees the answer.** Ground truth lives in `data/answers.db`, and no tool can read
  `data/` or `scenarios/`.
- **Summaries, not dumps.** Tools aggregate (top-N, grouped log lines, the deepest failing span per trace),
  so a free model with a small context can reason over them.
- **Tests prove the fix.** A patch only counts if its test fails before the change and passes after it, in
  a container built from the same image as production.
- **Human in the loop.** Fixes are proposals on a branch. Deploying needs an explicit approval, and the
  outcome is checked against live metrics.
- **Free by design.** Each free-tier model has its own quota, so the pool rotates between models and
  remembers which are used up until the next day.

## Limits

- It is built for this one shop. Pointing it at another system means new tools and sandboxes.
- Code fixes are sandboxed for the payment service (Node.js); other services fall back to rollback.
- Free-tier rate limits make a full 50-scenario evaluation take a few hours.
