"""Fault injector: applies a scenario to the running shop and records the right answer.

The ground truth goes to data/answers.db. Nothing the agent can reach (MCP tools) reads
from data/ or scenarios/, so the agent never sees the answer.
"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import time
from dataclasses import dataclass
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
SHOP = ROOT / "shop"
SCENARIOS = ROOT / "scenarios"
DATA = ROOT / "data"
SHOP_SH = ROOT / "infra" / "shop.sh"


@dataclass
class Scenario:
    id: str
    category: str
    service: str
    description: str
    fault: dict
    ground_truth: dict
    noise: list[dict]
    alert: str | None = None
    difficulty: str = "normal"

    @classmethod
    def load(cls, scenario_id: str) -> "Scenario":
        d = yaml.safe_load((SCENARIOS / f"{scenario_id}.yaml").read_text())
        return cls(
            id=d["id"],
            category=d["category"],
            service=d["service"],
            description=d["description"],
            fault=d["fault"],
            ground_truth=d["ground_truth"],
            noise=d.get("noise", []),
            alert=d.get("alert"),
            difficulty=d.get("difficulty", "normal"),
        )


def list_scenarios() -> list[str]:
    return sorted(p.stem for p in SCENARIOS.glob("*.yaml"))


# ---------- helpers ----------

def _run(cmd: list[str], cwd: Path | None = None) -> str:
    res = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"{' '.join(cmd)} failed:\n{res.stdout}\n{res.stderr}")
    return res.stdout.strip()


def _git(*args: str) -> str:
    return _run(["git", *args], cwd=SHOP)


def _apply_edits(rel_file: str, edits: list[dict]) -> None:
    path = SHOP / rel_file
    text = path.read_text()
    for e in edits:
        n = text.count(e["find"])
        if n != 1:
            raise RuntimeError(f"{rel_file}: expected 1 match for {e['find']!r}, found {n}")
        text = text.replace(e["find"], e["replace"])
    path.write_text(text)


def _append(rel_file: str, text: str) -> None:
    path = SHOP / rel_file
    path.write_text(path.read_text() + text)


def _psql(sql: str, stop_on_error: bool = True) -> str:
    """Run SQL as the database superuser inside the shop's Postgres container."""
    res = subprocess.run(["docker", "exec", "-i", "astronomy-db", "psql", "-U", "postgres", "-d", "astronomy_db",
                          "-v", f"ON_ERROR_STOP={1 if stop_on_error else 0}", "-q"],
                         input=sql, capture_output=True, text=True)
    if stop_on_error and res.returncode != 0:
        raise RuntimeError(f"SQL failed: {res.stderr.strip()}")
    return res.stdout + res.stderr


def _commit(rel_file: str | list[str], message: str, author: str) -> str:
    for f in [rel_file] if isinstance(rel_file, str) else rel_file:
        _git("add", f)
    name, email = author.rsplit("<", 1)
    _git("-c", f"user.name={name.strip()}", "-c", f"user.email={email.rstrip('>')}",
         "commit", "-q", "-m", message)
    return _git("rev-parse", "HEAD")


# Services whose image FirstWatch builds from ./shop source (see infra/compose.firstwatch.yaml).
# Every other service runs its published image: a deploy just recreates the container, which is
# enough for config changes. (compose.yaml has build sections for everything, so a blanket
# --build would compile e.g. the .NET cart service from scratch.)
BUILT_FROM_SOURCE = {"payment"}


def _deploy(services: list[str]) -> None:
    build = [s for s in services if s in BUILT_FROM_SOURCE]
    other = [s for s in services if s not in BUILT_FROM_SOURCE]
    if build:
        _run([str(SHOP_SH), "up", "--build", "--no-deps", *build])
    if other:
        _run([str(SHOP_SH), "up", "--no-build", "--force-recreate", "--no-deps", *other])


# ---------- answers store ----------

def _db() -> sqlite3.Connection:
    DATA.mkdir(exist_ok=True)
    con = sqlite3.connect(DATA / "answers.db")
    con.execute(
        """CREATE TABLE IF NOT EXISTS injections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            scenario TEXT, injected_at REAL, reverted_at REAL,
            fault_commit TEXT, base_commit TEXT, ground_truth TEXT)"""
    )
    return con


def active_injection() -> dict | None:
    con = _db()
    row = con.execute(
        "SELECT id, scenario, injected_at, fault_commit, base_commit, ground_truth "
        "FROM injections WHERE reverted_at IS NULL ORDER BY id DESC LIMIT 1"
    ).fetchone()
    if not row:
        return None
    keys = ["id", "scenario", "injected_at", "fault_commit", "base_commit", "ground_truth"]
    d = dict(zip(keys, row))
    d["ground_truth"] = json.loads(d["ground_truth"])
    return d


# ---------- break / reset ----------

def break_app(scenario_id: str) -> dict:
    if active_injection():
        raise RuntimeError("A fault is already active. Run `firstwatch reset` first.")
    sc = Scenario.load(scenario_id)
    base = _git("rev-parse", "HEAD")

    for n in sc.noise:  # decoy commits: harmless changes that land just before the fault
        if "append" in n:
            _append(n["file"], n["append"])
        else:
            _apply_edits(n["file"], n["edits"])
        _commit(n["file"], n["message"], n["author"])

    fault_commit = None
    f = sc.fault
    if f["type"] in ("code_change", "env_change"):
        _apply_edits(f["file"], f["edits"])
        fault_commit = _commit(f["file"], f["message"], f["author"])
        try:
            _deploy(f["deploy"])
        except RuntimeError:  # never leave a half-made fault behind: undo the commit and bring the service back
            _git("reset", "-q", "--hard", base)
            _deploy(f["deploy"])
            raise
    elif f["type"] == "container_stop":
        _run(["docker", "stop", f["container"]])
    elif f["type"] == "sql_migration":
        # a migration file pair is committed, then applied to the live database
        for key in ("up", "down"):
            path = SHOP / f[f"{key}_file"]
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(f[key])
        fault_commit = _commit([f["up_file"], f["down_file"]], f["message"], f["author"])
        _psql(f["up"])
    else:
        raise RuntimeError(f"Unknown fault type {f['type']}")

    gt = dict(sc.ground_truth, fault_commit=fault_commit, category=sc.category)
    con = _db()
    con.execute(
        "INSERT INTO injections (scenario, injected_at, fault_commit, base_commit, ground_truth) "
        "VALUES (?, ?, ?, ?, ?)",
        (sc.id, time.time(), fault_commit, base, json.dumps(gt)),
    )
    con.commit()
    return {"scenario": sc.id, "fault_commit": fault_commit}


def reset() -> str | None:
    inj = active_injection()
    if not inj:
        return None
    sc = Scenario.load(inj["scenario"])
    f = sc.fault
    if f["type"] in ("code_change", "env_change"):
        # Hard reset to the pre-incident state (lab only: keeps the shop history clean between runs).
        _git("reset", "-q", "--hard", inj["base_commit"])
        _deploy(f["deploy"])
    elif f["type"] == "container_stop":
        _run(["docker", "start", f["container"]])
    elif f["type"] == "sql_migration":
        _psql(f["down"], stop_on_error=False)  # may already be rolled back by an approved fix
        _git("reset", "-q", "--hard", inj["base_commit"])
    con = _db()
    con.execute("UPDATE injections SET reverted_at=? WHERE id=?", (time.time(), inj["id"]))
    con.commit()
    return sc.id
