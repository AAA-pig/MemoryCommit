# -*- coding: utf-8 -*-
"""长期检索质量评测：只读状态副本，追加趋势摘要，不污染 active state。

自动部分用稳定的 self-recall：按 item id 哈希抽可检索条目，拿 content 当 query，
检查它是否进入 top5/top10。它测的是索引/排序/过滤回归，不代表真实用户满意度；
真实满意度需要把人工标注放进 evaluation/golden_cases.jsonl。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import statistics
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ts_core_bridge import TsCoreBridge  # noqa: E402

SEARCHABLE_STATUSES = {"active", "candidate", "contested"}


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def default_eval_dir(state_path: str | Path) -> Path:
    return Path(state_path).resolve().parent / "evaluation"


def last_run_epoch(state_path: str | Path, evaluation_dir: str | Path | None = None) -> float | None:
    """mtime of the trend JSONL, used by the host's automatic throttle."""
    path = Path(evaluation_dir) if evaluation_dir else default_eval_dir(state_path)
    try:
        return (path / "retrieval-eval.jsonl").stat().st_mtime
    except OSError:
        return None


def select_self_cases(state: dict, sample: int = 30, now_utc: str | None = None) -> list[dict]:
    now = now_utc or _utc_now()
    candidates = []
    for item in (state.get("items") or {}).values():
        if item.get("status") not in SEARCHABLE_STATUSES:
            continue
        if item.get("autoSink") is True:
            continue
        expires = item.get("expiresAtUtc")
        if isinstance(expires, str) and expires <= now:
            continue
        content = str(item.get("content") or "").strip()
        if not content:
            continue
        candidates.append(item)
    # Stable by id: the same items remain in the sample as the state grows.
    candidates.sort(key=lambda it: hashlib.sha256(("retrieval-eval-v1:" + str(it.get("id"))).encode("utf-8")).digest())
    out = []
    for item in candidates[: max(0, int(sample))]:
        out.append({
            "caseId": "self:" + str(item.get("id")),
            "kind": "self",
            "query": str(item.get("content") or "")[:300],
            "expectedIds": [str(item.get("id"))],
        })
    return out


def load_golden_cases(evaluation_dir: str | Path) -> list[dict]:
    path = Path(evaluation_dir) / "golden_cases.jsonl"
    if not path.is_file():
        return []
    cases = []
    for lineno, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            raw = json.loads(line)
        except ValueError:
            continue
        query = str(raw.get("query") or "").strip()
        ids = raw.get("expectedItemIds") or raw.get("expectedIds") or []
        if not query or not isinstance(ids, list) or not ids:
            continue
        cases.append({
            "caseId": str(raw.get("caseId") or ("golden:" + str(lineno))),
            "kind": "golden",
            "query": query[:300],
            "expectedIds": [str(x) for x in ids],
            "note": str(raw.get("note") or "")[:200],
        })
    return cases


def _summarize(rows: list[dict]) -> dict:
    n = len(rows)
    ranks = [r["rank"] for r in rows if r.get("rank")]
    latencies = [float(r.get("latencyMs") or 0.0) for r in rows]
    def rate(pred):
        return round(100.0 * sum(1 for r in rows if pred(r)) / n, 2) if n else 0.0
    return {
        "cases": n,
        "hitsAt10": sum(1 for r in rows if r.get("rank")),
        "recallAt5Pct": rate(lambda r: bool(r.get("rank")) and r["rank"] <= 5),
        "recallAt10Pct": rate(lambda r: bool(r.get("rank")) and r["rank"] <= 10),
        "top1Pct": rate(lambda r: r.get("rank") == 1),
        "mrr": round(sum(1.0 / v for v in ranks) / n, 4) if n else 0.0,
        "meanLatencyMs": round(statistics.mean(latencies), 2) if latencies else 0.0,
        "p95LatencyMs": round(sorted(latencies)[max(0, int(len(latencies) * 0.95) - 1)], 2) if latencies else 0.0,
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
    data = bridge.request("search", {"query": case["query"], "limit": int(limit), "touch": False})
    latency_ms = round((time.perf_counter() - started) * 1000.0, 2)
    hits = data.get("hits") or []
    ids = [str((h.get("item") or {}).get("id") or "") for h in hits]
    expected = set(case["expectedIds"])
    rank = next((i + 1 for i, item_id in enumerate(ids) if item_id in expected), None)
    return {
        "caseId": case["caseId"],
        "kind": case["kind"],
        "query": case["query"],
        "expectedIds": list(case["expectedIds"]),
        "rank": rank,
        "topKIds": ids[: int(limit)],
        "latencyMs": latency_ms,
        "note": case.get("note", ""),
    }


def run_retrieval_eval(
    state_path: str | Path,
    *,
    evaluation_dir: str | Path | None = None,
    sample: int = 30,
    limit: int = 10,
    now_utc: str | None = None,
) -> dict:
    state_path = Path(state_path).resolve()
    eval_dir = Path(evaluation_dir) if evaluation_dir else default_eval_dir(state_path)
    eval_dir.mkdir(parents=True, exist_ok=True)
    state_before = _sha256(state_path)
    state = json.loads(state_path.read_text(encoding="utf-8"))
    self_cases = select_self_cases(state, sample=sample, now_utc=now_utc)
    golden_cases = load_golden_cases(eval_dir)
    cases = self_cases + golden_cases
    started = time.perf_counter()
    with tempfile.TemporaryDirectory(prefix="jj-retrieval-eval-") as td:
        copy_path = Path(td) / "state.json"
        shutil.copyfile(state_path, copy_path)
        bridge = TsCoreBridge(state_path=str(copy_path))
        try:
            rows = [_evaluate_case(bridge, case, limit) for case in cases]
        finally:
            bridge.close()
    state_after = _sha256(state_path)
    report = {
        "schema": "retrieval-eval/v2",
        "timestampUtc": now_utc or _utc_now(),
        "statePath": str(state_path),
        "stateSha256": state_before,
        "stateUnchanged": state_after == state_before,
        "sample": int(sample),
        "limit": int(limit),
        "selfEcho": _echo_summary([r for r in rows if r["kind"] == "self"]),
        "golden": _summarize([r for r in rows if r["kind"] == "golden"]) if golden_cases else None,
        "elapsedSec": round(time.perf_counter() - started, 2),
        "cases": rows,
    }
    if state_after != state_before:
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
