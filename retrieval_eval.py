# -*- coding: utf-8 -*-
"""长期检索质量评测：经 TS Bridge 只读查询，追加趋势摘要，不污染 active state。

自动部分用稳定的 self-recall：TS 候选选择按 item id 哈希抽可检索条目，拿 content 当 query，
检查它是否进入 top5/top10。它测的是索引/排序/过滤回归，不代表真实用户满意度；
真实满意度需要把人工标注放进 evaluation/golden_cases.jsonl。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import statistics
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ts_core_bridge import TsCoreBridge  # noqa: E402


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def default_eval_dir(state_path: str | Path) -> Path:
    return Path(state_path).resolve().parent / "evaluation"


def last_run_epoch(state_path: str | Path, evaluation_dir: str | Path | None = None) -> float | None:
    """mtime of the trend JSONL, used by the host's automatic throttle."""
    path = Path(evaluation_dir) if evaluation_dir else default_eval_dir(state_path)
    try:
        return (path / "retrieval-eval.jsonl").stat().st_mtime
    except OSError:
        return None


GOLDEN_CASE_TYPES = (
    'positive', 'ambiguous', 'conflicting_stale', 'subject_scene_separated',
    'disclosure_gated', 'negative',
)
_CASE_TYPE_ALIASES = {
    'positive': 'positive',
    'ambiguous': 'ambiguous',
    'conflicting': 'conflicting_stale',
    'stale': 'conflicting_stale',
    'conflict_stale': 'conflicting_stale',
    'conflicting_stale': 'conflicting_stale',
    'subject_separated': 'subject_scene_separated',
    'scene_separated': 'subject_scene_separated',
    'subject_scene_separated': 'subject_scene_separated',
    'disclosure_gated': 'disclosure_gated',
    'expected_empty': 'negative',
    'negative': 'negative',
}


def _normalize_case_type(raw: dict, expected_empty: bool) -> str:
    value = str(raw.get('caseType') or raw.get('category') or '').strip().lower().replace('-', '_').replace('/', '_')
    if value in _CASE_TYPE_ALIASES:
        return _CASE_TYPE_ALIASES[value]
    if value:
        return value[:60]
    return 'negative' if expected_empty else ('ambiguous' if len(raw.get('expectedItemIds') or raw.get('expectedIds') or []) > 1 else 'positive')


def load_golden_cases(evaluation_dir: str | Path) -> list[dict]:
    path = Path(evaluation_dir) / 'golden_cases.jsonl'
    if not path.is_file():
        return []
    cases = []
    for lineno, line in enumerate(path.read_text(encoding='utf-8').splitlines(), 1):
        if not line.strip():
            continue
        try:
            raw = json.loads(line)
        except ValueError:
            continue
        if not isinstance(raw, dict):
            continue
        query = str(raw.get('query') or '').strip()
        ids = raw.get('expectedItemIds') or raw.get('expectedIds') or []
        if not isinstance(ids, list):
            continue
        expected_empty = raw.get('expectedEmpty') is True
        if expected_empty and ids:
            continue
        if not query or (not expected_empty and not ids):
            continue
        forbidden = raw.get('forbiddenItemIds') or raw.get('forbiddenIds') or []
        if not isinstance(forbidden, list):
            forbidden = []
        cases.append({
            'caseId': str(raw.get('caseId') or ('golden:' + str(lineno))),
            'kind': 'golden',
            'caseType': _normalize_case_type(raw, expected_empty),
            'query': query[:300],
            'expectedIds': [str(x) for x in ids] if not expected_empty else [],
            'expectedEmpty': expected_empty,
            'forbiddenItemIds': [str(x) for x in forbidden],
            'note': str(raw.get('note') or '')[:200],
        })
    return cases

