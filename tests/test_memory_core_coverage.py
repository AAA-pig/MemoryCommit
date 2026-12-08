# -*- coding: utf-8 -*-
"""memory_core 覆盖率补齐：门面 / 错误分支 / 过滤分支 / 防御守卫 / 迁移边界。

每条都断言真实 DB 落地或真实异常，且做过回退实验（改坏被测分支必红，还原 sha256 一致）。
injection 的 budget_exhausted 在生产常量下不可达（CHAT_BUDGET 1016 > CHAT_SLOTS 3 × 单条
上限 270 = 810；TASK 2033 > 5 × 270 = 1350），用 monkeypatch 收紧预算真实触发该防御守卫，
不删逻辑、不写假断言。数据边界：全部 isolated_db 落 tmp，绝不碰线上库或旧系统库。
"""
import sqlite3

import pytest

from memory_core import (storage, sources, items, relations, revision, retrieval,
                         injection, workflow, migration, permissions, lifecycle)
from memory_core.api import CoreAPI
from memory_core.errors import NotFoundError, MemoryCoreError
from memory_core.testing import isolated_db

SA, SB, U = "sA", "sB", "u1"


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


def _src(cx, content="原文", scope=SA, subject=U):
    return sources.save_raw_source(cx, content, "chat", subject, scope)


def _item(cx, content="经历", scope=SA, type="experience", subject=U, tags=""):
    return items.create_item(cx, type, content, [], subject, scope, tags=tags)


# -- CoreAPI 门面：每个未覆盖方法经 API 真实调用并核对落地 ----------------------

def test_core_api_raw_facade(cx):
    api = CoreAPI(cx)
    rid = api.save_raw_source("打烊擦杯", "chat", U, SA)
    assert api.get_raw_source(rid)["content"] == "打烊擦杯"          # api.py:14
    assert api.get_raw_source(rid, SA)["id"] == rid
    assert [r["id"] for r in api.list_raw_sources(SA)] == [rid]      # api.py:17
    assert api.list_raw_sources(SB) == []


def test_core_api_item_facade(cx):
    api = CoreAPI(cx)
    iid = api.create_item("experience", "空调26度", [], U, SA)
    assert api.get_item(iid, SA)["content"] == "空调26度"
    assert api.archive_item(iid, SA) is True                         # api.py:30
    assert api.get_item(iid, SA)["status"] == "archived"
    assert api.list_items(SA, status="archived")[0]["id"] == iid


def test_core_api_relation_revision_facade(cx):
    api = CoreAPI(cx)
    a = api.create_item("experience", "A", [], U, SA)
    b = api.create_item("experience", "B", [], U, SA)
    rel = api.add_relation(a, b, "support", SA)                      # api.py:34
    dep = api.check_dependencies(a)                                  # api.py:37
    assert rel in [r["id"] for r in dep["relations"]]
    assert api.revise_item(a, "A2", "修正", SA) == 2
    api.map_legacy("m1", a, "memory")                                # api.py:43
    assert api.lookup_new("m1", "memory") == a                       # api.py:46


def test_core_api_budget_permission_facade(cx):
    api = CoreAPI(cx)
    rid = api.save_raw_source("原文", "chat", U, SA)
    api.create_item("fact", "abcd", [rid], U, SA)
    assert api.stats(SA)["fact"]["active_n"] == 1                    # api.py:50
    assert api.is_escalated(U, "delete") is False                    # api.py:53
    permissions.record_rejection(cx, U, "delete")
    permissions.record_rejection(cx, U, "delete")
    assert api.is_escalated(U, "delete") is True


def test_core_api_proposal_facade(cx):
    api = CoreAPI(cx)
    iid = api.create_item("experience", "待删", [], U, SA)
    p = api.propose("delete_item", {"item_id": iid}, SA, subject_id=U)
    pid = p.proposal_id
    assert api.get_proposal(pid)["op_kind"] == "delete_item"         # api.py:66
    assert [r["id"] for r in api.list_proposals(SA)] == [pid]        # api.py:69
    assert api.list_proposals(SA, status="pending")[0]["id"] == pid
    res = api.cancel_proposal(pid, operator="user", reason="不要了")  # api.py:63
    assert res.status == "rejected"
    assert api.get_proposal(pid)["status"] == "cancelled"


# -- items：非法类型 / 悬空来源 / 过滤分支 / src_deleted -----------------------

def test_create_item_unknown_type(cx):
    with pytest.raises(ValueError, match="unknown item type"):
        items.create_item(cx, "bogus", "x", [], U, SA)               # items.py:10


def test_create_item_dangling_source(cx):
    with pytest.raises(NotFoundError, match="source"):
        items.create_item(cx, "fact", "x", ["rs_ghost"], U, SA)      # items.py:16


