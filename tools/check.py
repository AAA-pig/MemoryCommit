#!/usr/bin/env python3
"""One-shot project check: lint, typecheck, tests and coverage gate."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TS_ROOT = ROOT / 'memorycommit'


def _npm() -> str:
    if os.name == 'nt':
        return shutil.which('npm.cmd') or shutil.which('npm') or 'npm.cmd'
    return shutil.which('npm') or 'npm'


def run(label: str, command: list[str], cwd: Path = ROOT) -> int:
    print('\n== %s ==' % label, flush=True)
    started = time.monotonic()
    try:
        result = subprocess.run(command, cwd=str(cwd))
        code = result.returncode
    except FileNotFoundError as exc:
        print('check: missing command: %s' % exc)
        code = 127
    print('-- %s: %s (%.1fs)' % (label, 'OK' if code == 0 else 'FAILED exit=%d' % code, time.monotonic() - started), flush=True)
    return code


def main() -> int:
    py = sys.executable
    npm = _npm()
    env = os.environ.copy()
    env.setdefault('PYTHONIOENCODING', 'utf-8')
    # Keep Node temp dirs inside the workspace; DSH/host system TEMP may be EPERM.
    (ROOT / '.temp').mkdir(parents=True, exist_ok=True)
    env['TEMP'] = env['TMP'] = str(ROOT / '.temp')
    steps: list[tuple[str, list[str], Path]] = [
        ('repo lint', [py, 'tools/lint.py'], ROOT),
        ('TS lint', [npm, 'run', 'lint'], TS_ROOT),
        ('TS typecheck', [npm, 'run', 'typecheck'], TS_ROOT),
        ('TS tests', [npm, 'test'], TS_ROOT),
        ('Python tests', [py, '-m', 'pytest', '-q'], ROOT),
        ('coverage gate', [py, 'tools/coverage_check.py'], ROOT),
    ]
    if (ROOT / '.git').exists() and shutil.which('git'):
        steps.append(('git diff check', ['git', 'diff', '--check'], ROOT))
        steps.append(('git staged diff check', ['git', 'diff', '--cached', '--check'], ROOT))
    for label, command, cwd in steps:
        code = subprocess.run(command, cwd=str(cwd), env=env).returncode
        if code != 0:
            print('check: FAILED at %s (exit %d)' % (label, code))
            return code
        print('-- %s: OK' % label, flush=True)
    print('\ncheck: ALL PASSED (%d steps)' % len(steps))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
