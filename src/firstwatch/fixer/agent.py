"""The fixer: turns a diagnosis into a tested change, waits for a human, then confirms recovery.

propose(run_id)  diagnosis -> plan -> (LLM writes patch + regression test -> sandbox, up to 3 tries)
                 -> a branch in the shop repo with one commit (the "pull request")
approve(run_id)  merge the branch, deploy, watch errors return to normal, write an incident report
reject(run_id)   drop the branch

Nothing touches the running shop until approve() is called.
"""

from __future__ import annotations

import asyncio
import json
import math
import os
import re
import shutil
import subprocess
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Callable

import httpx
from firstwatch.llm import LLM

from firstwatch.agent import investigator as inv
from firstwatch.config import ROOT
from firstwatch.fixer import sandbox
from firstwatch.injector import core as injector
from firstwatch.mcp_server import server as tools

SHOP = ROOT / "shop"
RUNS = ROOT / "runs"
WORKTREES = ROOT / "data" / "worktrees"
MAX_ATTEMPTS = 3
FIXER_ID = "FirstWatch <firstwatch@localhost>"

Event = Callable[[str, dict], None]


def _noop(kind: str, data: dict) -> None:
    pass


@dataclass
class Attempt:
    explanation: str
    edits: list[dict]
    test_code: str = ""
    before: str = ""          # test output on the current (broken) code
    after: str = ""           # test output on the patched code
    reproduces: bool = False  # test failed before the patch
    fixes: bool = False       # test passed after the patch
    error: str = ""

    @property
    def ok(self) -> bool:
        return self.reproduces and self.fixes and not self.error


@dataclass
class Fix:
    run_id: str
    plan: str                  # code_fix | config_fix | rollback | restart | escalate
    service: str
    status: str = "proposing"  # proposing, proposed, failed, approved, deploying, confirming, recovered, not_recovered, rejected
    summary: str = ""
    attempts: list[dict] = field(default_factory=list)
    branch: str = ""
    commit: str = ""
    diff: str = ""
    pr: str = ""               # pull request description (markdown)
    deploy: list[str] = field(default_factory=list)
    confirm: dict = field(default_factory=dict)
    report: str = ""
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)

    def save(self) -> None:
        self.updated_at = time.time()
        (RUNS / f"{self.run_id}.fix.json").write_text(json.dumps(asdict(self), indent=2, default=str))

    @classmethod
    def load(cls, run_id: str) -> "Fix | None":
        p = RUNS / f"{run_id}.fix.json"
        return cls(**json.loads(p.read_text())) if p.is_file() else None


def _git(*args: str, cwd: Path = SHOP) -> str:
    r = subprocess.run(["git", *args], cwd=cwd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)}: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout.strip()


def _run_record(run_id: str) -> dict:
    return json.loads((RUNS / f"{run_id}.json").read_text())


def _norm(s: str) -> str:
    return re.sub(r"(-?service)$", "", re.sub(r"[\s_]+", "-", (s or "").lower().strip()))


# ---------------- planning ----------------

def _plan(diag: dict) -> tuple[str, str]:
    svc = _norm(diag["root_cause_service"])
    action = diag["recommended_action"]
    if diag.get("escalate") or action == "escalate":
        return "escalate", svc
    if action == "restart" or (diag["category"] == "crashed_service" and action != "config_fix"):
        return "restart", svc
    if action == "config_fix" or diag["category"] == "bad_config":
        return "config_fix", svc
    if action == "query_or_index" or diag["category"] == "slow_query":
        # database migrations are rolled back (revert the commit, run its down migration)
        return ("rollback", svc) if diag.get("culprit_commit") else ("escalate", svc)
    if sandbox.has_sandbox(svc):
        return "code_fix", svc
    return ("rollback", svc) if diag.get("culprit_commit") else ("escalate", svc)


# ---------------- the patch-writing loop ----------------

