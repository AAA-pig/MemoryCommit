"""6A 旧→新只读迁移：盘点 / 映射 / scope 补标 / 沉淀排除 / 双向追溯 / 幂等 / 副本演练。

只读打开旧库（mode=ro），绝不写旧库、不碰线上库、不动旧版本常量。
自动沉淀（auto_sink_exclusion）严格不入 mc_item，只保留原文，并逐条定位原文区间。
scope 缺失补标 scope_backfilled=1，scope 填 BACKFILL_SCOPE（不留空串）。
core_rule 与 mcommit/commit_row 提交链一并迁移保留（不动旧 SCHEMA_VERSION）。
整个迁移包在单个外层事务里（storage.tx 可重入），两万行也只同步一次磁盘。
重复执行幂等：已映射的 legacy_id / 已存在的 link/anchor/commit 一律跳过，新增计数归零。
"""
import re
import shutil
import sqlite3
import pathlib

from . import storage, sources, items, relations, revision

AUTO_SINK_MARKERS = {"type:auto_sink", "自动沉淀"}  # 与旧 auto_sink_ids 同源
BACKFILL_SCOPE = "123:FriendMessage:1000000000"     # scope 缺失时的补标目标值


def connect_readonly(path):
    uri = pathlib.Path(path).resolve().as_uri() + "?mode=ro"
    cx = sqlite3.connect(uri, uri=True)
    cx.row_factory = sqlite3.Row
    return cx


