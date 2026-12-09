# -*- coding: utf-8 -*-
"""检索评估与短期运行遥测（方案 5.4）：仅记统计与聚合指标，不进记忆注入。"""
import json
from collections import Counter

from . import storage

EVAL_META_KEY = "eval_telemetry"
EVAL_CAP = 500


def _load_events(cx):
    row = cx.execute("SELECT v FROM mc_meta WHERE k=?", (EVAL_META_KEY,)).fetchone()
    if not row or not row[0]:
        return []
    return json.loads(row[0])


def record_eval(cx, query_len, candidates, hits, rejected_reasons=None,
                task_type="chat", expanded=False, miss_signal=False, cap=EVAL_CAP):
    """记录单次检索遥测（仅统计数值与拒绝原因代码，绝不存记忆正文）。"""
    events = _load_events(cx)
    events.append({
        "at": storage.now(),
        "query_len": int(query_len),
        "candidates": int(candidates),
        "hits": int(hits),
        "rejected_reasons": list(rejected_reasons or ()),
        "task_type": str(task_type or "chat"),
        "expanded": bool(expanded),
        "miss_signal": bool(miss_signal),
    })
    events = events[-max(1, int(cap)):]
    with storage.tx(cx):
        cx.execute(
            "INSERT INTO mc_meta(k, v) VALUES(?, ?) "
            "ON CONFLICT(k) DO UPDATE SET v=excluded.v",
            (EVAL_META_KEY, json.dumps(events, ensure_ascii=False)),
        )
    return len(events)


def summarize_eval(cx):
    """聚合 Core 内记录的检索遥测指标。"""
    events = _load_events(cx)
    total = len(events)
    if total == 0:
        return {
            "total": 0, "hit_turns": 0, "hit_rate": 0.0,
            "avg_candidates": 0.0, "avg_hits": 0.0,
            "expanded_count": 0, "miss_signals": 0,
            "by_task_type": {}, "rejected_reasons": {},
        }
    hit_turns = sum(1 for e in events if e.get("hits", 0) > 0)
    reasons = Counter()
    by_type = Counter()
    for e in events:
        by_type[e.get("task_type", "chat")] += 1
        reasons.update(e.get("rejected_reasons") or ())
    return {
        "total": total,
        "hit_turns": hit_turns,
        "hit_rate": round(hit_turns / total, 4),
        "avg_candidates": round(sum(e.get("candidates", 0) for e in events) / total, 2),
        "avg_hits": round(sum(e.get("hits", 0) for e in events) / total, 2),
        "expanded_count": sum(1 for e in events if e.get("expanded")),
        "miss_signals": sum(1 for e in events if e.get("miss_signal")),
        "by_task_type": dict(by_type),
        "rejected_reasons": dict(reasons),
    }


def summarize_inject_log(jsonl_path, since_ts=""):
    """聚合 inject-log.jsonl 运行日志（纯统计，不回传正文）。"""
    rows = []
    with open(jsonl_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            if since_ts and (r.get("ts") or "") < since_ts:
                continue
            rows.append(r)
    total = len(rows)
    if total == 0:
        return {"total": 0, "injected": 0, "hit_rate": 0.0,
                "avg_chars": 0.0, "routes": {}}
    injected = [r for r in rows if r.get("outcome") == "injected"]
    routes = Counter(r.get("route") or "none" for r in rows)
    return {
        "total": total,
        "injected": len(injected),
        "hit_rate": round(len(injected) / total, 4),
        "avg_chars": round(sum(r.get("chars", 0) for r in injected) / max(1, len(injected)), 1),
        "routes": dict(routes),
    }