FIXER_SYSTEM = """You are FirstWatch's fixer. An investigation has diagnosed an incident in the \
Astronomy Shop. Write the smallest correct change that fixes the root cause.

Tools: read_file, search_code, list_commits and get_diff to look at the code; propose_fix to \
submit a change. propose_fix applies your edits (exact find/replace, each `find` must occur \
exactly once in the file as it is now) and checks them in a sandbox. You get {max} attempts.

{kind}

Rules: fix the cause, not the symptom; do not delete features or add unrelated changes; keep \
the existing style. When propose_fix reports success, reply with one sentence describing the \
change and stop."""

KIND_CODE = """This is a code fix in the {service} service ({language}). Each propose_fix must \
include test_code: a regression test that FAILS on the current broken code and PASSES on your \
patched code. {hint} The test runs in the service's own container image with your patched \
files; the files are in the same directory as the test."""

KIND_CONFIG = """This is a configuration fix. The shop's settings are in the `.env` file at the \
repository root (values like HOST:${PORT} are expanded from other keys). The sandbox probes every \
address your edit changes from inside the shop's network: the new address must be reachable. \
Compare with git history (list_commits, get_diff) to find the last known-good value. No \
test_code is needed."""

PROPOSE_TOOL = {"type": "function", "function": {
    "name": "propose_fix",
    "description": "Apply exact find/replace edits to files in the shop repository (in a sandbox, not "
                   "production) and verify them. Returns whether the change reproduces and fixes the bug.",
    "parameters": {"type": "object", "required": ["explanation", "edits"], "properties": {
        "explanation": {"type": "string", "description": "One or two sentences: what the change does and why."},
        "edits": {"type": "array", "items": {"type": "object", "required": ["file", "find", "replace"], "properties": {
            "file": {"type": "string", "description": "Path relative to the repo root, e.g. src/payment/charge.js"},
            "find": {"type": "string", "description": "Exact text currently in the file (must occur once)."},
            "replace": {"type": "string"}}}},
        "test_code": {"type": "string", "description": "Full source of the regression test (code fixes only)."},
    }}}}

READ_TOOLS = ["read_file", "search_code", "list_commits", "get_diff"]


def _read_tool_specs() -> list[dict]:
    specs = {
        "read_file": ("Read lines of a file in the shop repository.",
                      {"path": {"type": "string"}, "start_line": {"type": "integer"}, "end_line": {"type": "integer"}}, ["path"]),
        "search_code": ("Grep the shop repository for a regex.",
                        {"pattern": {"type": "string"}, "path": {"type": "string"}}, ["pattern"]),
        "list_commits": ("Recent commits, newest first, with files changed.",
                         {"since_minutes": {"type": "integer"}, "path": {"type": "string"}}, []),
        "get_diff": ("Full diff of one commit.", {"sha": {"type": "string"}}, ["sha"]),
    }
    return [{"type": "function", "function": {"name": n, "description": d,
             "parameters": {"type": "object", "properties": p, "required": r}}} for n, (d, p, r) in specs.items()]


def _apply(edits: list[dict]) -> dict[str, str]:
    """Apply edits to copies of the current files; returns {path: new content}."""
    out: dict[str, str] = {}
    for e in edits:
        path = tools._safe_path(e["file"])
        rel = str(path.relative_to(SHOP))
        text = out.get(rel, path.read_text() if path.is_file() else "")
        n = text.count(e["find"])
        if n != 1:
            raise ValueError(f"{rel}: `find` text occurs {n} times, it must occur exactly once. Read the file again.")
        out[rel] = text.replace(e["find"], e["replace"])
    return out