def _confirmed_purged_ids(requests: object) -> set[str]:
    """IDs belonging to confirmed purges. Empty/malformed/current-pending sets never invalidate."""
    if not isinstance(requests, list):
        return set()
    out: set[str] = set()
    for request in requests:
        if not isinstance(request, dict) or request.get('status') != 'confirmed':
            continue
        item_id = request.get('itemId')
        if isinstance(item_id, str) and item_id:
            out.add(item_id)
        plan = request.get('purgePlan')
        if isinstance(plan, dict) and isinstance(plan.get('purgeIds'), list):
            out.update(str(x) for x in plan['purgeIds'] if isinstance(x, str) and x)
    return out


def _invalidate_golden_cases(golden_cases: list[dict], purged_ids: set[str]) -> tuple[list[dict], list[dict]]:
    """Exclude cases expecting a confirmed-purged ID from the recall denominator."""
    valid: list[dict] = []
    invalidated: list[dict] = []
    for case in golden_cases:
        missing = sorted(set(case.get('expectedIds') or []) & purged_ids)
        if missing:
            invalidated.append({'caseId': case['caseId'], 'reason': 'expected_item_purged'})
        else:
            valid.append(case)
    return valid, invalidated


def _summary_counts(rows: list[dict]) -> dict:
    n = len(rows)
    passed = sum(1 for r in rows if r.get('passed'))
    return {
        'cases': n,
        'passed': passed,
        'passRatePct': round(100.0 * passed / n, 2) if n else 0.0,
    }


def _summarize(rows: list[dict]) -> dict:
    n = len(rows)
    ranks = [r['rank'] for r in rows if r.get('rank')]
    latencies = [float(r.get('latencyMs') or 0.0) for r in rows]
    def rate(pred):
        return round(100.0 * sum(1 for r in rows if pred(r)) / n, 2) if n else 0.0
    return {
        **_summary_counts(rows),
        'hitsAt10': sum(1 for r in rows if r.get('rank')),
        'recallAt5Pct': rate(lambda r: bool(r.get('rank')) and r['rank'] <= 5),
        'recallAt10Pct': rate(lambda r: bool(r.get('rank')) and r['rank'] <= 10),
        'top1Pct': rate(lambda r: r.get('rank') == 1),
        'mrr': round(sum(1.0 / v for v in ranks) / n, 4) if n else 0.0,
        'meanLatencyMs': round(statistics.mean(latencies), 2) if latencies else 0.0,
        'p95LatencyMs': round(sorted(latencies)[max(0, int(len(latencies) * 0.95) - 1)], 2) if latencies else 0.0,
        'expectedEmptyCases': sum(1 for r in rows if r.get('expectedEmpty')),
    }

def _echo_summary(rows: list[dict]) -> dict:
    base = _summarize(rows)
    return {
        "cases": base["cases"],
        "hitsAt10": base["hitsAt10"],
        "top1Pct": base["top1Pct"],
        "mrr": base["mrr"],
        "meanLatencyMs": base["meanLatencyMs"],
        "p95LatencyMs": base["p95LatencyMs"],
    }


def _evaluate_case(bridge: TsCoreBridge, case: dict, limit: int) -> dict:
    started = time.perf_counter()
    data = bridge.request('search', {'query': case['query'], 'limit': int(limit), 'touch': False})
    latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
    hits = data.get('hits') or []
    ids = [str((h.get('item') or {}).get('id') or '') for h in hits]
    top_ids = ids[: int(limit)]
    expected = set(case['expectedIds'])
    expected_empty = bool(case.get('expectedEmpty'))
    forbidden = set(case.get('forbiddenItemIds') or [])
    rank = None if expected_empty else next((i + 1 for i, item_id in enumerate(ids) if item_id in expected), None)
    passed = (len(top_ids) == 0) if expected_empty else (rank is not None)
    if forbidden and any(item_id in forbidden for item_id in top_ids):
        passed = False
    # Never persist raw memory text or the (possibly private) user query. Hashes and IDs are safe.
    query_hash = hashlib.sha256(case['query'].encode('utf-8')).hexdigest()
    return {
        'caseId': case['caseId'],
        'kind': case['kind'],
        'caseType': case.get('caseType') or ('self' if case['kind'] == 'self' else ('negative' if expected_empty else 'positive')),
        'querySha256': query_hash,
        'expectedIds': [] if expected_empty else list(case['expectedIds']),
        'expectedEmpty': expected_empty,
        'forbiddenItemIds': list(case.get('forbiddenItemIds') or []),
        'rank': rank,
        'topKIds': top_ids,
        'topKCount': len(top_ids),
        'passed': passed,
        'latencyMs': latency_ms,
    }

