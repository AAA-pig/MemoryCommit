# -*- coding: utf-8 -*-
"""收尾测试：检索遥测评估（evaluation.py / CoreAPI）与新库备份轮换前缀隔离。"""
import datetime
import json
import sys
from pathlib import Path

from memory_core import evaluation, storage
from memory_core.api import CoreAPI


def _core_api(tmp_path):
    cx = storage.connect(tmp_path / "eval.db")
    storage.init_schema(cx)
    return cx, CoreAPI(cx)


def test_eval_empty_and_record_summarize(tmp_path):
    cx, api = _core_api(tmp_path)
    try:
        empty = api.evaluation_summary()
        assert empty["total"] == 0 and empty["hit_rate"] == 0.0

        api.record_eval(query_len=8, candidates=3, hits=2,
                        rejected_reasons=["low_score"], task_type="task",
                        expanded=True, miss_signal=False)
        api.record_eval(query_len=2, candidates=0, hits=0,
                        rejected_reasons=["stopwords_only", "low_score"],
                        task_type="chat", expanded=False, miss_signal=True)
        s = api.evaluation_summary()
        assert s["total"] == 2
        assert s["hit_turns"] == 1
        assert s["hit_rate"] == 0.5
        assert s["avg_candidates"] == 1.5
        assert s["avg_hits"] == 1.0
        assert s["expanded_count"] == 1
        assert s["miss_signals"] == 1
        assert s["by_task_type"] == {"task": 1, "chat": 1}
        assert s["rejected_reasons"] == {"low_score": 2, "stopwords_only": 1}
    finally:
        cx.close()


def test_eval_cap_ring_buffer(tmp_path):
    cx, _ = _core_api(tmp_path)
    try:
        for i in range(5):
            n = evaluation.record_eval(cx, i + 1, 2, 1 if i == 4 else 0, cap=3)
            assert n <= 3
        s = evaluation.summarize_eval(cx)
        assert s["total"] == 3
        assert s["hit_turns"] == 1  # 只保留最后 3 条，最后 1 条命中
    finally:
        cx.close()


def test_summarize_inject_log_with_since_and_empty(tmp_path):
    empty_log = tmp_path / "empty.jsonl"
    empty_log.write_text("\n\n", encoding="utf-8")
    assert evaluation.summarize_inject_log(empty_log)["total"] == 0

    log = tmp_path / "inject.jsonl"
    rows = [
        {"ts": "2026-12-08T10:00:00", "outcome": "injected", "route": "search", "chars": 300},
        "",
        {"ts": "2026-12-08T22:00:00", "outcome": "injected", "route": "search", "chars": 200},
        {"ts": "2026-12-08T22:05:00", "outcome": "skipped", "route": "none", "chars": 0},
    ]
    log.write_text("\n".join(json.dumps(r) if isinstance(r, dict) else r for r in rows),
                   encoding="utf-8")
    res = evaluation.summarize_inject_log(log, since_ts="2026-12-08T21:00:00")
    assert res["total"] == 2
    assert res["injected"] == 1
    assert res["hit_rate"] == 0.5
    assert res["avg_chars"] == 200.0
    assert res["routes"] == {"search": 1, "none": 1}


def test_backup_rotate_prefix_isolation_for_memory_core(tmp_path):
    backups_dir = str(Path(__file__).resolve().parent.parent / "backups")
    if backups_dir not in sys.path:
        sys.path.insert(0, backups_dir)
    import backup_rotate as br

    core_db = tmp_path / "memory_core.db"
    cx = storage.connect(core_db)
    storage.init_schema(cx)
    cx.close()

    bk = tmp_path / "bk"
    daily = bk / "daily"
    daily.mkdir(parents=True)
    # 混入旧 ledger-* 文件，验证新库轮换按前缀隔离，不误删旧库备份
    for d in range(1, 16):
        (daily / f"ledger-2026-11-{d:02d}.db").write_bytes(b"old")
    for d in range(1, 15):
        (daily / f"memory_core-2026-11-{d:02d}.db").write_bytes(b"core")

    rc = br.rotate(str(core_db), str(bk), today=datetime.date(2026, 12, 9))
    assert rc == 0
    assert (daily / "memory_core-20261209.db").exists()
    core_files = sorted(p.name for p in daily.glob("memory_core-*.db"))
    ledger_files = sorted(p.name for p in daily.glob("ledger-*.db"))
    assert len(core_files) == 14 and "memory_core-2026-11-01.db" not in core_files
    assert len(ledger_files) == 15  # 未被 memory_core 轮换误删