def _verify(plan: str, service: str, attempt: Attempt) -> Attempt:
    try:
        patched = _apply(attempt.edits)
    except (ValueError, OSError) as e:
        attempt.error = str(e)
        return attempt
    if plan == "code_fix":
        if not attempt.test_code.strip():
            attempt.error = "test_code is required for a code fix."
            return attempt
        sb = sandbox.SANDBOXES[service]
        foreign = [p for p in patched if not p.startswith(sb.src_dir + "/")]
        if foreign:
            attempt.error = f"Only files under {sb.src_dir}/ can be changed for this fix, not {foreign}."
            return attempt
        before = sandbox.run_code_test(service, sandbox.service_files(service), attempt.test_code)
        after = sandbox.run_code_test(service, sandbox.service_files(service, patched), attempt.test_code)
        attempt.before, attempt.after = before.output, after.output
        attempt.reproduces, attempt.fixes = not before.passed, after.passed
    else:  # config_fix
        if ".env" not in patched:
            attempt.error = "A config fix must edit .env."
            return attempt
        checks = sandbox.check_env_patch((SHOP / ".env").read_text(), patched[".env"])
        if not checks:
            attempt.error = "The edit does not change any host:port address, so there is nothing to verify."
            return attempt
        attempt.before = "\n".join(f"{k}: {b.output}" for k, b, _ in checks)
        attempt.after = "\n".join(f"{k}: {a.output}" for k, _, a in checks)
        attempt.reproduces = all(not b.passed for _, b, _ in checks)
        attempt.fixes = all(a.passed for _, _, a in checks)
    return attempt


def _attempt_feedback(a: Attempt, n: int) -> str:
    if a.error:
        return f"Attempt {n} rejected: {a.error}"
    verdict = "SUCCESS: the change is verified." if a.ok else "FAILED."
    lines = [f"Attempt {n}: {verdict}",
             f"Before the patch (should fail): {'failed, good' if a.reproduces else 'PASSED, so the test does not reproduce the bug'}",
             a.before[-1500:],
             f"After the patch (should pass): {'passed, good' if a.fixes else 'FAILED'}",
             a.after[-1500:]]
    if not a.ok and n < MAX_ATTEMPTS:
        lines.append(f"{MAX_ATTEMPTS - n} attempt(s) left.")
    return "\n".join(lines)


async def _write_patch(fix: Fix, diag: dict, on_event: Event) -> Attempt | None:
    client = LLM()
    if fix.plan == "code_fix":
        sb = sandbox.SANDBOXES[fix.service]
        kind = KIND_CODE.format(service=fix.service, language=sb.language, hint=sb.test_hint)
    else:
        kind = KIND_CONFIG
    brief = {k: diag[k] for k in ("summary", "root_cause_service", "category", "culprit_commit",
                                  "culprit_detail", "recommended_action")}
    brief["evidence"] = [e["finding"] for e in diag["evidence"]]
    messages: list[dict] = [
        {"role": "system", "content": FIXER_SYSTEM.format(max=MAX_ATTEMPTS, kind=kind)},
        {"role": "user", "content": "Diagnosis:\n" + json.dumps(brief, indent=2) + "\n\nWrite the fix."}]
    specs = _read_tool_specs() + [PROPOSE_TOOL]
    attempts = 0
    reads = 0
    while attempts < MAX_ATTEMPTS and reads < 25:
        resp, _ = await client.chat(messages=messages, tools=specs, temperature=0.2)
        msg = resp.choices[0].message
        messages.append(inv._assistant_msg(msg))
        if inv._clean(msg.content):
            on_event("thought", {"text": inv._clean(msg.content)})
        if not msg.tool_calls:
            messages.append({"role": "user", "content": "Submit your change with propose_fix."})
            reads += 1
            continue
        for tc in msg.tool_calls:
            try:
                args = json.loads(tc.function.arguments or "{}") or {}
            except json.JSONDecodeError:
                args = {}
            name = tc.function.name
            if name == "propose_fix":
                attempts += 1
                a = Attempt(explanation=args.get("explanation", ""), edits=args.get("edits") or [],
                            test_code=args.get("test_code", ""))
                on_event("attempt_start", {"n": attempts, "explanation": a.explanation})
                a = _verify(fix.plan, fix.service, a)
                fix.attempts.append({**asdict(a), "ok": a.ok})
                fix.save()
                text = _attempt_feedback(a, attempts)
                on_event("attempt", {"n": attempts, "ok": a.ok, "text": text})
                messages.append({"role": "tool", "tool_call_id": tc.id, "content": text})
                if a.ok:
                    return a
            elif name in READ_TOOLS:
                reads += 1
                on_event("tool_call", {"name": name, "input": args})
                try:
                    text = getattr(tools, name)(**args)
                except Exception as e:
                    text = f"Tool error: {e}"
                on_event("tool_result", {"name": name, "text": text, "is_error": text.startswith("Tool error")})
                messages.append({"role": "tool", "tool_call_id": tc.id, "content": text})
            else:
                messages.append({"role": "tool", "tool_call_id": tc.id, "content": f"Unknown tool {name}."})
    return None