def _by_case_type(rows: list[dict]) -> dict:
    groups: dict[str, list[dict]] = {}
    for row in rows:
        groups.setdefault(str(row.get('caseType') or 'positive'), []).append(row)
    return {name: _summary_counts(group) for name, group in sorted(groups.items())}


def run_retrieval_eval(
    state_path: str | Path,
    *,
    evaluation_dir: str | Path | None = None,
    sample: int = 30,
    limit: int = 10,
    now_utc: str | None = None,
) -> dict:
    """Evaluate only through read-only TypeScript Bridge operations.

    No Python code opens state.json: candidate selection and search both run
    inside TypeScript Core. State fingerprints before/after prove no writes.
    """
    state_path = Path(state_path).resolve()
    eval_dir = Path(evaluation_dir) if evaluation_dir else default_eval_dir(state_path)
    eval_dir.mkdir(parents=True, exist_ok=True)
    started = time.perf_counter()
    eval_now = now_utc or _utc_now()
    bridge = TsCoreBridge(state_path=str(state_path))
    try:
        before = str(bridge.request("state_fingerprint").get("sha256") or "")
        cases_payload = bridge.request("retrieval_eval_cases", {"sample": int(sample), "nowUtc": eval_now})
        self_cases = list(cases_payload.get("cases") or [])
        golden_cases = load_golden_cases(eval_dir)
        purged_ids = _confirmed_purged_ids(bridge.list_deletion_requests())
        valid_golden_cases, invalidated_golden = _invalidate_golden_cases(golden_cases, purged_ids)
        cases = self_cases + valid_golden_cases
        rows = [_evaluate_case(bridge, case, limit) for case in cases]
        after = str(bridge.request("state_fingerprint").get("sha256") or "")
    finally:
        bridge.close()
    report = {
        "schema": "retrieval-eval/v4",
        "timestampUtc": eval_now,
        "statePath": str(state_path),
        "stateSha256": before,
        "stateUnchanged": after == before,
        "sample": int(sample),
        "limit": int(limit),
        "selfEcho": _echo_summary([r for r in rows if r["kind"] == "self"]),
        "golden": _summarize([r for r in rows if r["kind"] == "golden"]) if valid_golden_cases else None,
        "goldenInvalidated": len(invalidated_golden),
        "goldenInvalidatedCases": invalidated_golden,
        "negative": _summarize([r for r in rows if r.get("expectedEmpty")]),
        "byCaseType": _by_case_type(rows),
        "elapsedSec": round(time.perf_counter() - started, 2),
        "cases": rows,
    }
    if after != before:
        raise RuntimeError("retrieval evaluation changed the original state file")
    summary = {k: v for k, v in report.items() if k != "cases"}
    with open(eval_dir / "retrieval-eval.jsonl", "a", encoding="utf-8") as fh:
        fh.write(json.dumps(summary, ensure_ascii=False) + "\n")
    (eval_dir / "retrieval-eval-latest.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return report

def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only long-term retrieval quality evaluation")
    parser.add_argument("--state", default=r"D:\jingjingMemory\active\state.json")
    parser.add_argument("--evaluation-dir", default=None)
    parser.add_argument("--sample", type=int, default=30)
    parser.add_argument("--limit", type=int, default=10)
    args = parser.parse_args()
    report = run_retrieval_eval(
        args.state, evaluation_dir=args.evaluation_dir, sample=args.sample, limit=args.limit
    )
    print(json.dumps({k: v for k, v in report.items() if k != "cases"}, ensure_ascii=False))
    return 0 if report["stateUnchanged"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
