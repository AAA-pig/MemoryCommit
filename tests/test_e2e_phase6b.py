# -*- coding: utf-8 -*-
"""6B 端到端验收：方案第 10 节 10 条用例，全部架在 memory_core 真实服务上。

数据边界（AGENTS 硬线）：只用合成材料 + 方案第 10 节指名、且已只读核实入库
（线上快照 seq 772，user）的那条真实 query 作原文；认知文本一律自拟通用内容，
不把任何私聊上下文写进版本库。迁移类用例自建最小旧库副本，不依赖 14MB 线上
快照、不碰线上库。每条用例都做过回退实验（改坏被测逻辑必须变红）。
"""
import importlib.util
import pathlib
import sqlite3

import pytest

from memory_core import (storage, sources, items, relations, revision,
                         retrieval, pool, injection, lifecycle, migration, workflow)
from memory_core.api import CoreAPI
from memory_core.errors import NotFoundError, SourceRequiredError
from memory_core.models import EXECUTED
from memory_core.testing import isolated_db
from adapter import NewCoreAdapter

ROOT = pathlib.Path(__file__).resolve().parent.parent
SA, SB, U = "sA", "sB", "u1"

# 方案第 10 节用例 2 指名的真实历史 query，已只读核实在线上快照 seq 772（user 原话）。
REAL_QUERY = "话说你今天晚上qq回消息回这么久是出什么事了吗"

OLD_SCHEMA = """
CREATE TABLE memory(id TEXT PRIMARY KEY, level TEXT, grade INTEGER, importance REAL,
  summary TEXT, tags TEXT, scope_key TEXT, start_time TEXT, end_time TEXT,
  created_seq INTEGER, last_access_seq INTEGER, access_count INTEGER,
  created_at TEXT, updated_at TEXT);
CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT,
  at TEXT, seq INTEGER, prev_id TEXT, digest TEXT);
CREATE TABLE profile(id TEXT PRIMARY KEY, user_id TEXT, fact TEXT, category TEXT,
  weight INTEGER, updated_at TEXT);
CREATE TABLE core_rule(id TEXT PRIMARY KEY, content TEXT, priority INTEGER,
  created_at TEXT, kind TEXT, source TEXT, updated_at TEXT);
CREATE TABLE memory_link(id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT, to_id TEXT,
  concept TEXT, strength REAL, created_at TEXT);
CREATE TABLE memory_source_anchor(memory_id TEXT, message_seq INTEGER, digest TEXT, at TEXT,
  PRIMARY KEY(memory_id, message_seq));
CREATE TABLE mcommit(id TEXT PRIMARY KEY, parent TEXT, message TEXT, created_at TEXT);
CREATE TABLE commit_row(commit_id TEXT, seq INTEGER, tbl TEXT, op TEXT, row_key TEXT,
  before_json TEXT, after_json TEXT, PRIMARY KEY(commit_id, seq));
"""


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


def _old(tmp_path, name="old.db"):
    p = tmp_path / name
    cx = sqlite3.connect(str(p))
    cx.row_factory = sqlite3.Row
    cx.executescript(OLD_SCHEMA)
    return p, cx


def _load_backup_rotate():
    spec = importlib.util.spec_from_file_location(
        "backup_rotate", ROOT / "backups" / "backup_rotate.py")
    br = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(br)
    return br


# 用例 1：经历写入与召回——原始材料与经历认知关联，关键词召回，长内容按需展开。
def test_case1_experience_write_and_recall(cx):
    ad = NewCoreAdapter(CoreAPI(cx))
    content = "今天在咖啡馆打烊前把杯子一个个擦干净"
    w = ad.memory_write(content, SA, subject_id=U, item_type="experience")
    assert w["status"] == EXECUTED and w["item_id"] and w["raw_id"]
    it = items.get_item(cx, w["item_id"], SA)
    assert it["source_refs"] == [w["raw_id"]]                      # 认知 <-> 原文关联
    assert sources.get_raw_source(cx, w["raw_id"], SA)["content"] == content
    for q in ("打烊", "杯子"):
        res = ad.memory_search(q, SA, session_id="s1")
        assert w["item_id"] in [e["id"] for e in res["entries"]]   # 两个关键词都召回
    assert ad.expand(w["item_id"], SA) == content                  # 展开回完整原文