# ---------------- the pull request ----------------

def _services_using_change(old_env: Path, new_env: Path) -> list[str]:
    """Services whose resolved compose settings differ between two .env files."""
    def resolved(env_file: Path) -> dict:
        r = subprocess.run([str(injector.SHOP_SH), "config", "--format", "json"], capture_output=True, text=True,
                           check=True, env={**os.environ, "FW_ENV_FILE": str(env_file)})
        return json.loads(r.stdout)["services"]
    before, after = resolved(old_env), resolved(new_env)
    return sorted(s for s in after if after[s] != before.get(s))


def _make_branch(fix: Fix, files: dict[str, str] | None, revert: str | None, message: str) -> None:
    WORKTREES.mkdir(parents=True, exist_ok=True)
    wt = WORKTREES / fix.run_id
    fix.branch = f"firstwatch/fix-{fix.run_id}"
    if wt.exists():
        shutil.rmtree(wt)
    try:
        _git("branch", "-D", fix.branch)
    except RuntimeError:
        pass
    _git("worktree", "add", "-q", "-b", fix.branch, str(wt), "HEAD")
    try:
        name, email = FIXER_ID.rsplit("<", 1)
        ident = ["-c", f"user.name={name.strip()}", "-c", f"user.email={email.rstrip('>')}"]
        if revert:
            _git(*ident, "revert", "--no-edit", revert, cwd=wt)
            _git(*ident, "commit", "--amend", "-q", "-m", message, cwd=wt)
        else:
            for rel, content in (files or {}).items():
                (wt / rel).parent.mkdir(parents=True, exist_ok=True)
                (wt / rel).write_text(content)
                _git("add", rel, cwd=wt)
            _git(*ident, "commit", "-q", "-m", message, cwd=wt)
        fix.commit = _git("rev-parse", "--short", "HEAD", cwd=wt)
        fix.diff = _git("show", "--format=", "--patch", "HEAD", cwd=wt)[:20000]
        if ".env" in _git("show", "--name-only", "--format=", "HEAD", cwd=wt).splitlines():
            # a shared setting can be used by several services: all of them need the new value
            fix.deploy = _services_using_change(SHOP / ".env", wt / ".env") or fix.deploy
    finally:
        _git("worktree", "remove", "--force", str(wt))


def _pr_markdown(fix: Fix, diag: dict, attempt: Attempt | None) -> str:
    ev = "\n".join(f"- **{e['source']}**: {e['finding']}" for e in diag["evidence"])
    lines = [f"## {fix.summary}", "",
             f"**Cause.** {diag['summary']}", "",
             f"**Root cause:** `{diag['root_cause_service']}`, culprit "
             + (f"`{diag['culprit_commit']}`" if diag.get("culprit_commit") else "none") + f" ({diag['culprit_detail']})",
             f"**Confidence:** {diag['confidence']:.0%}", "", "### Evidence", ev, ""]
    if attempt:
        lines += ["### Verification in the sandbox",
                  f"- Before the change: {'fails, the problem is reproduced' if attempt.reproduces else 'passes'}",
                  f"- After the change: {'passes' if attempt.fixes else 'fails'}",
                  f"- Attempts used: {len(fix.attempts)} of {MAX_ATTEMPTS}", ""]
    lines += [f"### On approval", f"Merge `{fix.branch}` and redeploy `{', '.join(fix.deploy)}`, then watch "
              "error rates until they are back to normal." if fix.plan != "restart" else
              f"### On approval\nRestart `{fix.service}`, then watch error rates until they are back to normal."]
    return "\n".join(lines)


