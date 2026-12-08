"""注入选择：单条 240 字、闲聊/任务 1016/2033 字、3/5 slots、理由 ≤30 字。

长内容不整段塞进注入，靠 expand(id) 按需展开原文。
冲突材料整组保留并标记 conflict 交给 Agent，不静默合并。
未入选候选只记 id + 拒绝原因，绝不把整段正文复制进日志/统计。
"""
from . import items

ITEM_CHAR_LIMIT = 240
REASON_CHAR_LIMIT = 30
CHAT_BUDGET, TASK_BUDGET = 1016, 2033
CHAT_SLOTS, TASK_SLOTS = 3, 5


def expand(cx, item_id, scope):
    """按需展开：返回完整原文（不受 240 字注入上限约束）。"""
    return items.get_item(cx, item_id, scope)["content"]


def _limits(mode):
    if mode == "task":
        return TASK_BUDGET, TASK_SLOTS
    return CHAT_BUDGET, CHAT_SLOTS


def select(cx, candidates, scope, mode="chat"):
    budget, slots = _limits(mode)
    entries, rejected = [], []
    used = 0
    selected = set()

    groups = {}
    for i, c in enumerate(candidates):
        g = c.get("conflict_group")
        if g is not None:
            groups.setdefault(g, []).append(i)

    def reason_of(c):
        r = c.get("reason") or ("BM25 %.2f" % c.get("score", 0.0))
        return r[:REASON_CHAR_LIMIT]

    def reject(c, why):
        rejected.append({"id": c["id"], "reason": why})  # 只记 id+原因，不带正文

    done_groups = set()
    for i, c in enumerate(candidates):
        if c["id"] in selected:
            continue
        g = c.get("conflict_group")
        if g is not None:
            if g in done_groups:
                continue
            members = [candidates[j] for j in groups[g] if candidates[j]["id"] not in selected]
            done_groups.add(g)
            cost = sum(len(m["content"][:ITEM_CHAR_LIMIT]) + len(reason_of(m)) for m in members)
            if len(entries) + len(members) > slots:
                for m in members:
                    reject(m, "slots_full")
                continue
            if used + cost > budget:
                for m in members:
                    reject(m, "budget_exhausted")
                continue
            for m in members:
                entries.append({"id": m["id"], "text": m["content"][:ITEM_CHAR_LIMIT],
                                "reason": reason_of(m), "conflict": True,
                                "full_len": len(m["content"])})
                selected.add(m["id"])
                used += len(m["content"][:ITEM_CHAR_LIMIT]) + len(reason_of(m))
            continue
        text = c["content"][:ITEM_CHAR_LIMIT]
        reason = reason_of(c)
        if len(entries) >= slots:
            reject(c, "slots_full")
            continue
        if used + len(text) + len(reason) > budget:
            reject(c, "budget_exhausted")
            continue
        entries.append({"id": c["id"], "text": text, "reason": reason,
                        "conflict": False, "full_len": len(c["content"])})
        selected.add(c["id"])
        used += len(text) + len(reason)
    return {"entries": entries, "rejected": rejected, "used_chars": used, "mode": mode}