def test_list_items_type_and_subject_filters(cx):
    _item(cx, "经历A", type="experience", subject="u1")
    _item(cx, "观点B", type="opinion", subject="u2")
    _item(cx, "经历C", type="experience", subject="u2")
    exp = items.list_items(cx, SA, type="experience")                # items.py:47-48
    assert {d["content"] for d in exp} == {"经历A", "经历C"}
    u2 = items.list_items(cx, SA, subject_id="u2")                   # items.py:53-54
    assert {d["content"] for d in u2} == {"观点B", "经历C"}
    both = items.list_items(cx, SA, type="experience", subject_id="u2")
    assert [d["content"] for d in both] == ["经历C"]


def test_set_src_deleted(cx):
    iid = _item(cx, "派生")
    assert items.set_src_deleted(cx, iid, SA) is True                # items.py:74-77
    assert items.get_item(cx, iid, SA)["src_deleted"] == 1
    assert items.set_src_deleted(cx, "it_ghost", SA) is False
    assert items.set_src_deleted(cx, iid, SB) is False               # scope 隔离


# -- relations：悬空端点 / remove_relation -----------------------------------

def test_add_relation_dangling(cx):
    a = _item(cx, "A")
    with pytest.raises(NotFoundError):
        relations.add_relation(cx, a, "it_ghost", "support", SA)     # relations.py:10
    with pytest.raises(NotFoundError):
        relations.add_relation(cx, "it_ghost", a, "support", SA)


def test_remove_relation(cx):
    a = _item(cx, "A")
    b = _item(cx, "B")
    rel = relations.add_relation(cx, a, b, "support", SA)
    assert relations.remove_relation(cx, rel) is True                # relations.py:18-20
    assert relations.list_relations(cx, a) == []
    assert relations.remove_relation(cx, rel) is False               # 再删 rowcount 0


# -- sources：subject_id / status 过滤分支 -----------------------------------

def test_list_raw_sources_filters(cx):
    r1 = _src(cx, "甲", subject="u1")
    r2 = _src(cx, "乙", subject="u2")
    lifecycle.invalidate_source(cx, r2, SA)                          # status -> invalid
    assert [r["id"] for r in sources.list_raw_sources(cx, SA, subject_id="u1")] == [r1]   # 41-42
    assert [r["id"] for r in sources.list_raw_sources(cx, SA, status="active")] == [r1]   # 44-45
    assert [r["id"] for r in sources.list_raw_sources(cx, SA, status="invalid")] == [r2]


# -- storage：tx 异常回滚分支 ------------------------------------------------

def test_tx_rollback_on_error(cx):
    with pytest.raises(RuntimeError, match="boom"):
        with storage.tx(cx):
            cx.execute("INSERT INTO mc_meta(k,v) VALUES('rb','1')")
            raise RuntimeError("boom")
    assert not cx.in_transaction                                     # ROLLBACK 结束事务
    assert cx.execute("SELECT v FROM mc_meta WHERE k='rb'").fetchone() is None   # storage.py:91-93


# -- retrieval：空 docs 的 BM25 守卫 -----------------------------------------

def test_bm25_empty_docs(cx):
    assert retrieval._bm25(["空调"], []) == []                        # retrieval.py:23
    assert retrieval.lexical_search(cx, "空调", "empty_scope") == []


# -- revision：修订不存在对象 ------------------------------------------------

def test_revise_missing_item(cx):
    with pytest.raises(NotFoundError):
        revision.revise_item(cx, "it_ghost", "新", "因", SA)          # revision.py:11


# -- injection：预算耗尽防御守卫（收紧预算真实触发，生产常量下不可达）------------

def test_injection_single_budget_exhausted(cx, monkeypatch):
    monkeypatch.setattr(injection, "CHAT_BUDGET", 50)
    c = {"id": "it1", "content": "x" * 240, "score": 1.0}
    res = injection.select(cx, [c], SA, mode="chat")
    assert res["entries"] == []
    assert res["rejected"] == [{"id": "it1", "reason": "budget_exhausted"}]   # injection.py:77-78


def test_injection_group_budget_exhausted(cx, monkeypatch):
    monkeypatch.setattr(injection, "CHAT_BUDGET", 50)
    cands = [{"id": "it%d" % i, "content": "x" * 240, "score": 1.0, "conflict_group": "g"}
             for i in range(2)]
    res = injection.select(cx, cands, SA, mode="chat")
    assert res["entries"] == []
    assert {r["id"] for r in res["rejected"]} == {"it0", "it1"}
    assert all(r["reason"] == "budget_exhausted" for r in res["rejected"])    # injection.py:61-63


# -- workflow：低风险 op 直接执行 / unknown op 守卫 / get/cancel 错误分支 --------

def test_workflow_low_risk_save_raw(cx):
    r = workflow.propose(cx, "save_raw_source",
                         {"content": "原文", "source_type": "chat", "subject_id": U}, SA)
    assert r.status == "executed"
    assert sources.get_raw_source(cx, r.item_id, SA)["content"] == "原文"      # workflow.py:23


def test_workflow_low_risk_add_relation(cx):
    a = _item(cx, "A")
    b = _item(cx, "B")
    r = workflow.propose(cx, "add_relation", {"src_id": a, "dst_id": b, "kind": "support"}, SA)
    assert r.status == "executed"
    assert r.item_id in [x["id"] for x in relations.list_relations(cx, a)]     # workflow.py:27