async def propose(run_id: str, on_event: Event = _noop) -> Fix:
    run = _run_record(run_id)
    diag = run["diagnosis"]
    plan, service = _plan(diag)
    fix = Fix(run_id=run_id, plan=plan, service=service, deploy=[service])
    fix.save()
    on_event("fix_start", {"plan": plan, "service": service})

    def rollback() -> None:
        fix.plan = "rollback"
        fix.summary = f"Roll back {diag['culprit_commit']}"
        _make_branch(fix, None, diag["culprit_commit"],
                     f"revert({service}): roll back {diag['culprit_commit']}\n\nProposed by FirstWatch for incident {run_id}.")
        fix.status = "proposed"
        fix.pr = _pr_markdown(fix, diag, None)

    if plan == "escalate":
        fix.status, fix.summary = "failed", "Not confident enough to change anything: handed over to a human."
    elif plan == "restart":
        fix.status, fix.summary = "proposed", f"Restart the {service} service"
        fix.pr = _pr_markdown(fix, diag, None)
    elif plan == "rollback":
        rollback()
    else:
        attempt = await _write_patch(fix, diag, on_event)
        if attempt:
            fix.summary = attempt.explanation.split(". ")[0].rstrip(".")
            msg = f"fix({service}): {fix.summary}\n\n{attempt.explanation}\n\nProposed by FirstWatch for incident {run_id}."
            files = _apply(attempt.edits)
            if plan == "code_fix" and attempt.test_code:
                sb = sandbox.SANDBOXES[service]
                files[f"{sb.src_dir}/firstwatch-tests/{run_id}.test{Path(sb.test_name).suffix}"] = attempt.test_code
            _make_branch(fix, files, None, msg)
            fix.status = "proposed"
            fix.pr = _pr_markdown(fix, diag, attempt)
        elif plan == "code_fix" and diag.get("culprit_commit"):
            on_event("fallback", {"text": f"No verified patch after {MAX_ATTEMPTS} attempts: proposing a rollback instead."})
            rollback()
        else:
            fix.status = "failed"
            fix.summary = f"No verified fix after {MAX_ATTEMPTS} attempts: handed over to a human."
    fix.save()
    on_event("fix_done", {"fix": asdict(fix)})
    return fix


# ---------------- approval, recovery, report ----------------

def _error_ratio(service: str) -> float | None:
    q = (f"(sum(rate({tools.CALLS}{{service_name='{service}',span_kind='SPAN_KIND_SERVER',status_code='STATUS_CODE_ERROR'}}[2m])) "
         f"or vector(0)) / sum(rate({tools.CALLS}{{service_name='{service}',span_kind='SPAN_KIND_SERVER'}}[2m]))")
    try:
        res = httpx.get(f"{tools.PROMETHEUS}/api/v1/query", params={"query": q}, timeout=10).json()["data"]["result"]
        v = float(res[0]["value"][1]) if res else math.nan
        return None if math.isnan(v) else v  # no traffic yet gives 0/0, which is "unknown", not an error
    except Exception:
        return None


def _running(service: str) -> bool:
    r = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", service], capture_output=True, text=True)
    return r.stdout.strip() == "true"


def _confirm(fix: Fix, on_event: Event, timeout_s: int = 480) -> None:
    fix.status = "confirming"
    fix.save()
    start = time.time()
    samples, good = [], 0
    time.sleep(45)  # let the fresh container start and new metrics arrive
    while time.time() - start < timeout_s:
        fe, svc, up = _error_ratio("frontend"), _error_ratio(fix.service), _running(fix.service)
        s = {"t": round(time.time() - start), "frontend": fe, "service": svc, "running": up}
        samples.append(s)
        on_event("confirm_sample", s)
        # no storefront numbers yet (it may have just restarted) is not proof of recovery: keep waiting
        ok = up and fe is not None and fe < 0.05 and (svc is None or svc < 0.05)
        good = good + 1 if ok else 0
        if good >= 2:
            break
        time.sleep(30)
    fix.confirm = {"samples": samples, "recovered": good >= 2, "seconds": round(time.time() - start)}
    fix.status = "recovered" if good >= 2 else "not_recovered"
    fix.save()


