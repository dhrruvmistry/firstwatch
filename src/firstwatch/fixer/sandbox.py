"""Sandbox: runs a candidate patch and its regression test in a throwaway container.

Code tests run inside the service's own image (same runtime and dependencies as production)
with no network, the service's source files mounted read-only from a temp dir. Each test is
run twice: on the current code it must FAIL (it reproduces the bug) and on the patched code
it must PASS (the patch fixes it).

Config fixes are checked by probing the new host:port from a tiny container on the shop's
network: read-only, it just opens a TCP connection.
"""

from __future__ import annotations

import re
import shutil
import subprocess
import tempfile
import uuid
from dataclasses import dataclass
from pathlib import Path

from firstwatch.config import ROOT

SHOP = ROOT / "shop"
SHOP_NETWORK = "opentelemetry-demo"
PROBE_IMAGE = "busybox:1.37"


@dataclass(frozen=True)
class Sandbox:
    image: str            # the service's production image
    src_dir: str          # service source, relative to the shop repo
    app_dir: str          # where the image keeps that source
    files: str            # glob of source files to mount
    test_name: str        # file name the regression test is written to
    command: tuple         # args after the image entrypoint
    language: str         # told to the fixer so it writes the test in the right language
    test_hint: str        # how a test should load the code


SANDBOXES: dict[str, Sandbox] = {
    "payment": Sandbox(
        image="firstwatch/payment:local", src_dir="src/payment", app_dir="/usr/src/app",
        files="*.js", test_name="fw_test.js", command=("fw_test.js",), language="JavaScript (Node.js, CommonJS)",
        test_hint=("require('./charge') gives { charge }; `await charge(request)` resolves or throws. "
                   "Use node:assert. Call process.exit(0) once every assertion has passed and process.exit(1) on failure "
                   "(async IIFE with .catch): the service keeps background timers alive, so a test that just returns hangs. "
                   "No test framework is installed. Network is disabled, so feature flags use defaults."),
    ),
}


@dataclass
class TestRun:
    passed: bool
    output: str


def _run(cmd: list[str], timeout: int = 90, name: str = "") -> tuple[int, str]:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout + r.stderr)[-4000:]
    except subprocess.TimeoutExpired:
        if name:  # killing the docker client does not stop the container
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
        return 124, (f"Timed out after {timeout}s: the test never exited. "
                     "Call process.exit(0) after the last assertion and process.exit(1) on failure.")


def run_code_test(service: str, files: dict[str, str], test_code: str) -> TestRun:
    """Run test_code against the given service files (path relative to shop -> content)."""
    sb = SANDBOXES[service]
    with tempfile.TemporaryDirectory(prefix="fw-sandbox-") as tmp:
        tmpd = Path(tmp)
        mounts: list[str] = []
        for rel, content in files.items():
            name = Path(rel).name
            (tmpd / name).write_text(content)
            mounts += ["-v", f"{tmpd / name}:{sb.app_dir}/{name}:ro"]
        (tmpd / sb.test_name).write_text(test_code)
        mounts += ["-v", f"{tmpd / sb.test_name}:{sb.app_dir}/{sb.test_name}:ro"]
        name = f"fw-sandbox-{uuid.uuid4().hex[:10]}"
        code, out = _run(["docker", "run", "--rm", "--name", name, "--network", "none", "--memory", "512m",
                          "--cpus", "1", *mounts, sb.image, *sb.command], name=name)
    return TestRun(passed=code == 0, output=out.strip() or f"(exit {code}, no output)")


def service_files(service: str, overrides: dict[str, str] | None = None) -> dict[str, str]:
    """Current source files of a service, with optional patched contents swapped in."""
    sb = SANDBOXES[service]
    out = {str(p.relative_to(SHOP)): p.read_text() for p in sorted((SHOP / sb.src_dir).glob(sb.files))}
    out.update(overrides or {})
    return out


# ---------------- config ----------------

def _env_values(text: str) -> dict[str, str]:
    vals = {}
    for line in text.splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, _, v = line.partition("=")
            vals[k.strip()] = v.strip()
    return vals


def _expand(value: str, env: dict[str, str]) -> str:
    return re.sub(r"\$\{(\w+)\}", lambda m: env.get(m.group(1), ""), value)


def probe(host: str, port: int) -> TestRun:
    code, out = _run(["docker", "run", "--rm", "--network", SHOP_NETWORK, PROBE_IMAGE,
                      "nc", "-z", "-w", "3", host, str(port)], timeout=30)
    return TestRun(passed=code == 0, output=f"tcp {host}:{port} " + ("reachable" if code == 0 else f"unreachable {out}".strip()))


def _address(key: str, env: dict[str, str]) -> tuple[str, int] | None:
    """The address a setting points at: `host:port` in one value, or a NAME_HOST and NAME_PORT pair."""
    value = _expand(env.get(key, ""), env)
    if m := re.fullmatch(r"(?:\w+://)?([\w.-]+):(\d+)/?", value):
        return m.group(1), int(m.group(2))
    if m := re.fullmatch(r"(\w+)_(?:HOST|PORT)", key):
        host, port = (_expand(env.get(f"{m.group(1)}_{part}", ""), env) for part in ("HOST", "PORT"))
        if re.fullmatch(r"[\w.-]+", host) and port.isdigit():
            return host, int(port)
    return None


def check_env_patch(old_env: str, new_env: str) -> list[tuple[str, TestRun, TestRun]]:
    """For every address the patch changes, probe the old one and the new one."""
    old, new = _env_values(old_env), _env_values(new_env)
    results = []
    for key, val in new.items():
        if old.get(key) == val or not (target := _address(key, new)):
            continue
        was = _address(key, old)
        results.append((key, probe(*was) if was else TestRun(False, "(no previous address)"), probe(*target)))
    return results


def has_sandbox(service: str) -> bool:
    return service in SANDBOXES and shutil.which("docker") is not None
