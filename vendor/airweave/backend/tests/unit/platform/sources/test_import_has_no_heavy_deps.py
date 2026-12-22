"""Importing a Source class must not pull SQLAlchemy, Temporal, tiktoken,
redis, cryptography, or asyncpg.

This has to run in a fresh interpreter: within one pytest process, another
test module (or a plugin) may already have imported one of these packages,
which would make an in-process ``sys.modules`` check meaningless. A
subprocess with nothing else imported is the only way to prove the claim.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

FORBIDDEN = ("sqlalchemy", "temporalio", "tiktoken", "redis", "asyncpg", "cryptography")

BACKEND_DIR = Path(__file__).resolve().parents[4]

_ENV_SETUP = """
import os
for k, v in {
    "FIRST_SUPERUSER": "x@example.invalid",
    "FIRST_SUPERUSER_PASSWORD": "x" * 40,
    "ENCRYPTION_KEY": "x" * 40,
    "STATE_SECRET": "x" * 40,
    "POSTGRES_HOST": "unreachable.invalid",
    "POSTGRES_USER": "x",
    "POSTGRES_PASSWORD": "x" * 40,
    "SVIX_JWT_SECRET": "x" * 40,
}.items():
    os.environ.setdefault(k, v)
"""


def _run_fresh_interpreter(import_line: str) -> str:
    script = f"""
import sys
{_ENV_SETUP}
{import_line}
present = sorted(m for m in {FORBIDDEN!r} if m in sys.modules)
print("PRESENT:" + ",".join(present))
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        timeout=60,
        cwd=BACKEND_DIR,
    )
    assert result.returncode == 0, (
        f"fresh-interpreter import failed:\nstdout={result.stdout}\nstderr={result.stderr}"
    )
    return result.stdout


def test_importing_linear_source_pulls_no_heavy_deps():
    """LinearSource (GraphQL, one of the two proof Sources) imports clean."""
    out = _run_fresh_interpreter("from airweave.platform.sources.linear import LinearSource")
    line = next(ln for ln in out.splitlines() if ln.startswith("PRESENT:"))
    present = [m for m in line[len("PRESENT:") :].split(",") if m]
    assert present == [], f"heavy modules leaked in: {present}"


def test_importing_todoist_source_pulls_no_heavy_deps():
    """TodoistSource (REST, the other proof Source) imports clean."""
    out = _run_fresh_interpreter("from airweave.platform.sources.todoist import TodoistSource")
    line = next(ln for ln in out.splitlines() if ln.startswith("PRESENT:"))
    present = [m for m in line[len("PRESENT:") :].split(",") if m]
    assert present == [], f"heavy modules leaked in: {present}"
