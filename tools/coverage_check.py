#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Project coverage gate: Python source line >=90%, main.py branch 100%, TS source line >=90%."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PY_SOURCE = ("main.py", "ts_core_bridge.py", "ts_core_integration.py")


def run(*args):
    return subprocess.call([sys.executable, "-m", "coverage", *args], cwd=str(ROOT))


def main():
    rc = run("run", "--branch", "--source=.", "-m", "pytest", "-q")
    if rc != 0:
        return rc
    rc = run("report", "--include=main.py", "--fail-under=100", "-m")
    if rc != 0:
        return rc
    fd, json_path = tempfile.mkstemp(suffix=".json", prefix="memorycommit-cov-")
    os.close(fd)
    try:
        rc = run("json", "-o", json_path, "--include=" + ",".join(PY_SOURCE))
        if rc != 0:
            return rc
        totals = json.loads(Path(json_path).read_text(encoding="utf-8"))["totals"]
    finally:
        try:
            Path(json_path).unlink()
        except OSError:
            pass
    line = float(totals["percent_statements_covered"])
    branch = float(totals["percent_branches_covered"])
    combined = float(totals["percent_covered"])
    print("Python source coverage: line %.2f%%, branch %.2f%%, combined %.2f%% (gate: line >=90)" % (line, branch, combined))
    if line < 90.0:
        print("FAIL: Python source line coverage below 90%")
        return 1

    node = os.environ.get("JJ_MEMORY_TS_NODE", "node")
    ts_cmd = [node, "--experimental-test-coverage", "--test-coverage-lines=90",
              "--test-coverage-exclude=dist/tests/**", "--test-coverage-exclude=scripts/**",
              "scripts/run-tests.mjs"]
    ts_env = os.environ.copy()
    # The DSH Python→Node chain cannot mkdtemp under the system TEMP here; keep
    # coverage test temp dirs inside the workspace instead.
    ts_env["TEMP"] = ts_env["TMP"] = str(ROOT / ".temp")
    res = subprocess.run(ts_cmd, cwd=str(ROOT / "memorycommit"), text=True, encoding="utf-8",
                         errors="replace", capture_output=True, env=ts_env)
    if res.returncode != 0:
        sys.stderr.write(res.stdout[-4000:] + res.stderr[-1000:])
        return res.returncode
    for line_text in res.stdout.splitlines():
        if "all files" in line_text:
            clean = line_text.encode("ascii", "ignore").decode().strip()
            print("TS source coverage: " + clean)
    print("TS source line coverage gate >=90%: passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
