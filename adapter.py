# -*- coding: utf-8 -*-
"""薄适配层（Facade）：把旧 6 个 llm_tool 的语义原样架在底层之上。

阶段 1~5 期间后端仍是旧 Ledger，保证 763 基线行为不变；阶段 6 再把
后端切到 memory_core.CoreAPI。本模块不 import astrbot，owner 闸门留在
main.py 的插件方法里，这里只复刻参数清洗 + 调用 + 文案，便于独立回归。
"""
from __future__ import annotations

import re

from sink import _as_text, _as_int, _as_float, _fmt_hit
from ledger_core import LEVELS, LedgerError

from memory_core import retrieval, pool, injection, lifecycle


class ToolAdapter:
    def __init__(self, ledger):
        self.ledger = ledger

    def memory_write(self, content, tags="", level="day", importance=0.5, anchor_seq=0):
        try:
            lvl = str(level or "day").strip()
            res = self.ledger.remember(
                _as_text(content, "要记的内容", limit=4000),
                level=lvl if lvl in LEVELS else "day",
                tags=tags if isinstance(tags, (str, list, tuple, set)) else "",
                importance=_as_float(importance, 0.5),
                anchor_seq=anchor_seq)
        except LedgerError as e:
            return "没写进去：%s" % e
        if isinstance(tags, (list, tuple, set)):
            tag_items = [str(t) for t in tags]
        elif isinstance(tags, str):
            tag_items = re.split(r"[,，、;；\s]+", tags)
        else:
            tag_items = []
        note = ""
        if any(t.strip().startswith("type:") for t in tag_items if t and t.strip()):
            note = "；提醒：type: 开头的标签是内部类型标记，不参与连边建图"
        return "已写入 %s（提交 %s），标签：%s%s" % (
            res["memory_id"], res["commit"], tags or "无", note)

    def memory_search(self, query, limit=5):
        query_text = "" if query is None else str(query).strip()
        if not query_text:
            return "检索词是空的，没法翻账本：给个关键词，比如「5433」或「空调」。"
        hits = self.ledger.recall(query_text, limit=_as_int(limit, 5, low=1, high=10))
        if not hits:
            return "账本里没有相关的记忆。"
        return "\n".join(_fmt_hit(m, i) for i, m in enumerate(hits, 1))

    def memory_forget(self, memory_id, reason=""):
        try:
            res = self.ledger.forget(_as_text(memory_id, "记忆编号"), str(reason or ""))
        except LedgerError as e:
            return "没删掉：%s" % e
        return "已遗忘 %s（提交 %s）" % (res["memory_id"], res["commit"])

    def memory_deny(self, memory_id, why, anchor_seq=0):
        try:
            res = self.ledger.deny_memory(_as_text(memory_id, "记忆编号"),
                                          _as_text(why, "否认理由", limit=200),
                                          message_seq=anchor_seq)
        except LedgerError as e:
            return "没标上：%s" % e
        return "已标记 %s 为有争议（不再主动提起，不删除）。提交 %s" % (
            res["memory_id"], self.ledger.head())

    def memory_profile(self, fact, category="event", visibility="private", is_group=False):
        vis = str(visibility or "private").strip() or "private"
        if vis not in ("private", "public"):
            return "没记住：visibility 只能是 private/public，收到：%s" % vis
        if not is_group:
            vis = "private"
        forced = "（私聊画像一律私密）" if str(visibility or "").strip().lower() == "public" else ""
        try:
            cat = str(category or "event").strip() or "event"
            res = self.ledger.remember_profile(
                "master", _as_text(fact, "事实", limit=200), category=cat, visibility=vis)
        except LedgerError as e:
            return "没记住：%s" % e
        return "画像已更新（%s）%s" % (res["profile_id"], forced)

    def memory_persona(self, action="list", id="", content="", priority=None):
        act = str(action or "").strip().lower()
        try:
            if act == "list":
                rows = self.ledger.list_persona("self")
                if not rows:
                    return "还没有任何自我设定。"
                return "\n".join("%s · 权重 %d · %s" % (
                    r["id"], int(r["priority"]), r["content"]) for r in rows)
            if act == "add":
                pid = self.ledger.add_persona("self", _as_text(content, "设定内容", limit=200),
                                              priority=_as_int(priority, 0))
                return "已新增自我设定 %s（提交 %s）" % (pid, self.ledger.head())
            if act == "update":
                rid = _as_text(id, "设定编号")
                prio = None if priority is None else _as_int(priority, 0)
                text = None
                if str(content or "").strip():
                    text = _as_text(content, "设定内容", limit=200)
                if text is None and prio is None:
                    return "没说要改什么：content 和 priority 至少给一个。"
                if self.ledger.update_persona(rid, content=text, priority=prio):
                    return "已更新设定 %s（提交 %s）" % (rid, self.ledger.head())
                return "没改成：设定 %s 不存在或内容没变。" % rid
            if act == "remove":
                rid = _as_text(id, "设定编号")
                if self.ledger.remove_persona(rid):
                    return "已删除设定 %s（提交 %s）" % (rid, self.ledger.head())
                return "没删掉：设定 %s 不存在。" % rid
            return "不认识的 action：%s，只能 list / add / update / remove。" % act
        except LedgerError as e:
            return "没完成：%s" % e


class NewCoreAdapter:
    """新 Core 路径适配层（6B 并行接入）。

    旧 ToolAdapter 仍架在 Ledger 上保 763/823 基线；本类把 memory_core.CoreAPI
    包成与旧工具同形的入口，供新路径与端到端验收调用。不 import astrbot，
    owner 闸门仍留在 main.py。写入走 propose（低风险即执行），检索走候选池 +
    注入选择，长内容靠 expand 展开，普通遗忘保留原文，用户删除走墓碑化。
    """

    def __init__(self, core, pool_ttl=300.0):
        self.core = core
        self.cx = core.cx
        self.pool = pool.CandidatePool(ttl=pool_ttl)

    def memory_write(self, content, scope, subject_id="", source_type="chat",
                     item_type="experience", tags="", verified=None, session_id=""):
        rid = self.core.save_raw_source(content, source_type, subject_id, scope,
                                        session_id=session_id)
        r = self.core.propose(
            "create_item",
            {"type": item_type, "content": content, "source_refs": [rid],
             "subject_id": subject_id, "tags": tags, "verified": verified},
            scope, subject_id=subject_id, operator="agent", summary="写入经历认知")
        return {"raw_id": rid, "item_id": r.item_id, "status": r.status}

    def memory_search(self, query, scope, session_id="", mode="chat"):
        cands = self.pool.build_from_lexical(self.cx, session_id, scope, query)
        return injection.select(self.cx, cands, scope, mode=mode)

    def expand(self, item_id, scope):
        return injection.expand(self.cx, item_id, scope)

    def memory_forget(self, item_id, scope, reason=""):
        return lifecycle.forget(self.cx, item_id, scope, reason)  # 保留用户原文

    def memory_deny(self, item_id, scope):
        return lifecycle.downgrade(self.cx, item_id, scope)

    def revise_profile(self, item_id, content, reason, scope):
        return self.core.revise_item(item_id, content, reason, scope)

    def user_delete_source(self, raw_id, scope, operator="", reason=""):
        return lifecycle.user_delete_source(self.cx, raw_id, scope, operator, reason)