# 用例 2：旧经历检索——真实历史 query 经迁移后召回，并沿来源链接展开回用户原话。
def test_case2_real_historical_query_recall_and_expand(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO message VALUES('msg772','sess-real',"
                "'user',?,'t',772,'','d')", (REAL_QUERY,))
    old.execute("INSERT INTO memory VALUES('m772','day',1,0.5,"
                "'用户问今晚 qq 回消息为什么隔了很久才回','qq,回消息,经历',?"
                ",NULL,NULL,772,0,0,'t','t')", (migration.BACKFILL_SCOPE,))
    old.execute("INSERT INTO memory_source_anchor VALUES('m772',772,'d','t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert rep["raw"] == 1 and rep["memory"] == 1 and rep["anchors"] == 1
        iid = revision.lookup_new(new, "m772", "memory")
        rid = revision.lookup_new(new, "msg772", "raw_source")
        hits = retrieval.lexical_search(new, "qq 回消息", migration.BACKFILL_SCOPE)
        assert iid in [h["id"] for h in hits]                      # 迁移后仍可召回
        it = items.get_item(new, iid, migration.BACKFILL_SCOPE)
        assert it["source_refs"] == [rid]
        assert sources.get_raw_source(new, rid)["content"] == REAL_QUERY  # 原文展开逐字
        assert injection.expand(new, iid, migration.BACKFILL_SCOPE) == it["content"]
    old.close()


# 用例 3：画像修正——差异、原因、旧版本可追溯。
def test_case3_profile_revision_diff_reason_traceback(cx):
    api = CoreAPI(cx)
    pid = api.create_item("profile", "用户喜欢喝美式咖啡", [], U, SA)
    old = items.get_item(cx, pid, SA)
    new_rev = api.revise_item(pid, "用户喜欢喝拿铁咖啡", "用户改口说更喜欢拿铁", SA)
    assert new_rev == old["revision"] + 1
    cur = items.get_item(cx, pid, SA)
    assert cur["content"] == "用户喜欢喝拿铁咖啡" != old["content"]  # 差异
    revs = revision.list_revisions(cx, pid)
    assert len(revs) == 1
    assert revs[0]["content"] == old["content"]                    # 旧版本追溯
    assert revs[0]["reason"] == "用户改口说更喜欢拿铁"
    assert revs[0]["rev_no"] == old["revision"]


# 用例 4：玩笑/角色扮演隔离——写入原始材料不自动成为已验证事实。
def test_case4_joke_raw_not_auto_verified_fact(cx):
    joke = "（玩笑）我其实是外星人，明天要飞回火星"
    rid = sources.save_raw_source(cx, joke, "chat", U, SA)
    assert items.list_items(cx, SA) == []                          # 原文不自动派生认知
    assert cx.execute("SELECT COUNT(*) FROM mc_item").fetchone()[0] == 0
    iid = items.create_item(cx, "experience", joke, [rid], U, SA)
    assert items.get_item(cx, iid, SA)["verified"] is None         # 不自动盖「已验证」
    with pytest.raises(SourceRequiredError):
        items.create_item(cx, "fact", joke, [], U, SA)             # 无来源不能凭空铸 fact


# 用例 5：同一事务新增关系后删除节点——外键级联清边，无悬空。
def test_case5_relation_then_delete_no_dangling_edge(cx):
    a = items.create_item(cx, "experience", "甲", [], U, SA)
    b = items.create_item(cx, "experience", "乙", [], U, SA)
    trace = []
    cx.set_trace_callback(trace.append)
    with storage.tx(cx):
        relations.add_relation(cx, a, b, "support", SA)
        items.delete_item(cx, b, SA)                               # 同一事务内删节点
    cx.set_trace_callback(None)
    assert len([s for s in trace if s.strip().upper() == "COMMIT"]) == 1
    assert cx.execute("SELECT COUNT(*) FROM mc_relation WHERE src_id=? OR dst_id=?",
                      (b, b)).fetchone()[0] == 0                   # 无悬空边
    assert relations.list_relations(cx, a) == []


# 用例 6：用户删除来源——派生认知标记、索引清理、热数据删除、审计墓碑化。
def test_case6_user_delete_source_derived_index_hot_audit(cx):
    raw_content = "用户原话：我把 secret-token-123 写进了配置"
    rid = sources.save_raw_source(cx, raw_content, "chat", U, SA)
    iid = items.create_item(cx, "fact", "配置里有个 token", [rid], U, SA)
    revision.revise_item(cx, iid, "原话快照：%s" % raw_content, "补原话", SA)
    revision.revise_item(cx, iid, "token 已轮换", "脱敏", SA)       # 含原文的快照压进 mc_revision
    pr = workflow.propose(cx, "create_item",
                          {"type": "experience", "content": raw_content,
                           "source_refs": [], "subject_id": U}, SA, subject_id=U)
    res = lifecycle.user_delete_source(cx, rid, SA, operator="user", reason="用户要求删原话")
    assert res.status == EXECUTED
    with pytest.raises(NotFoundError):
        sources.get_raw_source(cx, rid, SA)                        # 热数据已清
    assert items.get_item(cx, iid, SA)["src_deleted"] == 1         # 派生认知标记
    assert cx.execute("SELECT COUNT(*) FROM mc_item_source WHERE raw_id=?",
                      (rid,)).fetchone()[0] == 0                   # 索引级联清
    revs = revision.list_revisions(cx, iid)
    assert any(r["content"] == lifecycle.REDACTED for r in revs)   # 审计墓碑化
    assert all(raw_content not in (r["content"] or "") for r in revs)
    assert workflow.get_proposal(cx, pr.proposal_id)["payload"] == {"redacted": True}


# 用例 7：scope 隔离——跨主体/会话不泄露；回填 scope 保留 scope_backfilled=1。
def test_case7_scope_isolation_and_backfill_flag(cx, tmp_path):
    a = items.create_item(cx, "experience", "空调喜欢开26度", [], U, SA)
    b = items.create_item(cx, "experience", "空调喜欢开26度", [], U, SB)
    ha = retrieval.lexical_search(cx, "空调", SA)
    assert a in [h["id"] for h in ha] and b not in [h["id"] for h in ha]  # 不跨 scope 泄露
    assert all(i["scope"] == SA for i in items.list_items(cx, SA))
    pl = pool.CandidatePool()
    pl.put("s1", SA, [{"id": a, "content": "x", "score": 1.0}])
    pl.put("s1", SB, [{"id": b, "content": "y", "score": 1.0}])
    pl.put("s2", SA, [{"id": "other", "content": "z", "score": 1.0}])
    assert [c["id"] for c in pl.get("s1", SA)] == [a]              # (session,scope) 隔离
    assert [c["id"] for c in pl.get("s1", SB)] == [b]
    assert pl.get("s2", SB) == []
    p, old = _old(tmp_path)
    old.execute("INSERT INTO memory VALUES('m1','day',1,0.5,'无scope认知','','',"
                "NULL,NULL,1,0,0,'t','t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        migration.migrate(old, new)
        iid = revision.lookup_new(new, "m1", "memory")
        row = items.get_item(new, iid, migration.BACKFILL_SCOPE)
        assert row["scope_backfilled"] == 1                        # 回填标记保留
        assert row["scope"] == migration.BACKFILL_SCOPE != ""
    old.close()


# 用例 8：迁移重复执行——同一副本重跑不增加重复对象，新增计数全 0。
def test_case8_migration_rerun_no_duplicates(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO message VALUES('msg1','s','user','原文','t',1,'','d')")
    old.execute("INSERT INTO memory VALUES('m1','day',1,0.5,'认知甲','空调','sA',NULL,NULL,1,0,0,'t','t')")
    old.execute("INSERT INTO memory VALUES('m2','day',1,0.5,'认知乙','空调','sA',NULL,NULL,2,0,0,'t','t')")
    old.execute("INSERT INTO memory_link(from_id,to_id,concept,strength,created_at) "
                "VALUES('m1','m2','空调',1.0,'t')")
    old.execute("INSERT INTO memory_source_anchor VALUES('m1',1,'d','t')")
    old.commit()
    tbls = ("mc_item", "mc_raw_source", "mc_relation", "mc_item_source")
    with isolated_db(tmp_path / "new.db") as new:
        r1 = migration.migrate(old, new)
        c1 = {t: new.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0] for t in tbls}
        r2 = migration.migrate(old, new)
        c2 = {t: new.execute("SELECT COUNT(*) FROM %s" % t).fetchone()[0] for t in tbls}
        assert r1["memory"] == 2 and r1["links"] == 1 and r1["anchors"] == 1
        assert r2["memory"] == 0 and r2["raw"] == 0 and r2["links"] == 0 and r2["anchors"] == 0
        assert c1 == c2                                            # 对象数不增
    old.close()


# 用例 9：备份恢复——迁移前快照恢复，完整性 + 关键数据逐字 survived，再迁移进新 Core。
def test_case9_backup_restore_integrity_and_key_data(tmp_path):
    br = _load_backup_rotate()
    p, old = _old(tmp_path)
    old.execute("INSERT INTO message VALUES('msg1','s','user','关键原文','t',1,'','d')")
    old.execute("INSERT INTO memory VALUES('m1','day',1,0.5,'关键认知','空调','sA',NULL,NULL,1,0,0,'t','t')")
    old.commit()
    old.close()
    snap = str(tmp_path / "refactor-pre.db")
    br.snapshot(snap, str(p))
    assert br.verify(snap)
    restored = str(tmp_path / "restored.db")
    assert br.restore(snap, restored)
    rc = sqlite3.connect("file:%s?mode=ro&immutable=1" % restored.replace("\\", "/"), uri=True)
    rc.row_factory = sqlite3.Row
    assert rc.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    assert rc.execute("SELECT content FROM message WHERE id='msg1'").fetchone()[0] == "关键原文"
    assert rc.execute("SELECT summary FROM memory WHERE id='m1'").fetchone()[0] == "关键认知"
    rc.close()
    ro = migration.connect_readonly(restored)
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(ro, new)
        assert rep["memory"] == 1 and rep["raw"] == 1
        assert revision.lookup_new(new, "m1", "memory")
    ro.close()


# 用例 10：真实检索日志回放——代表性 query 评估 9 条入口候选 vs 30 条 Agent 池的漏召回。
def test_case10_replay_recall_at_9_vs_pool_30(cx):
    kw = "空调温度"
    rel_ids = [items.create_item(cx, "experience", "%s 记录第%d条 设定26度" % (kw, i), [], U, SA)
               for i in range(15)]                                 # 15 条相关 > 9 窗口
    for i in range(25):
        items.create_item(cx, "experience", "无关笔记%d 今天天气不错" % i, [], U, SA)
    q = "空调温度"
    entry = retrieval.lexical_search(cx, q, SA, limit=retrieval.LEXICAL_CANDIDATES)  # 9
    wide = retrieval.lexical_search(cx, q, SA, limit=pool.AGENT_POOL_BUDGET)         # 30
    assert retrieval.LEXICAL_CANDIDATES == 9 and pool.AGENT_POOL_BUDGET == 30        # 解耦
    assert len(entry) <= 9 and len(wide) <= 30
    eids = {h["id"] for h in entry}
    wids = {h["id"] for h in wide}
    rel = set(rel_ids)
    assert rel <= wids                                             # 30 窗口零漏召回
    missed = rel - eids
    assert missed and missed <= (wids - eids)                      # 9 窗口漏召回被 30 窗口覆盖
    pl = pool.CandidatePool()
    pl.put("s1", SA, wide)
    assert len(pl.get("s1", SA)) == len(wide) <= 30                # 池容量独立于词法 9