def _tables(cx):
    return {r[0] for r in cx.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def auto_sink_exclusion(old_cx):
    """按规则重算沉淀排除清单：SQL 缩范围 + Python 完整标签精确判定。"""
    out = set()
    if "memory" not in _tables(old_cx):
        return out
    for r in old_cx.execute(
            "SELECT id, tags FROM memory WHERE tags LIKE ? OR tags LIKE ?",
            ("%type:auto_sink%", "%自动沉淀%")):
        tags = {t.strip() for t in (r["tags"] or "").split(",")}
        if tags & AUTO_SINK_MARKERS:
            out.add(r["id"])
    return out


def inventory(old_cx):
    have = _tables(old_cx)

    def n(tbl):
        return old_cx.execute("SELECT COUNT(*) FROM %s" % tbl).fetchone()[0] if tbl in have else 0

    scope_missing = old_cx.execute(
        "SELECT COUNT(*) FROM memory WHERE scope_key IS NULL OR TRIM(scope_key)=''"
    ).fetchone()[0] if "memory" in have else 0
    return {
        "memory": n("memory"), "message": n("message"), "profile": n("profile"),
        "core_rule": n("core_rule"), "memory_link": n("memory_link"),
        "memory_source_anchor": n("memory_source_anchor"),
        "mcommit": n("mcommit"), "commit_row": n("commit_row"),
        "scope_missing": scope_missing,
        "auto_sink_excluded": len(auto_sink_exclusion(old_cx)),
    }


def _mark_backfilled(cx, tbl, new_id):
    cx.execute("UPDATE %s SET scope_backfilled=1 WHERE id=?" % tbl, (new_id,))


def _old_created(r):
    """旧行时间原样保留：优先 created_at；profile 无该列则退 updated_at（不丢时间）。"""
    if "created_at" in r.keys():
        return r["created_at"]
    return r["updated_at"] if "updated_at" in r.keys() else None


def _locate_sink(old_cx, mid, summary, seq_to_raw):
    """沉淀原文定位：有 anchor seq 按序号范围；否则摘要片段匹配；都不中进人工待核。"""
    seqs = [r["message_seq"] for r in old_cx.execute(
        "SELECT message_seq FROM memory_source_anchor WHERE memory_id=? ORDER BY message_seq",
        (mid,))] if "memory_source_anchor" in _tables(old_cx) else []
    if seqs:
        return {"legacy_id": mid, "method": "seq", "seq_range": [min(seqs), max(seqs)],
                "raw_ids": [seq_to_raw[s] for s in seqs if s in seq_to_raw]}
    # 沉淀摘要形如「自动沉淀：折叠 N 条原文…开头是「<原文开头>」…」，
    # 真正原文在 「」 内，取它做片段；无引号则退回摘要本身。
    m = re.search(r"「([^」]+)」", summary or "")
    frag = (m.group(1) if m else (summary or ""))[:12].strip()
    if frag and "message" in _tables(old_cx):
        ss = [r["seq"] for r in old_cx.execute(
            "SELECT seq FROM message WHERE content LIKE ? ORDER BY seq", ("%" + frag + "%",))]
        if ss:
            return {"legacy_id": mid, "method": "fragment", "seq_range": [min(ss), max(ss)],
                    "raw_ids": [seq_to_raw[s] for s in ss if s in seq_to_raw]}
    return {"legacy_id": mid, "method": "manual", "seq_range": None, "raw_ids": []}


def migrate(old_cx, new_cx):
    storage.init_schema(new_cx)
    exclusion = auto_sink_exclusion(old_cx)
    have = _tables(old_cx)
    report = {"raw": 0, "memory": 0, "profile": 0, "core_rule": 0,
              "mcommit": 0, "commit_row": 0, "links": 0, "anchors": 0,
              "backfilled": 0, "auto_sink_skipped": 0,
              "auto_sink_located": [], "auto_sink_manual": []}
    seq_to_raw = {}

    with storage.tx(new_cx):  # 单外层事务：服务层 tx 可重入复用，末尾只同步一次
        if "message" in have:
            for r in old_cx.execute("SELECT * FROM message ORDER BY seq"):
                new_id = revision.lookup_new(new_cx, r["id"], "raw_source")
                if new_id is None:
                    new_id = sources.save_raw_source(
                        new_cx, r["content"], "chat", "", BACKFILL_SCOPE,
                        session_id=r["session_id"], source_time=r["at"])
                    _mark_backfilled(new_cx, "mc_raw_source", new_id)
                    revision.map_legacy(new_cx, r["id"], new_id, "raw_source")
                    report["raw"] += 1
                    report["backfilled"] += 1
                seq_to_raw[r["seq"]] = new_id

        if "memory" in have:
            for r in old_cx.execute("SELECT * FROM memory ORDER BY created_seq"):
                if r["id"] in exclusion:
                    # 严格不入 mc_item：只保留原文 + 逐条定位，幂等靠 auto_sink 映射
                    if revision.lookup_new(new_cx, r["id"], "auto_sink") is None:
                        loc = _locate_sink(old_cx, r["id"], r["summary"], seq_to_raw)
                        revision.map_legacy(new_cx, r["id"],
                                            loc["raw_ids"][0] if loc["raw_ids"] else "", "auto_sink")
                        report["auto_sink_skipped"] += 1
                        if loc["method"] == "manual":
                            report["auto_sink_manual"].append(loc)
                        else:
                            report["auto_sink_located"].append(loc)
                    continue
                new_id = revision.lookup_new(new_cx, r["id"], "memory")
                if new_id is None:
                    backfilled = r["scope_key"] is None or str(r["scope_key"]).strip() == ""
                    scope = BACKFILL_SCOPE if backfilled else r["scope_key"]
                    new_id = items.create_item(new_cx, "experience", r["summary"], [], "",
                                               scope, tags=r["tags"],
                                               created_at=r["created_at"],
                                               event_time=(r["start_time"] or r["created_at"]))
                    if backfilled:
                        _mark_backfilled(new_cx, "mc_item", new_id)
                        report["backfilled"] += 1
                    revision.map_legacy(new_cx, r["id"], new_id, "memory")
                    report["memory"] += 1
                if "memory_source_anchor" in have:
                    for a in old_cx.execute(
                            "SELECT message_seq FROM memory_source_anchor WHERE memory_id=?",
                            (r["id"],)):
                        raw = seq_to_raw.get(a["message_seq"])
                        if raw:
                            cur = new_cx.execute(
                                "INSERT OR IGNORE INTO mc_item_source(item_id,raw_id) VALUES(?,?)",
                                (new_id, raw))
                            report["anchors"] += cur.rowcount  # 已存在不计新增

        if "profile" in have:
            for r in old_cx.execute("SELECT * FROM profile"):
                if revision.lookup_new(new_cx, r["id"], "profile") is None:
                    new_id = items.create_item(new_cx, "profile", r["fact"], [],
                                               r["user_id"], BACKFILL_SCOPE,
                                               created_at=_old_created(r))
                    _mark_backfilled(new_cx, "mc_item", new_id)
                    revision.map_legacy(new_cx, r["id"], new_id, "profile")
                    report["profile"] += 1
                    report["backfilled"] += 1

        if "core_rule" in have:
            for r in old_cx.execute("SELECT * FROM core_rule"):
                if revision.lookup_new(new_cx, r["id"], "core_rule") is None:
                    new_id = items.create_item(new_cx, "opinion", r["content"], [], "",
                                               BACKFILL_SCOPE, tags="persona:" + (r["kind"] or "self"),
                                               created_at=_old_created(r))
                    _mark_backfilled(new_cx, "mc_item", new_id)
                    revision.map_legacy(new_cx, r["id"], new_id, "core_rule")
                    report["core_rule"] += 1
                    report["backfilled"] += 1

        if "memory_link" in have:
            # 预载映射/scope/已存在边，避免每条 link 多次 SELECT（万级边提速）
            mem_map = {r["legacy_id"]: r["new_id"] for r in new_cx.execute(
                "SELECT legacy_id,new_id FROM mc_legacy_map WHERE kind='memory'")}
            scope_of = {r["id"]: r["scope"] for r in new_cx.execute("SELECT id,scope FROM mc_item")}
            rel_set = {(r["src_id"], r["dst_id"], r["kind"]) for r in new_cx.execute(
                "SELECT src_id,dst_id,kind FROM mc_relation")}
            for r in old_cx.execute("SELECT * FROM memory_link"):
                src = mem_map.get(r["from_id"])
                dst = mem_map.get(r["to_id"])
                if not (src and dst):
                    continue
                scope = scope_of.get(src)
                if scope is None or scope != scope_of.get(dst):
                    continue  # 跨 scope 不连边
                key = (src, dst, r["concept"])
                if key in rel_set:
                    continue  # 已存在不计新增（幂等）
                rel = storage.next_id(new_cx, "rel")
                new_cx.execute("INSERT INTO mc_relation(id,src_id,dst_id,kind,created_at) "
                               "VALUES(?,?,?,?,?)", (rel, src, dst, r["concept"], storage.now()))
                rel_set.add(key)
                report["links"] += 1

        if "mcommit" in have:
            for r in old_cx.execute("SELECT * FROM mcommit"):
                cur = new_cx.execute(
                    "INSERT OR IGNORE INTO mc_mcommit(id,parent,message,created_at) VALUES(?,?,?,?)",
                    (r["id"], r["parent"], r["message"], r["created_at"]))
                report["mcommit"] += cur.rowcount
        if "commit_row" in have:
            for r in old_cx.execute("SELECT * FROM commit_row"):
                cur = new_cx.execute(
                    "INSERT OR IGNORE INTO mc_commit_row(commit_id,seq,tbl,op,row_key,"
                    "before_json,after_json) VALUES(?,?,?,?,?,?,?)",
                    (r["commit_id"], r["seq"], r["tbl"], r["op"], r["row_key"],
                     r["before_json"], r["after_json"]))
                report["commit_row"] += cur.rowcount
    return report


def drill(old_path, work_dir):
    """副本恢复演练：复制旧库到工作目录，在副本上迁移并核对，原库只读不动。"""
    work = pathlib.Path(work_dir)
    work.mkdir(parents=True, exist_ok=True)
    copy = work / "old_copy.db"
    shutil.copy(str(old_path), str(copy))
    old_cx = connect_readonly(copy)
    inv = inventory(old_cx)
    new_path = work / "new.db"
    new_cx = storage.connect(new_path)
    rep = migrate(old_cx, new_cx)
    expected_memory = inv["memory"] - inv["auto_sink_excluded"]
    ok = (rep["memory"] == expected_memory and rep["raw"] == inv["message"]
          and rep["core_rule"] == inv["core_rule"] and rep["mcommit"] == inv["mcommit"]
          and rep["commit_row"] == inv["commit_row"])
    old_cx.close()
    new_cx.close()
    return {"inventory": inv, "report": rep, "ok": ok,
            "got_memory": rep["memory"], "got_raw": rep["raw"]}
