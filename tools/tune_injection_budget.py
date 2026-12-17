# -*- coding: utf-8 -*-
"""用 Python 在真实 TS 状态副本上跑注入 slots / 字数预算参数扫描。

不改 active/state.json：先复制到 .temp；search 用 touch=False；上下文仅用于评估
（leakCheckerHealthy=True 只绕过出口闸的 healthy 检查，不产生真实注入）。
"""
from __future__ import annotations
import argparse, hashlib, json, random, shutil, sqlite3, statistics, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from ts_core_bridge import TsCoreBridge, build_astrbot_egress_context  # noqa: E402


def pick_queries(db_path: str, n: int, seed: int) -> list[str]:
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        rows = con.execute("select content from message where role = 'user' and length(content) between 4 and 300").fetchall()
    finally:
        con.close()
    seen, out = set(), []
    for (text,) in rows:
        text = " ".join(str(text).split())
        if not text or text in seen:
            continue
        seen.add(text); out.append(text[:300])
    rng = random.Random(seed)
    return rng.sample(out, min(n, len(out)))


def ctx():
    return build_astrbot_egress_context(umo="budget-eval", sender_id="budget-eval", group=False, owner=True, leak_checker_healthy=True)


def summarise(rows):
    return {
        "queries": len(rows),
        "hit_queries": sum(1 for r in rows if r["eligible"] > 0),
        "avg_eligible": round(statistics.mean([r["eligible"] for r in rows]), 3),
        "avg_selected": round(statistics.mean([r["selected"] for r in rows]), 3),
        "avg_chars": round(statistics.mean([r["chars"] for r in rows]), 1),
        "p95_chars": sorted(r["chars"] for r in rows)[max(0, int(len(rows) * 0.95) - 1)],
        "avg_skipped_budget": round(statistics.mean([r["skipped_budget"] for r in rows]), 3),
        "top1_in_selected_pct": round(100.0 * sum(1 for r in rows if r["top1_ok"]) / max(1, len(rows)), 1),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--queries", type=int, default=200)
    ap.add_argument("--seed", type=int, default=20261217)
    ap.add_argument("--state", default=r"D:\jingjingMemory\active\state.json")
    ap.add_argument("--legacy-db", default=r"D:\jingjingMemory\legacy-archive\jingjing-memory\ledger.db")
    ap.add_argument("--limit", type=int, default=12)
    args = ap.parse_args()

    original_sha = hashlib.sha256(Path(args.state).read_bytes()).hexdigest()
    eval_state = ROOT / ".temp" / "budget_eval_state.json"
    eval_state.parent.mkdir(exist_ok=True)
    shutil.copyfile(args.state, eval_state)
    queries = pick_queries(args.legacy_db, args.queries, args.seed)
    print(json.dumps({"queries": len(queries), "state_sha256": original_sha, "limit": args.limit}, ensure_ascii=False))
    bridge = TsCoreBridge(state_path=str(eval_state))
    try:
        hit_rows = []
        for q in queries:
            data = bridge.request("search", {"query": q, "limit": args.limit, "touch": False})
            hits = data.get("hits") or []
            if not hits:
                continue
            ids = [h["item"]["id"] for h in hits[:args.limit]]
            hit_rows.append({"query": q, "ids": ids, "top1": ids[0]})
        print(json.dumps({"hit_queries": len(hit_rows), "no_hit_queries": len(queries) - len(hit_rows)}, ensure_ascii=False))

        # 1) slots sweep at soft unlimited budget.  This measures the ranking pool size only.
        slots_results = []
        for slots in (1, 2, 3, 4, 5, 6, 8):
            rows = []
            for h in hit_rows:
                out = bridge.egress(ctx(), None, h["ids"], slots=slots, max_chars=10000, cooldown_minutes=0, record_injection=False)
                s = out.get("injectionBudget") or {}
                sel = out.get("allowedItems") or []
                rows.append({"eligible": s.get("eligible", 0), "selected": s.get("selected", 0), "chars": s.get("chars", 0),
                             "skipped_budget": s.get("skippedBudget", 0), "top1_ok": h["top1"] in [x.get("id") for x in sel]})
            item = {"slots": slots, **summarise(rows)}
            slots_results.append(item)
        print("SLOTS_SWEEP " + json.dumps(slots_results, ensure_ascii=False))

        # 2) budget sweep at slots=5 (generous slot window) to see where char budget bites.
        budget_results = []
        for budget in (120, 180, 240, 300, 360, 420, 480, 600, 800, 1200):
            rows = []
            for h in hit_rows:
                out = bridge.egress(ctx(), None, h["ids"], slots=5, max_chars=budget, cooldown_minutes=0, record_injection=False)
                s = out.get("injectionBudget") or {}
                sel = out.get("allowedItems") or []
                rows.append({"eligible": s.get("eligible", 0), "selected": s.get("selected", 0), "chars": s.get("chars", 0),
                             "skipped_budget": s.get("skippedBudget", 0), "top1_ok": h["top1"] in [x.get("id") for x in sel]})
            item = {"max_chars": budget, **summarise(rows)}
            budget_results.append(item)
        print("BUDGET_SWEEP " + json.dumps(budget_results, ensure_ascii=False))

        # 3) candidate combinations around the old guess: how many slots actually fit in each budget.
        candidates = [(3, 300), (3, 360), (3, 420), (4, 360), (4, 420), (5, 420), (5, 480), (6, 600)]
        combos = []
        for slots, budget in candidates:
            rows = []
            for h in hit_rows:
                out = bridge.egress(ctx(), None, h["ids"], slots=slots, max_chars=budget,
                                    cooldown_minutes=0, record_injection=False)
                s = out.get("injectionBudget") or {}
                sel = out.get("allowedItems") or []
                rows.append({"eligible": s.get("eligible", 0), "selected": s.get("selected", 0),
                             "chars": s.get("chars", 0), "skipped_budget": s.get("skippedBudget", 0),
                             "top1_ok": h["top1"] in [x.get("id") for x in sel]})
            item = {"slots": slots, "max_chars": budget, **summarise(rows)}
            item["full_slot_rate_pct"] = round(100.0 * sum(1 for r in rows if r["selected"] >= min(slots, r["eligible"])) / max(1, len(rows)), 1)
            combos.append(item)
        print("CANDIDATE_COMBOS " + json.dumps(combos, ensure_ascii=False))

        after = hashlib.sha256(Path(args.state).read_bytes()).hexdigest()
        print("STATE_UNCHANGED=" + str(after == original_sha))
    finally:
        bridge.close()


if __name__ == "__main__":
    main()