async def _report(fix: Fix, run: dict) -> str:
    client = LLM()
    d = run["diagnosis"]
    utc = lambda t: time.strftime("%H:%M:%S UTC", time.gmtime(t))  # noqa: E731
    done = time.time()
    facts = {"alert": run["alert"],
             "timeline": {"errors first seen (the agent's own estimate)": d["started_at"],
                          "investigation started": utc(run["started_at"]),
                          "cause found": utc(run["started_at"] + run["stats"]["seconds"]),
                          "fix deployed": utc(done - fix.confirm.get("seconds", 0)),
                          "recovery confirmed" if fix.confirm.get("recovered") else "gave up waiting for recovery": utc(done)},
             "diagnosis": {k: d[k] for k in ("summary", "symptom", "root_cause_service", "category", "culprit_commit",
                                             "culprit_detail", "started_at", "confidence")},
             "fix": {"plan": fix.plan, "summary": fix.summary, "commit": fix.commit, "attempts": len(fix.attempts)},
             "recovery": fix.confirm}
    resp, _ = await client.chat(temperature=0.2, messages=[
        {"role": "system", "content": "You write short, factual incident reports for an engineering team. Plain "
                                      "markdown, no preamble. Sections: Summary (2 sentences), Impact, Timeline "
                                      "(bullets), Root cause, Resolution, Follow-ups (2-3 bullets). Use only the "
                                      "facts given and copy the timeline times exactly; say 'unknown' rather than inventing details."},
        {"role": "user", "content": json.dumps(facts, indent=2, default=str)}])
    return inv._clean(resp.choices[0].message.content)


async def approve(run_id: str, on_event: Event = _noop) -> Fix:
    fix = Fix.load(run_id)
    if not fix or fix.status != "proposed":
        raise RuntimeError("There is no proposed fix waiting for approval for this incident.")
    fix.status = "deploying"
    fix.save()
    on_event("deploy_start", {"plan": fix.plan})
    if fix.plan == "restart":
        subprocess.run(["docker", "start", fix.service], capture_output=True, text=True, check=True)
    else:
        try:
            _git("merge", "--ff-only", "-q", fix.branch)
        except RuntimeError:
            _git("-c", "user.name=FirstWatch", "-c", "user.email=firstwatch@localhost", "merge", "--no-edit", "-q", fix.branch)
        downs = _down_migrations(fix)
        for sql in downs:
            injector._psql(sql)
        if downs:
            on_event("migration_rolled_back", {"count": len(downs)})
        services = [s for s in fix.deploy if s not in _NOT_DEPLOYABLE]
        if not downs or services != ["product-catalog"]:
            injector._deploy(services)
    on_event("deployed", {})
    await asyncio.to_thread(_confirm, fix, on_event)
    on_event("confirmed", {"recovered": fix.confirm.get("recovered")})
    try:
        fix.report = await _report(fix, _run_record(run_id))
    except Exception as e:  # the fix stands even if the write-up fails
        fix.report = f"(Report could not be written: {e})"
    fix.save()
    on_event("fix_done", {"fix": asdict(fix)})
    return fix


_NOT_DEPLOYABLE = {"astronomy-db"}


def _down_migrations(fix: Fix) -> list[str]:
    """If the fix reverts a commit that added *.up.sql migrations, the matching down SQL to run."""
    if fix.plan != "rollback" or not fix.commit:
        return []
    out = []
    for line in _git("show", "--name-status", "--format=", fix.commit).splitlines():
        status, _, path = line.partition("\t")
        if status.startswith("D") and path.endswith(".up.sql"):
            down = path.removesuffix(".up.sql") + ".down.sql"
            try:
                out.append(_git("show", f"{fix.commit}~1:{down}"))
            except RuntimeError:
                pass
    return out


def reject(run_id: str) -> Fix:
    fix = Fix.load(run_id)
    if not fix or fix.status != "proposed":
        raise RuntimeError("There is no proposed fix waiting for approval for this incident.")
    if fix.branch:
        try:
            _git("branch", "-D", fix.branch)
        except RuntimeError:
            pass
    fix.status = "rejected"
    fix.save()
    return fix