def test_workflow_low_risk_archive(cx):
    iid = _item(cx, "可归档")
    r = workflow.propose(cx, "archive_item", {"item_id": iid}, SA)
    assert r.status == "executed" and r.item_id == iid
    assert items.get_item(cx, iid, SA)["status"] == "archived"                 # workflow.py:29-30


def test_workflow_low_risk_revise(cx):
    iid = _item(cx, "旧")
    r = workflow.propose(cx, "revise_item",
                         {"item_id": iid, "content": "新", "reason": "修正"}, SA)
    assert r.status == "executed" and r.item_id == iid
    assert items.get_item(cx, iid, SA)["content"] == "新"                      # workflow.py:32-34
    assert items.get_item(cx, iid, SA)["revision"] == 2


def test_workflow_execute_unknown_op(cx):
    with pytest.raises(MemoryCoreError, match="unknown op_kind"):
        workflow._execute(cx, "bogus_op", {}, SA)                             # workflow.py:42


def test_workflow_get_missing_proposal(cx):
    with pytest.raises(NotFoundError):
        workflow.get_proposal(cx, "pr_ghost")                                 # workflow.py:74


def test_workflow_cancel_already_decided(cx):
    iid = _item(cx, "x")
    p = workflow.propose(cx, "archive_item", {"item_id": iid}, SA)            # 已 executed
    with pytest.raises(MemoryCoreError, match="already"):
        workflow.cancel_proposal(cx, p.proposal_id)                           # workflow.py:107


# -- migration：无 memory 表兜底 / profile 迁移 / 悬空 link / 跨 scope link ------

def _old_db(tmp_path, schema, name="old.db"):
    p = tmp_path / name
    cx = sqlite3.connect(str(p))
    cx.row_factory = sqlite3.Row
    cx.executescript(schema)
    return p, cx


def test_auto_sink_exclusion_no_memory_table(tmp_path):
    p, old = _old_db(tmp_path, "CREATE TABLE message(id TEXT PRIMARY KEY, seq INTEGER);")
    assert migration.auto_sink_exclusion(old) == set()                        # migration.py:36
    old.close()


_PROFILE_SCHEMA = """
CREATE TABLE profile(id TEXT PRIMARY KEY, user_id TEXT, fact TEXT, category TEXT,
  weight INTEGER, updated_at TEXT);
"""


def test_profile_migrated_backfilled(tmp_path):
    p, old = _old_db(tmp_path, _PROFILE_SCHEMA)
    old.execute("INSERT INTO profile VALUES('p1','u9','怕冷','preference',1,'t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert rep["profile"] == 1 and rep["backfilled"] == 1                 # migration.py:152-158
        iid = revision.lookup_new(new, "p1", "profile")
        row = items.get_item(new, iid, migration.BACKFILL_SCOPE)
        assert row["type"] == "profile" and row["content"] == "怕冷"
        assert row["subject_id"] == "u9" and row["scope_backfilled"] == 1
    old.close()


_MEM_LINK_SCHEMA = """
CREATE TABLE memory(id TEXT PRIMARY KEY, level TEXT, grade INTEGER, importance REAL,
  summary TEXT, tags TEXT, scope_key TEXT, start_time TEXT, end_time TEXT,
  created_seq INTEGER, last_access_seq INTEGER, access_count INTEGER,
  created_at TEXT, updated_at TEXT);
CREATE TABLE memory_link(id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT, to_id TEXT,
  concept TEXT, strength REAL, created_at TEXT);
"""


def _mem(cx, mid, summary, scope="sA", seq=1, tags=""):
    cx.execute("INSERT INTO memory VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
               (mid, "day", 1, 0.5, summary, tags, scope, None, None, seq, 0, 0, "t", "t"))


def test_link_dangling_and_cross_scope_skipped(tmp_path):
    p, old = _old_db(tmp_path, _MEM_LINK_SCHEMA)
    _mem(old, "m1", "甲", scope="sA", seq=1)
    _mem(old, "m2", "乙", scope="sA", seq=2)
    _mem(old, "m3", "丙", scope="sB", seq=3)
    old.execute("INSERT INTO memory_link(from_id,to_id,concept,strength,created_at) "
                "VALUES('m1','m2','同scope',1.0,'t')")
    old.execute("INSERT INTO memory_link(from_id,to_id,concept,strength,created_at) "
                "VALUES('m1','ghost','悬空',1.0,'t')")
    old.execute("INSERT INTO memory_link(from_id,to_id,concept,strength,created_at) "
                "VALUES('m1','m3','跨scope',1.0,'t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert rep["links"] == 1                          # 悬空(181)+跨scope(184)各跳过一条
        rels = new.execute("SELECT src_id,dst_id,kind FROM mc_relation").fetchall()
        assert len(rels) == 1 and rels[0]["kind"] == "同scope"
    old.close()
