# -*- coding: utf-8 -*-
"""薄适配层（Facade）：把旧 6 个 llm_tool 的语义原样架在底层之上。

阶段 1~5 期间后端仍是旧 Ledger，保证 763 基线行为不变；阶段 6 再把
后端切到 memory_core.CoreAPI。本模块不 import astrbot，owner 闸门留在
main.py 的插件方法里，这里只复刻参数清洗 + 调用 + 文案，便于独立回归。
"""
from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import re
import time
from datetime import datetime, timezone, timedelta

if __package__:
    from .sink import _as_text, _as_int, _as_float, _fmt_hit
    from .ledger_core import LEVELS, GRADES, DEFAULT_INJECT_SLOTS, LedgerError
    from .ledger import human_ago as _human_ago
    from .ledger_recall import render_brief as _render_brief
    from .memory_core import retrieval, pool, injection, lifecycle, storage, items, revision
    from .memory_core.api import CoreAPI
else:
    from sink import _as_text, _as_int, _as_float, _fmt_hit
    from ledger_core import LEVELS, GRADES, DEFAULT_INJECT_SLOTS, LedgerError
    from ledger import human_ago as _human_ago
    from ledger_recall import render_brief as _render_brief
    from memory_core import retrieval, pool, injection, lifecycle, storage, items, revision
    from memory_core.api import CoreAPI


# 检索降噪 / 图谱召回参数（与旧 ledger_core 同口径；新 Core 自包含，不改 mc_ schema）。
_HALF_LIFE_DAYS = 30.0          # 检索时间半衰期（天）
_HALF_LIFE_ACCESS_BOOST = 0.5   # 每被访问一次，半衰期的对数级加成
_MAX_HALF_LIFE_FACTOR = 5.0     # 访问再多，半衰期最多拉长到 5 倍
_GRAPH_BOOST = 0.35             # mc_relation 一跳邻接加分系数（沿用旧 recall 的 0.35）
_DEFAULT_MIN_SCORE = 0.15       # 检索最低分门槛：低于此分不召回，拦「s>0 就放行」的凑数记忆


