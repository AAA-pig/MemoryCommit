#!/usr/bin/env python3
"""Zero-dependency repository lint gate.

Checks tracked files (or only staged files for the pre-commit hook) for:
- UTF-8 decodable text, LF endings, final newline, no trailing whitespace;
- no conflict markers and no private runtime data files;
- valid Python syntax (compile), JSON, TOML and node --check for .mjs.
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

try:
    import tomllib
except ImportError:  # Python 3.10 fallback: TOML parse is skipped.
    tomllib = None

ROOT = Path(__file__).resolve().parent.parent
# Windows PowerShell 5.1 needs a UTF-8 BOM to read this script's Chinese text.
BOM_ALLOWED = {'tools/setup-hooks.ps1'}
DATA_SUFFIXES = {'.db', '.db-wal', '.db-shm', '.db-journal', '.sqlite', '.sqlite3', '.jsonl', '.log'}
DATA_DIRS = {'data', 'backup', 'backups', '.temp', '.venv', 'node_modules', 'dist'}
CONFLICT_MARKERS = ('<<<<<<< ', '=======', '>>>>>>> ')


def git_names(staged: bool) -> list[str]:
    args = ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'] if staged else ['ls-files', '-z']
    out = subprocess.check_output(['git', *args], cwd=ROOT)
    return [part.decode('utf-8') for part in out.split(b'\0') if part]


def read_content(rel: str, staged: bool) -> bytes:
    if staged:
        proc = subprocess.run(['git', 'show', ':' + rel], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if proc.returncode != 0:
            raise RuntimeError(proc.stderr.decode('utf-8', 'replace').strip())
        return proc.stdout
    return (ROOT / rel).read_bytes()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='repository lint gate')
    parser.add_argument('--staged', action='store_true', help='lint only staged files (pre-commit)')
    args = parser.parse_args(argv)
    try:
        files = git_names(args.staged)
    except (OSError, subprocess.CalledProcessError) as exc:
        print('lint: cannot read git file list: %s' % exc)
        return 2
    errors: list[str] = []
    counts = {'text': 0, 'py': 0, 'json': 0, 'toml': 0, 'mjs': 0}
    node = shutil.which('node')
    for rel in files:
        suffix = Path(rel).suffix.lower()
        parts = Path(rel).parts
        if suffix in DATA_SUFFIXES or any(part in DATA_DIRS for part in parts[:-1]):
            errors.append('%s: private/derived runtime data must not be tracked' % rel)
            continue
        try:
            raw = read_content(rel, args.staged)
        except Exception as exc:
            errors.append('%s: cannot read: %s' % (rel, exc))
            continue
        if b'\0' in raw:
            continue
        counts['text'] += 1
        if raw.startswith(b'\xef\xbb\xbf') and rel not in BOM_ALLOWED:
            errors.append('%s: UTF-8 BOM is not allowed' % rel)
        if b'\r' in raw:
            errors.append('%s: CR line ending (must be LF only)' % rel)
        if raw and not raw.endswith(b'\n'):
            errors.append('%s: missing final newline' % rel)
        try:
            text = raw.decode('utf-8')
        except UnicodeDecodeError as exc:
            errors.append('%s: not UTF-8: %s' % (rel, exc))
            continue
        for no, line in enumerate(text.splitlines(), 1):
            if line != line.rstrip(' \t'):
                errors.append('%s:%d: trailing whitespace' % (rel, no))
            stripped = line.lstrip()
            if stripped.startswith(CONFLICT_MARKERS):
                errors.append('%s:%d: merge conflict marker' % (rel, no))
        try:
            if suffix == '.py':
                counts['py'] += 1
                compile(text, rel, 'exec', dont_inherit=True)
            elif suffix == '.json':
                counts['json'] += 1
                json.loads(text)
            elif suffix == '.toml' and tomllib is not None:
                counts['toml'] += 1
                tomllib.loads(text)
            elif suffix in {'.mjs', '.js'} and node:
                counts['mjs'] += 1
                check = subprocess.run([node, '--check', str(ROOT / rel)], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                if check.returncode != 0:
                    detail = (check.stderr or check.stdout).decode('utf-8', 'replace').strip().splitlines()
                    errors.append('%s: node --check failed: %s' % (rel, ' | '.join(detail[-3:])))
        except Exception as exc:
            errors.append('%s: syntax/lint failure: %s' % (rel, exc))
    if errors:
        print('lint: FAIL (%d problem(s) in %d file(s))' % (len(errors), len(files)))
        for error in errors:
            print('  ' + error)
        return 1
    print('lint: OK - %d %s file(s): text=%d py=%d json=%d toml=%d mjs=%d' % (len(files), 'staged' if args.staged else 'tracked', counts['text'], counts['py'], counts['json'], counts['toml'], counts['mjs']))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