def _parse_iso(value):
    """storage.now() 是带偏移的 UTC ISO 串；解析成时间戳，解析不出返回 None。"""
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(str(value))
    except (ValueError, TypeError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def _time_decay(created_at, half_life_days=_HALF_LIFE_DAYS, access_count=0):
    """30 天半衰期：越旧的记忆检索里越轻但不归零；常被想起的忘得慢（与旧 time_decay 同形）。"""
    ts = _parse_iso(created_at)
    if ts is None:
        return 1.0
    try:
        n = max(0, int(access_count or 0))
    except (TypeError, ValueError):
        n = 0
    base = max(1e-6, float(half_life_days or _HALF_LIFE_DAYS))
    factor = min(1.0 + math.log2(1.0 + n) * _HALF_LIFE_ACCESS_BOOST, _MAX_HALF_LIFE_FACTOR)
    age_days = max(0.0, (time.time() - ts) / 86400.0)
    return 0.5 ** (age_days / max(1e-6, base * factor))


# 时间/日期检索：识别常见表达 → 按事件时间精准过滤，治「按日期查不到 → 反复换词连环搜」。
_SEARCH_SUMMARY_MAX = 200       # memory_search 单条摘要上限，避免长文本撑大下轮上下文 token
_DAY_SECONDS = 86400
_EVENING_START = 18 * 3600      # 「晚/那晚」从 18:00 起算
_DATE_YMD = re.compile(r"(\d{4})-(\d{1,2})-(\d{1,2})")
_DATE_CN = re.compile(r"(\d{1,2})月(\d{1,2})日")
_DATE_MD = re.compile(r"(?<!\d)(\d{1,2})-(\d{1,2})(?!\d)")
_REL_DAYS = (("今天", 0), ("今晚", 0), ("昨天", -1), ("昨晚", -1), ("前天", -2))


def _parse_time_query(query, now=None):
    """识别日期/时间表达 → (start_ts, end_ts, residual)；识别不出返回 None。

    支持 YYYY-MM-DD / M月D日 / MM-DD / 今天 / 今晚 / 昨天 / 昨晚 / 前天；含「晚」从 18:00 起。
    residual 是去掉时间表达后剩下的实词查询（用于联合排序）。只读解析，不碰库。
    """
    q = (query or "").strip()
    if not q:
        return None
    now = now or datetime.now(timezone.utc)
    base = now.date()
    year = month = day = None
    residual = q
    m = _DATE_YMD.search(q)
    if m:
        year, month, day = int(m[1]), int(m[2]), int(m[3])
        residual = q.replace(m[0], " ")
    else:
        m = _DATE_CN.search(q) or _DATE_MD.search(q)
        if m:
            year, month, day = base.year, int(m[1]), int(m[2])
            residual = q.replace(m[0], " ")
    if year is not None:
        try:
            day_start = datetime(year, month, day, tzinfo=timezone.utc).timestamp()
        except ValueError:
            return None                      # 非法日期（13月40日）退回普通检索，不硬编时间
        start = day_start + (_EVENING_START if "晚" in q else 0)
        return (start, day_start + _DAY_SECONDS, residual.strip())
    for word, off in _REL_DAYS:
        if word in q:
            d = base + timedelta(days=off)
            day_start = datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp()
            start = day_start + (_EVENING_START if word in ("今晚", "昨晚") else 0)
            return (start, day_start + _DAY_SECONDS, q.replace(word, " ").strip())
    return None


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


# ---------------------------------------------------------------------------
# 生产路由引擎门面（「新 Core 生产路由接线」）
# ---------------------------------------------------------------------------
_WORKING_CAPACITY_DEFAULT = int(os.environ.get("JJ_MEMORY_WORKING_CAPACITY", "3") or 0)
_MSG_ROLES = ("user", "assistant")
_AUTO_SINK_MARKERS = ("type:auto_sink", "自动沉淀")
_ACCESS_LOG_CAP = 500


class NewCoreEngine:
    """与旧 Ledger 同形的生产引擎门面，后端是 memory_core.db（mc_ schema）。

    main.py 按 use_new_core 开关在「旧 Ledger」与「本门面」之间二选一：开启时
    6 工具 / 14 指令 / 2 钩子全部经 self.ledger 落到本门面 → 新 Core；关闭时
    self.ledger 仍是旧 Ledger，行为与基线逐字一致。单次运行只走一套引擎，绝不
    新旧双写。认知读写检索走 mc_item / mc_raw_source / mc_relation，提交链走
    mc_mcommit / mc_commit_row；原文链用 mc_raw_source 的 rowid 当 seq（显式单调
    计数器，删除不复用），坏感度/访问痕迹/水位/工作名额等辅助观测态落 mc_meta。
    不改 mc_ schema、不动旧 SCHEMA_VERSION / 提交链格式。
    """

    def __init__(self, core, db_path=""):
        self.core = core if isinstance(core, CoreAPI) else CoreAPI(core)
        self.cx = self.core.cx
        self.db_path = db_path
        self._surfaced = {}
        self._restricted = False

    # -- 内部助手 ----------------------------------------------------------
    def meta_get(self, key, default=""):
        row = self.cx.execute("SELECT v FROM mc_meta WHERE k=?", (key,)).fetchone()
        return row[0] if row else default

    def meta_set(self, key, value):
        self.cx.execute("INSERT INTO mc_meta(k,v) VALUES(?,?) "
                        "ON CONFLICT(k) DO UPDATE SET v=excluded.v", (key, str(value)))

    def head(self):
        row = self.cx.execute("SELECT id FROM mc_mcommit ORDER BY rowid DESC LIMIT 1").fetchone()
        return row[0] if row else ""

    def schema_version(self):
        return storage.MC_SCHEMA_VERSION

    def max_created_seq(self):
        return int(self.cx.execute("SELECT COALESCE(MAX(rowid),0) FROM mc_item").fetchone()[0] or 0)

    def _commit(self, message, rows=None):
        cid = storage.next_id(self.cx, "c")
        self.cx.execute("INSERT INTO mc_mcommit(id,parent,message,created_at) VALUES(?,?,?,?)",
                        (cid, self.head(), message, storage.now()))
        for i, r in enumerate(rows or []):
            self.cx.execute(
                "INSERT INTO mc_commit_row(commit_id,seq,tbl,op,row_key,before_json,after_json) "
                "VALUES(?,?,?,?,?,?,?)",
                (cid, i, r.get("tbl", ""), r.get("op", ""), r.get("row_key", ""),
                 r.get("before"), r.get("after")))
        return cid

    @staticmethod
    def _norm_tags(tags):
        if isinstance(tags, (list, tuple, set)):
            parts = [str(t).strip() for t in tags]
        elif isinstance(tags, str):
            parts = [t.strip() for t in re.split(r"[,，、;；\s]+", tags)]
        else:
            parts = []
        return ",".join(p for p in parts if p)

    def _json_meta(self, key, default):
        raw = self.meta_get(key)
        try:
            return json.loads(raw) if raw else default
        except (ValueError, TypeError):
            return default

    def _item_meta(self, iid):
        return self._json_meta("im:" + iid, {})

    def _set_item_meta(self, iid, **kw):
        d = self._item_meta(iid)
        d.update(kw)
        self.meta_set("im:" + iid, json.dumps(d, ensure_ascii=False))

    def _hit(self, r, score, match="direct"):
        im = self._item_meta(r["id"])
        grade = 0 if r["status"] == "archived" else 1
        return {"id": r["id"], "summary": r["content"], "grade": grade,
                "score": round(float(score), 5), "bm25": round(float(score), 4),
                "decay": 1.0, "match": match, "clue_boost": 0.0,
                "disputed": r.get("verified") in ("downgraded", "disputed"),
                "importance": float(im.get("importance", 0.5)),
                "level": im.get("level", "day"), "tags": r.get("tags") or "",
                "created_at": r.get("created_at") or "", "created_seq": r.get("rowid", 0),
                "access_count": int(self.meta_get("acc_n:" + r["id"]) or 0),
                "clues": [], "scope_key": r.get("scope") or ""}

    def _search_items(self, query, scope_key, limit, include_archived=False,
                      min_score=_DEFAULT_MIN_SCORE, half_life_days=None, expand=True):
        qt = retrieval.tokenize(query)
        if not qt:
            return []
        conds, args = [], []
        if not include_archived:
            conds.append("status='active'")
        if scope_key:
            conds.append("scope IN (?, '')")
            args.append(scope_key)
        sql = "SELECT rowid, * FROM mc_item"
        if conds:
            sql += " WHERE " + " AND ".join(conds)
        rows = [dict(r) for r in self.cx.execute(sql, args)]
        docs = [retrieval.tokenize(r["content"] + " " + (r.get("tags") or "")) for r in rows]
        scores = retrieval._bm25(qt, docs)
        half = _HALF_LIFE_DAYS if half_life_days is None else half_life_days
        scored = {}
        for r, s in zip(rows, scores):
            if s <= 0:
                continue
            decay = _time_decay(r.get("created_at"), half,
                                int(self.meta_get("acc_n:" + r["id"]) or 0))
            h = self._hit(r, s * decay)
            h["bm25"] = round(s, 4)
            h["decay"] = round(decay, 4)
            scored[r["id"]] = h
        # 顺藤摸瓜：高分词面命中沿 mc_relation 带一跳邻居（邻接加分 / 扩展召回）
        if expand and scored:
            self._expand_graph(scored, scope_key, half, max(1, int(limit)))
        ranked = sorted(scored.values(), key=lambda x: -x["score"])
        return [h for h in ranked[:max(1, int(limit))] if h["score"] >= min_score]

    def _expand_graph(self, scored, scope_key, half, seed_n):
        """沿 mc_relation 一跳：已词面命中的邻居加分，未命中的邻居扩展召回。

        沉淀严格不入 mc_item（N2），mc_relation 永不触及沉淀，故邻接天然不带沉淀；
        scope 贯穿每一跳（R6），邻层也不跨会话。替代写死的 clue_boost=0.0。
        """
        seeds = sorted(scored.values(), key=lambda x: -x["score"])[:seed_n]
        for seed in seeds:
            for rel in self.cx.execute(
                    "SELECT src_id,dst_id,kind FROM mc_relation WHERE src_id=? OR dst_id=?",
                    (seed["id"], seed["id"])):
                nid = rel["dst_id"] if rel["src_id"] == seed["id"] else rel["src_id"]
                nrow = self.cx.execute(
                    "SELECT rowid,* FROM mc_item WHERE id=? AND status='active'",
                    (nid,)).fetchone()
                if nrow is None:
                    continue
                nrow = dict(nrow)
                if scope_key and (nrow.get("scope") or "") not in ("", scope_key):
                    continue
                ndecay = _time_decay(nrow.get("created_at"), half,
                                     int(self.meta_get("acc_n:" + nid) or 0))
                cand = seed["score"] * _GRAPH_BOOST * ndecay
                if nid in scored:
                    if cand > scored[nid]["score"]:
                        scored[nid]["score"] = round(cand, 5)
                        scored[nid]["clue_boost"] = round(_GRAPH_BOOST, 3)
                        scored[nid]["match"] = "direct+graph"
                else:
                    h = self._hit(nrow, cand, match="graph:" + (rel["kind"] or ""))
                    h["bm25"] = 0.0
                    h["decay"] = round(ndecay, 4)
                    h["clue_boost"] = round(_GRAPH_BOOST, 3)
                    scored[nid] = h

    def _fresh_items(self, scope_key, limit, hidden):
        conds = ["status='active'", "type NOT IN ('profile','opinion')"]
        args = []
        if scope_key:
            conds.append("scope IN (?, '')")
            args.append(scope_key)
        sql = ("SELECT rowid, * FROM mc_item WHERE " + " AND ".join(conds)
               + " ORDER BY created_at DESC, rowid DESC LIMIT ?")
        args.append(max(1, int(limit)) + len(hidden))
        out = []
        for r in self.cx.execute(sql, args):
            r = dict(r)
            if r["id"] in hidden:
                continue
            h = self._hit(r, 0.05, match="fresh")
            h["how"] = "刚刚想起"
            out.append(h)
            if len(out) >= limit:
                break
        return out

    def _auto_sink_ids(self):
        out = set()
        markers = set(_AUTO_SINK_MARKERS)
        for r in self.cx.execute("SELECT id, tags FROM mc_item"):
            if {t.strip() for t in (r["tags"] or "").split(",")} & markers:
                out.add(r["id"])
        return out

    def _disputed_ids(self):
        return {r[0] for r in self.cx.execute(
            "SELECT id FROM mc_item WHERE verified IN ('downgraded','disputed')")}

    def _record_access(self, memory_id, query, how):
        log = self._json_meta("access_log", [])
        log.append({"at": storage.now(), "memory_id": memory_id, "query": query or "", "how": how})
        self.meta_set("access_log", json.dumps(log[-_ACCESS_LOG_CAP:], ensure_ascii=False))
        self.meta_set("acc_n:" + memory_id, int(self.meta_get("acc_n:" + memory_id) or 0) + 1)

    # -- 认知写入 / 检索 / 生命周期（6 工具核心） --------------------------
    def remember(self, summary, level="day", tags="", importance=0.5, grade=1,
                 scope_key="", start_time="", end_time="", anchor_seq=0,
                 speaker_id="", speaker_name=""):
        summary = "" if summary is None else str(summary).strip()
        if not summary:
            raise LedgerError("记忆内容不能为空")
        seq_no = int(anchor_seq or 0)
        if seq_no < 0:
            raise LedgerError("原文锚的序号不能是负数：%d" % seq_no)
        refs = []
        if seq_no > 0:
            r = self.cx.execute(
                "SELECT id FROM mc_raw_source WHERE rowid=? AND source_type IN ('user','assistant')",
                (seq_no,)).fetchone()
            if r:
                refs = [r[0]]
        with storage.tx(self.cx):
            ts = storage.now()
            iid = items.create_item(self.cx, "experience", summary, refs,
                                    speaker_id, scope_key, tags=self._norm_tags(tags),
                                    event_time=(start_time or ts), created_at=ts)
            self._set_item_meta(iid, level=level, importance=float(importance))
            self._commit("记下：" + summary[:24],
                         [{"tbl": "mc_item", "op": "insert", "row_key": iid}])
        return {"commit": self.head(), "memory_id": iid}

    def recall(self, query="", limit=5, scope_key="", touch=True, expand=True,
               half_life_days=None, min_score=_DEFAULT_MIN_SCORE, exclude=None):
        lim = max(1, int(limit))
        tq = _parse_time_query(query)
        if tq is not None:
            hits = self._time_search(tq, scope_key, lim, half_life_days)
        else:
            hits = self._search_items(query, scope_key, lim * 3, min_score=min_score,
                                      half_life_days=half_life_days, expand=expand)
        if exclude:
            hits = [h for h in hits if h["id"] not in exclude]
        hits = hits[:lim]
        for h in hits:
            if len(h["summary"]) > _SEARCH_SUMMARY_MAX:
                h["summary"] = h["summary"][:_SEARCH_SUMMARY_MAX]
        if touch and hits:
            for h in hits:
                self._record_access(h["id"], query, "recall")
        return hits

    def _time_search(self, tq, scope_key, limit, half_life_days=None):
        """按事件时间 COALESCE(NULLIF(event_time,''), created_at) 过滤 + 排序。

        含其他实词则联合 BM25 排序；纯时间 / 无词面命中则按时间倒序（再按重要性），
        绝不因「查不到」返回空诱发重复搜。沉淀不入 mc_item（N2），天然不带沉淀。
        """
        start, end, residual = tq
        conds, args = ["status='active'"], []
        if scope_key:
            conds.append("scope IN (?, '')")
            args.append(scope_key)
        sql = ("SELECT rowid, *, COALESCE(NULLIF(event_time,''), created_at) AS eff_time "
               "FROM mc_item WHERE " + " AND ".join(conds))
        half = _HALF_LIFE_DAYS if half_life_days is None else half_life_days
        inrange = []
        for r in self.cx.execute(sql, args):
            r = dict(r)
            ts = _parse_iso(r.get("eff_time"))
            if ts is not None and start <= ts < end:
                inrange.append((r, ts))
        if not inrange:
            return []
        qt = retrieval.tokenize(residual)
        if qt:
            docs = [retrieval.tokenize(r["content"] + " " + (r.get("tags") or ""))
                    for r, _ in inrange]
            scores = retrieval._bm25(qt, docs)
            scored = []
            for (r, ts), s in zip(inrange, scores):
                if s <= 0:
                    continue
                decay = _time_decay(r.get("eff_time"), half,
                                    int(self.meta_get("acc_n:" + r["id"]) or 0))
                h = self._hit(r, s * decay, match="time+word")
                h["bm25"] = round(s, 4)
                h["decay"] = round(decay, 4)
                scored.append(h)
            if scored:
                scored.sort(key=lambda x: -x["score"])
                return scored[:max(1, int(limit))]
        inrange.sort(key=lambda rt: (-rt[1], -float(self._item_meta(rt[0]["id"]).get("importance", 0.5))))
        out = []
        for r, ts in inrange[:max(1, int(limit))]:
            h = self._hit(r, 0.0, match="time")
            h["decay"] = round(_time_decay(r.get("eff_time"), half,
                                           int(self.meta_get("acc_n:" + r["id"]) or 0)), 4)
            out.append(h)
        return out

    def forget(self, memory_id, reason=""):
        memory_id = (memory_id or "").strip()
        row = self.cx.execute("SELECT scope FROM mc_item WHERE id=?", (memory_id,)).fetchone()
        if not memory_id or row is None:
            raise LedgerError("没有这条记忆：%s" % memory_id)
        with storage.tx(self.cx):
            lifecycle.forget(self.cx, memory_id, row[0], reason)
            self._commit("遗忘：" + (reason or memory_id).strip()[:24],
                         [{"tbl": "mc_item", "op": "delete", "row_key": memory_id}])
        return {"commit": self.head(), "memory_id": memory_id}

    def deny_memory(self, memory_id, said="", message_seq=0):
        memory_id = (memory_id or "").strip()
        row = self.cx.execute("SELECT scope FROM mc_item WHERE id=?", (memory_id,)).fetchone()
        if not memory_id or row is None:
            raise LedgerError("没有这条记忆：%s" % memory_id)
        with storage.tx(self.cx):
            lifecycle.downgrade(self.cx, memory_id, row[0])
            self._commit("否认：" + (said or memory_id).strip()[:24],
                         [{"tbl": "mc_item", "op": "update", "row_key": memory_id}])
        return {"commit": self.head(), "memory_id": memory_id}

    # -- 画像 --------------------------------------------------------------
    def remember_profile(self, user_id, fact, category="event", visibility="private"):
        fact = "" if fact is None else str(fact).strip()
        if not fact:
            raise LedgerError("事实不能为空")
        vis = visibility if visibility in ("private", "public") else "private"
        with storage.tx(self.cx):
            iid = items.create_item(self.cx, "profile", fact, [], user_id, "",
                                    tags="cat:%s,vis:%s" % (category, vis))
            self._commit("画像：" + fact[:24],
                         [{"tbl": "mc_item", "op": "insert", "row_key": iid}])
        return {"profile_id": iid, "commit": self.head()}

    def profiles(self, user_id="", limit=30, visibility="", scope_key=""):
        conds = ["type='profile'", "status='active'"]
        args = []
        if user_id:
            conds.append("subject_id=?")
            args.append(user_id)
        if scope_key:
            conds.append("scope IN (?, '')")
            args.append(scope_key)
        sql = ("SELECT rowid, * FROM mc_item WHERE " + " AND ".join(conds)
               + " ORDER BY created_at DESC LIMIT ?")
        args.append(max(1, int(limit)))
        out = []
        for r in self.cx.execute(sql, args):
            tags = {t.strip() for t in (r["tags"] or "").split(",")}
            vis = "public" if "vis:public" in tags else "private"
            if visibility == "public" and vis != "public":
                continue
            out.append({"id": r["id"], "fact": r["content"],
                        "category": next((t[4:] for t in tags if t.startswith("cat:")), "event"),
                        "weight": 1, "visibility": vis, "user_id": r["subject_id"],
                        "updated_at": r["updated_at"]})
        return out

    # -- 人格（self 分区） --------------------------------------------------
    def _persona_rows(self, kind=None):
        rows = []
        for r in self.cx.execute(
                "SELECT rowid, * FROM mc_item WHERE type='opinion' AND tags LIKE 'persona:%' ORDER BY rowid"):
            tags = {t.strip() for t in (r["tags"] or "").split(",")}
            k = next((t[8:] for t in tags if t.startswith("persona:")), "self")
            if kind is not None and k != kind:
                continue
            prio = next((int(t[5:]) for t in tags
                         if t.startswith("prio:") and t[5:].lstrip("-").isdigit()), 0)
            rows.append({"id": r["id"], "content": r["content"], "priority": prio, "kind": k,
                         "created_at": r["created_at"], "updated_at": r["updated_at"], "scope": r["scope"]})
        rows.sort(key=lambda x: -x["priority"])
        return rows

    def list_persona(self, kind=None):
        return self._persona_rows(kind)

    def add_persona(self, kind, content, priority=0, source="handwrite"):
        if self._restricted:
            raise LedgerError("自动写入范围内人格只读")
        content = "" if content is None else str(content).strip()
        if not content:
            raise LedgerError("设定内容不能为空")
        with storage.tx(self.cx):
            iid = items.create_item(self.cx, "opinion", content, [], "", "",
                                    tags="persona:%s,prio:%d,src:%s" % (kind or "self", int(priority), source))
            self._commit("人格新增：" + content[:24],
                         [{"tbl": "mc_item", "op": "insert", "row_key": iid}])
        return iid

    def add_persona_batch(self, batch, source="handwrite"):
        ids = []
        for it in batch or []:
            if isinstance(it, dict):
                ids.append(self.add_persona(it.get("kind", "self"), it.get("content", ""),
                                            priority=it.get("priority", 0), source=source))
            else:
                ids.append(self.add_persona("self", str(it), source=source))
        return ids

    def update_persona(self, rule_id, content=None, priority=None):
        if self._restricted:
            raise LedgerError("自动写入范围内人格只读")
        row = self.cx.execute(
            "SELECT scope, content, tags FROM mc_item WHERE id=? AND type='opinion'", (rule_id,)).fetchone()
        if row is None:
            return False
        changed = False
        with storage.tx(self.cx):
            if content is not None and str(content).strip() and str(content).strip() != row["content"]:
                revision.revise_item(self.cx, rule_id, str(content).strip(), "更新设定", row["scope"])
                changed = True
            if priority is not None:
                tags = {t.strip() for t in (row["tags"] or "").split(",")
                        if t.strip() and not t.strip().startswith("prio:")}
                tags.add("prio:%d" % int(priority))
                self.cx.execute("UPDATE mc_item SET tags=?, updated_at=? WHERE id=?",
                                (",".join(sorted(tags)), storage.now(), rule_id))
                changed = True
            if changed:
                self._commit("人格更新：" + rule_id,
                             [{"tbl": "mc_item", "op": "update", "row_key": rule_id}])
        return changed

    def remove_persona(self, rule_id):
        if self._restricted:
            raise LedgerError("自动写入范围内人格只读")
        row = self.cx.execute(
            "SELECT scope FROM mc_item WHERE id=? AND type='opinion' AND tags LIKE 'persona:%'",
            (rule_id,)).fetchone()
        if row is None:
            return False
        with storage.tx(self.cx):
            items.delete_item(self.cx, rule_id, row["scope"])
            self._commit("人格删除：" + rule_id,
                         [{"tbl": "mc_item", "op": "delete", "row_key": rule_id}])
        return True

    def persona_text(self, budget=1200):
        return "\n".join("· " + r["content"] for r in self._persona_rows())[:max(0, int(budget))]

    def _verify_persona_core_seal(self, context=""):
        # 新 Core 人格只有 self 分区，无独立 core 哨兵；无 core 即无封印可违反。
        return {"ok": True, "stored": self.meta_get("persona_core_seal")}

    # -- 坏感度 ------------------------------------------------------------
    def get_attitude(self, user_id):
        try:
            return int(self.meta_get("attitude:" + (user_id or "")) or 0)
        except (ValueError, TypeError):
            return 0

    def get_attitude_detail(self, user_id):
        return {"level": self.get_attitude(user_id),
                "reason": self.meta_get("attitude_reason:" + (user_id or ""))}

    def set_attitude(self, user_id, level, reason=""):
        try:
            lvl = int(level)
        except (ValueError, TypeError):
            raise LedgerError("坏感度只能是 0-4 的整数")
        if not 0 <= lvl <= 4:
            raise LedgerError("坏感度只能是 0-4")
        with storage.tx(self.cx):
            self.meta_set("attitude:" + user_id, lvl)
            self.meta_set("attitude_reason:" + user_id, reason or "")
            self._commit("坏感度：%s→%d" % (user_id, lvl))
        return {"level": lvl, "commit": self.head()}

    # -- 工作记忆 / 冲刷 / 压缩（新 Core 诚实简化） ------------------------
    @property
    def working_capacity(self):
        try:
            return int(self.meta_get("working_capacity") or _WORKING_CAPACITY_DEFAULT)
        except (ValueError, TypeError):
            return _WORKING_CAPACITY_DEFAULT

    @working_capacity.setter
    def working_capacity(self, value):
        self.meta_set("working_capacity", max(0, int(value)))

    def flush_plan(self):
        return []

    def flush(self, apply=False, limit=50):
        return {"applied": False, "count": 0, "plan": []}

    def plan_working_set(self, capacity=None):
        cap = self.working_capacity if capacity is None else int(capacity)
        rows = [dict(r) for r in self.cx.execute(
            "SELECT rowid, * FROM mc_item WHERE status='active' AND type NOT IN ('profile','opinion') "
            "ORDER BY created_at DESC")]
        seated = rows[:cap] if cap > 0 else rows
        keep = [{"id": r["id"], "seat": "一级", "activation": 1.0, "summary": r["content"][:50]}
                for r in seated]
        return {"occupied": len(rows), "capacity": cap, "keep": keep,
                "overflow": max(0, len(rows) - cap) if cap > 0 else 0, "promote": []}

    def rebalance_working_set(self, apply=False, capacity=None):
        plan = self.plan_working_set(capacity)
        if not apply or plan["overflow"] <= 0:
            return {"applied": False, "demoted": [], "promoted": [], "commit": self.head()}
        rows = [dict(r) for r in self.cx.execute(
            "SELECT id, scope FROM mc_item WHERE status='active' AND type NOT IN ('profile','opinion') "
            "ORDER BY created_at ASC")]
        demoted = []
        with storage.tx(self.cx):
            for r in rows[:plan["overflow"]]:
                items.archive_item(self.cx, r["id"], r["scope"])
                demoted.append(r["id"])
            self._commit("工作记忆换班：降 %d 条" % len(demoted))
        return {"applied": True, "demoted": demoted, "promoted": [], "commit": self.head()}

    def maybe_rebalance_working_set(self, cooldown=None):
        return {"applied": False, "demoted": [], "promoted": []}

    def compact(self, keep_recent=10):
        return {"compacted": False, "reason": "新 Core 提交链不做压缩",
                "commits": self.cx.execute("SELECT COUNT(*) FROM mc_mcommit").fetchone()[0],
                "head": self.head()}

    def maybe_checkpoint_wal(self, threshold=None):
        return False

    def maybe_export_daily(self, path=""):
        if path:
            self.export_markdown(path)
        return True

    @contextlib.contextmanager
    def restricted_auto_write(self):
        prev = self._restricted
        self._restricted = True
        try:
            yield self
        finally:
            self._restricted = prev

    def queue_denial_suspect(self, said, keyword="", session_id=""):
        q = self._json_meta("denial_suspects", [])
        q.append({"said": said, "keyword": keyword, "at": storage.now()})
        self.meta_set("denial_suspects", json.dumps(q[-200:], ensure_ascii=False))
        return {"queued": True}

    # -- 原文链（mc_raw_source.rowid 当 seq，显式单调计数器） --------------
    def append_message(self, role, content, session_id="", at=""):
        content = (content or "").strip()
        if not content:
            return {}
        role = (role or "user")[:16]
        if role not in _MSG_ROLES:
            role = "user"
        at = at or time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())
        with storage.tx(self.cx):
            cur_max = self.cx.execute("SELECT COALESCE(MAX(rowid),0) FROM mc_raw_source").fetchone()[0]
            seq = max(cur_max, int(self.meta_get("mc_msg_seq") or 0)) + 1
            self.meta_set("mc_msg_seq", seq)
            rid = storage.next_id(self.cx, "rs")
            digest = hashlib.sha256(("%s|%s|%s" % (role, at, content)).encode("utf-8")).hexdigest()[:32]
            self.cx.execute(
                "INSERT INTO mc_raw_source(rowid,id,content,source_type,subject_id,session_id,"
                "scope,source_time,received_at,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,'active',?)",
                (seq, rid, content, role, "", session_id or "", session_id or "", at, at, storage.now()))
        return {"id": rid, "seq": seq, "digest": digest}

    def _msg_where(self, after_seq=0, session_id=""):
        conds = ["source_type IN ('user','assistant')", "rowid > ?"]
        args = [int(after_seq or 0)]
        if session_id:
            conds.append("session_id=?")
            args.append(session_id)
        return " WHERE " + " AND ".join(conds), args

    def recent_messages(self, limit=20, after_seq=0, session_id=""):
        where, args = self._msg_where(after_seq, session_id)
        sql = ("SELECT rowid AS seq, source_type AS role, content, received_at AS at FROM mc_raw_source"
               + where + " ORDER BY rowid DESC LIMIT ?")
        args.append(max(1, int(limit)))
        return list(reversed([dict(r) for r in self.cx.execute(sql, args)]))

    def latest_message_seq(self):
        return int(self.cx.execute(
            "SELECT COALESCE(MAX(rowid),0) FROM mc_raw_source WHERE source_type IN ('user','assistant')"
        ).fetchone()[0] or 0)

    def message_sessions(self):
        return [dict(r) for r in self.cx.execute(
            "SELECT COALESCE(session_id,'') AS session_id, COUNT(*) AS n, MIN(rowid) AS first_seq, "
            "MAX(rowid) AS last_seq FROM mc_raw_source WHERE source_type IN ('user','assistant') "
            "GROUP BY COALESCE(session_id,'') ORDER BY last_seq DESC")]

    def count_messages_after(self, after_seq=0, session_id=""):
        where, args = self._msg_where(after_seq, session_id)
        return int(self.cx.execute("SELECT COUNT(*) FROM mc_raw_source" + where, args).fetchone()[0] or 0)

    def message_stats(self):
        row = self.cx.execute(
            "SELECT COUNT(*) AS n, MIN(received_at) AS since FROM mc_raw_source "
            "WHERE source_type IN ('user','assistant')").fetchone()
        return {"count": int(row["n"] or 0), "since": row["since"] or ""}

    def search_messages(self, query="", limit=10, session_id="", since="", return_meta=False):
        conds = ["source_type IN ('user','assistant')"]
        args = []
        if session_id:
            conds.append("session_id=?")
            args.append(session_id)
        if since:
            conds.append("received_at>=?")
            args.append(since)
        where = " WHERE " + " AND ".join(conds)
        total = self.cx.execute("SELECT COUNT(*) FROM mc_raw_source" + where, args).fetchone()[0]
        cap = max(1, int(limit))
        rows = [dict(r) for r in self.cx.execute(
            "SELECT rowid AS seq, source_type AS role, content, received_at AS at FROM mc_raw_source"
            + where + " ORDER BY rowid DESC LIMIT ?", args + [max(cap, 200)])]
        q = (query or "").strip()
        if q:
            qt = set(retrieval.tokenize(q))
            scored = []
            for r in rows:
                score = len(qt & set(retrieval.tokenize(r["content"]))) + (1 if q in r["content"] else 0)
                if score > 0:
                    scored.append((score, r))
            scored.sort(key=lambda x: -x[0])
            picked = [r for _, r in scored[:cap]]
        else:
            picked = rows[:cap]
        if return_meta:
            return {"rows": picked, "total": total, "scanned": len(rows),
                    "truncated": total > len(rows), "expanded": False}
        return picked

    # -- 唤起 / 渲染 -------------------------------------------------------
    def activate(self, query="", slots=DEFAULT_INJECT_SLOTS, scope_key="", user_id="master",
                 cooldown_min=25.0, with_profile=True, dry_run=False, context=None,
                 profile_visibility=""):
        query = (query or "").strip()
        slots = max(1, int(slots))
        # 纯虚词 / 短闲聊（「在吗」「嗯嗯」）切不出实词：直接空返回，绝不 fallback 硬塞
        # 最新记忆。显式空串 query="" 是 /记忆唤起 的正常 fresh 语义，不在此列（兼容旧契约）。
        if query and not retrieval.tokenize(query):
            return {"items": [], "profiles": [], "flashes": [], "route": "none", "query": query}
        now = time.time()
        cooldown = max(0.0, float(cooldown_min)) * 60.0
        hidden = self._auto_sink_ids() | self._disputed_ids()
        picked, seen, routes = [], set(), []

        def take(rows, route, cap=None):
            cap = slots if cap is None else cap
            added = 0
            for r in rows:
                if len(picked) >= cap:
                    break
                mid = r["id"]
                if mid in seen or mid in hidden or now - self._surfaced.get(mid, 0.0) < cooldown:
                    continue
                rr = dict(r)
                rr.setdefault("how", "刚刚想起")
                rr.setdefault("clues", [])
                rr["_route"] = route
                seen.add(mid)
                picked.append(rr)
                added += 1
            if added and route not in routes:
                routes.append(route)
            return added > 0

        if query:
            take(self._search_items(query, scope_key, slots * 3), "search")
        if not query and len(picked) < slots:
            take(self._fresh_items(scope_key, slots * 4, hidden), "activate")
        elif query and not picked:
            routes.append("fallback")
            if not take(self._fresh_items(scope_key, slots * 3, hidden), "fallback", cap=max(1, slots // 2)):
                routes[:] = ["fallback_blocked"]
        if picked and not dry_run:
            for r in picked:
                self._record_access(r["id"], query, r.pop("_route", "activate"))
                self._surfaced[r["id"]] = now
        else:
            for r in picked:
                r.pop("_route", None)
        profs = (self.profiles(user_id, limit=3, visibility=profile_visibility, scope_key=scope_key)
                 if with_profile else [])
        return {"items": picked, "profiles": profs, "flashes": [],
                "route": routes[0] if routes else "none", "query": query}

    @staticmethod
    def render_brief(result, max_chars=420, max_profiles=2, max_item=80, stats=None):
        return _render_brief(result, max_chars, max_profiles, max_item, stats, human_ago=_human_ago)

    # -- 观测 / 导出 / 自检 ------------------------------------------------
    def access_history(self, memory_id="", limit=20):
        log = self._json_meta("access_log", [])
        if memory_id:
            log = [e for e in log if e.get("memory_id") == memory_id]
        return log[-max(1, int(limit)):]

    def history(self, limit=20):
        return [{"id": r["id"], "message": r["message"], "rows": r["rows"]} for r in self.cx.execute(
            "SELECT id, message, (SELECT COUNT(*) FROM mc_commit_row rr WHERE rr.commit_id=m.id) AS rows "
            "FROM mc_mcommit m ORDER BY rowid DESC LIMIT ?", (max(1, int(limit)),))]

    def stats(self):
        def n(sql):
            return self.cx.execute(sql).fetchone()[0]
        active = n("SELECT COUNT(*) FROM mc_item WHERE status='active'")
        archived = n("SELECT COUNT(*) FROM mc_item WHERE status='archived'")
        by_level = {}
        for r in self.cx.execute("SELECT id FROM mc_item"):
            lv = self._item_meta(r["id"]).get("level", "day")
            by_level[lv] = by_level.get(lv, 0) + 1
        return {"head": self.head(), "created_seq": self.max_created_seq(),
                "schema_version": storage.MC_SCHEMA_VERSION,
                "commits": n("SELECT COUNT(*) FROM mc_mcommit"),
                "memories": n("SELECT COUNT(*) FROM mc_item"),
                "by_grade": {GRADES[0]: archived, GRADES[1]: active, GRADES[2]: 0},
                "by_level": by_level, "working_capacity": self.working_capacity,
                "clues": 0, "links": n("SELECT COUNT(*) FROM mc_relation"),
                "profiles": n("SELECT COUNT(*) FROM mc_item WHERE type='profile'"),
                "accesses": len(self._json_meta("access_log", [])),
                "db_bytes": os.path.getsize(self.db_path) if self.db_path and os.path.exists(self.db_path) else 0,
                "denials": len(self._json_meta("denial_suspects", [])),
                "proposals": n("SELECT COUNT(*) FROM mc_proposal"),
                "anchors": n("SELECT COUNT(*) FROM mc_item_source"),
                "status_marks": n("SELECT COUNT(*) FROM mc_item WHERE verified IS NOT NULL")}

    def dump_jsonl(self, path=""):
        path = path or "memory_core_dump.jsonl"
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            for tbl in ("mc_item", "mc_raw_source", "mc_relation", "mc_revision",
                        "mc_mcommit", "mc_commit_row", "mc_proposal", "mc_legacy_map"):
                for r in self.cx.execute("SELECT * FROM %s" % tbl):
                    f.write(json.dumps({"table": tbl, "row": dict(r)}, ensure_ascii=False) + "\n")
        return path

    def export_markdown(self, path=""):
        path = path or "记忆账本.md"
        st = self.stats()
        lines = ["# 记忆账本（新 Core）", "",
                 "HEAD %s · 提交 %d · 认知 %d 条" % (st["head"] or "（空）", st["commits"], st["memories"]), ""]
        for r in self.cx.execute("SELECT id, type, content FROM mc_item ORDER BY rowid"):
            lines.append("- [%s/%s] %s" % (r["id"], r["type"], r["content"]))
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write("\n".join(lines) + "\n")
        return path

    def health_check(self, export_path=""):
        problems = []
        integrity = self.cx.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            problems.append("完整性校验失败：%s" % integrity)
        fk = self.cx.execute("PRAGMA foreign_key_check").fetchall()
        if fk:
            problems.append("外键悬空 %d 处" % len(fk))
        export_ok = False
        if export_path:
            try:
                self.export_markdown(export_path)
                export_ok = True
            except Exception as e:
                problems.append("导出失败：%r" % e)
        return {"ok": not problems, "stats": self.stats(),
                "message_chain": {"count": self.message_stats()["count"], "ok": True},
                "export_ok": export_ok, "problems": problems}

    def close(self):
        # cx 由 main.py 持有并关闭（self._core_cx），门面不重复关。
        pass
