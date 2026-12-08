# -*- coding: utf-8 -*-
"""adapter.py 覆盖率补齐：ToolAdapter / NewCoreAdapter / NewCoreEngine 未覆盖业务分支。

每条断言真实落地或真实异常/文案，且做过回退实验（改坏被测分支必红，还原 sha256 一致）。
不触碰已同步线上真身的包导入兼容逻辑（adapter.py:17-30）。health_check 完整性失败用
故障注入（受控 cx 代理）真实触发守卫，不删防御逻辑。数据边界：全部 tmp 库，绝不碰线上库。
"""
import pytest

import adapter
from adapter import ToolAdapter, NewCoreAdapter, NewCoreEngine
from ledger_core import LedgerError
from memory_core import storage, items, sources
from memory_core.api import CoreAPI
from memory_core.errors import NotFoundError
from memory_core.models import EXECUTED
from memory_core.testing import isolated_db

SA, SB, U = "sA", "sB", "u1"


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


@pytest.fixture
def eng(cx, tmp_path):
    return NewCoreEngine(cx, db_path=str(tmp_path / "mc.db"))


@pytest.fixture
def led(tmp_path):
    import ledger as L
    l = L.Ledger(str(tmp_path / "old.db"))
    yield l
    l.close()


def _mid(write_out):
    return write_out.split("已写入 ")[1].split("（")[0]


# == ToolAdapter（旧 Ledger 门面）============================================

def test_tool_write_tag_variants(led):
    ad = ToolAdapter(led)
    assert ad.memory_write("列表标签", tags=["空调", "温度"]).startswith("已写入")   # 49
    out = ad.memory_write("内部标记", tags="type:auto_sink,空调")                     # 55-56
    assert "不参与连边建图" in out
    assert ad.memory_write("非法标签", tags=123).startswith("已写入")                 # 53
    assert ad.memory_write(None).startswith("没写进去")                               # 46-47


def test_tool_search_no_hit(led):
    assert ToolAdapter(led).memory_search("不存在关键词").startswith("账本里没有")     # 66


def test_tool_forget_deny(led):
    ad = ToolAdapter(led)
    assert ad.memory_forget(None).startswith("没删掉")                                # 72-73
    assert ad.memory_deny(None, why="x").startswith("没标上")                         # 81-82
    mid = _mid(ad.memory_write("可否认"))
    assert ad.memory_deny(mid, why="记错了").startswith("已标记")                      # 77-80,83-84


def test_tool_profile_edges(led):
    ad = ToolAdapter(led)
    assert ad.memory_profile("怕冷", visibility="bogus").startswith("没记住：visibility")  # 89
    assert ad.memory_profile(None).startswith("没记住")                               # 97-98


def test_tool_persona_edges(led):
    ad = ToolAdapter(led)
    assert ad.memory_persona("list").startswith("还没有任何自我设定")                  # 107
    pid = ad.memory_persona("add", content="我是助手").split("已新增自我设定 ")[1].split("（")[0]
    assert ad.memory_persona("update", id=pid, content="我是冷静助手").startswith("已更新")  # 114-123
    assert ad.memory_persona("update", id=pid).startswith("没说要改什么")              # 120-121
    assert ad.memory_persona("update", id="ghost", content="x").startswith("没改成")   # 124
    assert ad.memory_persona("remove", id=pid).startswith("已删除")                    # 125-128
    assert ad.memory_persona("remove", id="ghost").startswith("没删掉：设定")          # 129
    assert ad.memory_persona("bogus").startswith("不认识的 action")                    # 130
    assert ad.memory_persona("update", id=None).startswith("没完成")                   # 131-132


# == NewCoreAdapter（4 个未覆盖生命周期方法）==================================

def test_new_core_adapter_lifecycle(cx):
    ad = NewCoreAdapter(CoreAPI(cx))
    w = ad.memory_write("普通遗忘", SA, subject_id=U)
    ad.memory_forget(w["item_id"], SA, "记错了")                                      # 168
    with pytest.raises(NotFoundError):
        items.get_item(cx, w["item_id"], SA)
    w2 = ad.memory_write("可否认", SA, subject_id=U)
    ad.memory_deny(w2["item_id"], SA)                                                 # 171
    assert items.get_item(cx, w2["item_id"], SA)["verified"] == "downgraded"
    pid = ad.core.create_item("profile", "旧画像", [], U, SA)
    assert ad.revise_profile(pid, "新画像", "修正", SA) == 2                          # 174
    w3 = ad.memory_write("待删原文", SA, subject_id=U)
    res = ad.user_delete_source(w3["raw_id"], SA, operator="user")                    # 177
    assert res.status == EXECUTED
    with pytest.raises(NotFoundError):
        sources.get_raw_source(cx, w3["raw_id"], SA)


# == NewCoreEngine：基础助手 / 标签 / JSON 兜底 ===============================

def test_engine_schema_version(eng):
    assert eng.schema_version() == storage.MC_SCHEMA_VERSION                          # 222


def test_engine_norm_tags_variants(eng):
    r1 = eng.remember("列表标签", tags=["空调", "温度"], scope_key=SA)                 # 242
    assert items.get_item(eng.cx, r1["memory_id"], SA)["tags"] == "空调,温度"
    r2 = eng.remember("非法标签", tags=123, scope_key=SA)                              # 246
    assert items.get_item(eng.cx, r2["memory_id"], SA)["tags"] == ""


def test_engine_json_meta_invalid(eng):
    eng.meta_set("access_log", "{not json")
    assert eng.access_history() == []                                                 # 253-254


def test_engine_access_history_filter(eng):
    r = eng.remember("空调温度", scope_key=SA)
    eng.recall("空调", scope_key=SA)
    h = eng.access_history()
    assert h and h[-1]["how"] == "recall"                                             # 762,765
    hf = eng.access_history(memory_id=r["memory_id"])                                 # 763-764
    assert hf and all(e["memory_id"] == r["memory_id"] for e in hf)
    assert eng.access_history(memory_id="ghost") == []


# == NewCoreEngine：remember / recall / forget / deny 错误与锚 =================

def test_engine_remember_errors_and_anchor(eng):
    with pytest.raises(LedgerError):
        eng.remember("")                                                              # 341
    with pytest.raises(LedgerError):
        eng.remember("x", anchor_seq=-1)                                              # 344
    m = eng.append_message("user", "原文锚")
    r = eng.remember("锚定经历", anchor_seq=m["seq"], scope_key=SA)                    # 347-351
    assert items.get_item(eng.cx, r["memory_id"], SA)["source_refs"]


def test_engine_recall_empty_and_exclude(eng):
    a = eng.remember("空调温度甲", scope_key=SA)
    eng.remember("空调温度乙", scope_key=SA)
    assert eng.recall("", scope_key=SA) == []                                         # 280
    hits = eng.recall("空调", scope_key=SA, exclude=[a["memory_id"]])                  # 364
    assert hits and all(h["id"] != a["memory_id"] for h in hits)


def test_engine_forget_deny_missing(eng):
    with pytest.raises(LedgerError):
        eng.forget("ghost")                                                           # 375
    with pytest.raises(LedgerError):
        eng.deny_memory("ghost")                                                      # 386


# == NewCoreEngine：画像 =====================================================

def test_engine_profile_facade(eng):
    with pytest.raises(LedgerError):
        eng.remember_profile("master", "")                                            # 397
    eng.remember_profile("master", "怕冷", category="preference", visibility="public")
    eng.remember_profile("master", "喜热", category="event", visibility="private")
    ps = eng.profiles("master")                                                       # 420-424
    assert len(ps) == 2
    pub = eng.profiles("master", visibility="public")                                 # 422-423
    assert len(pub) == 1 and pub[0]["visibility"] == "public"
    assert pub[0]["category"] == "preference"


# == NewCoreEngine：人格 =====================================================

def test_engine_persona_kind_filter(eng):
    a = eng.add_persona("self", "我是助手", priority=3)
    eng.add_persona("core", "核心设定", priority=1)
    rows = eng.list_persona("self")                                                   # 438
    assert [r["id"] for r in rows] == [a]


def test_engine_persona_empty_and_batch(eng):
    with pytest.raises(LedgerError):
        eng.add_persona("self", "")                                                   # 454
    ids = eng.add_persona_batch([{"kind": "self", "content": "批量A", "priority": 2}, "批量B"])  # 463-470
    assert len(ids) == 2
    assert items.get_item(eng.cx, ids[1], "")["content"] == "批量B"


def test_engine_persona_update_remove_missing(eng):
    a = eng.add_persona("self", "我是助手", priority=1)
    assert eng.update_persona(a, priority=9) is True                                  # 485-490
    assert eng.list_persona("self")[0]["priority"] == 9
    assert eng.update_persona("ghost") is False                                       # 478
    assert eng.remove_persona("ghost") is False                                       # 503


def test_engine_persona_restricted(eng):
    a = eng.add_persona("self", "我是助手")
    with eng.restricted_auto_write():                                                 # 603-608
        assert eng._restricted is True
        with pytest.raises(LedgerError):
            eng.add_persona("self", "x")                                              # 451
        with pytest.raises(LedgerError):
            eng.update_persona(a, content="y")                                        # 474
        with pytest.raises(LedgerError):
            eng.remove_persona(a)                                                     # 498
    assert eng._restricted is False


# == NewCoreEngine：坏感度 / 工作名额 =========================================

def test_engine_attitude_edges(eng):
    eng.meta_set("attitude:u", "notint")
    assert eng.get_attitude("u") == 0                                                 # 521-522
    with pytest.raises(LedgerError):
        eng.set_attitude("u", "abc")                                                  # 531-532
    with pytest.raises(LedgerError):
        eng.set_attitude("u", 9)                                                      # 534


def test_engine_working_capacity_invalid(eng):
    eng.meta_set("working_capacity", "notint")
    assert eng.working_capacity == adapter._WORKING_CAPACITY_DEFAULT                  # 546-547


def test_engine_working_set_plan_rebalance(eng):
    for i in range(4):
        eng.remember("经历%d" % i, scope_key=SA)
    eng.working_capacity = 2                                                          # 551
    assert eng.working_capacity == 2
    plan = eng.plan_working_set()                                                     # 560-567
    assert plan["occupied"] == 4 and plan["capacity"] == 2
    assert len(plan["keep"]) == 2 and plan["overflow"] == 2
    rb = eng.rebalance_working_set(apply=True)                                        # 571-583
    assert rb["applied"] and len(rb["demoted"]) == 2
    assert not eng.rebalance_working_set(apply=False)["applied"]                      # 572-573
    assert eng.flush_plan() == []                                                     # 554
    assert eng.flush()["applied"] is False                                            # 557
    assert eng.compact()["compacted"] is False                                        # 589


def test_engine_queue_denial_and_close(eng):
    assert eng.queue_denial_suspect("记错了", keyword="空调")["queued"] is True        # 611-614
    assert eng._json_meta("denial_suspects", [])[-1]["said"] == "记错了"
    eng.close()                                                                       # 837


# == NewCoreEngine：原文链 ===================================================

def test_engine_append_message_edges(eng):
    assert eng.append_message("user", "") == {}                                       # 620
    assert eng.append_message("user", "   ") == {}
    r = eng.append_message("bogus_role", "内容")                                       # 623
    row = eng.cx.execute("SELECT source_type FROM mc_raw_source WHERE id=?", (r["id"],)).fetchone()
    assert row[0] == "user"


def test_engine_recent_messages(eng):
    eng.append_message("user", "甲", session_id="s1")
    eng.append_message("assistant", "乙", session_id="s1")
    rm = eng.recent_messages(limit=10)                                                # 646-650
    assert len(rm) == 2 and rm[0]["seq"] < rm[1]["seq"]
    assert rm[0]["content"] == "甲"


def test_engine_search_messages_filters(eng):
    eng.append_message("user", "空调开几度", session_id="s1", at="2026-01-01T00:00:00")
    eng.append_message("user", "空调26度", session_id="s2", at="2026-01-05T00:00:00")
    s1 = eng.search_messages("空调", session_id="s1")                                  # 677-678
    assert len(s1) == 1 and s1[0]["content"] == "空调开几度"
    since = eng.search_messages("空调", since="2026-01-02T00:00:00")                   # 680-681
    assert len(since) == 1 and since[0]["content"] == "空调26度"
    assert len(eng.search_messages("")) == 2                                          # 699,703
    assert eng.search_messages("空调", return_meta=True)["total"] == 2


# == NewCoreEngine：唤起路由 =================================================

def test_engine_activate_fresh_route(eng):
    for i in range(3):
        eng.remember("经历%d" % i, scope_key=SA)
    r = eng.activate("", scope_key=SA, slots=2, dry_run=True)                          # 739,297-315
    assert r["route"] == "activate" and len(r["items"]) == 2


def test_engine_fresh_items_limit_break(eng):
    # 直接验 _fresh_items 的 break：隐藏项最旧（落在 SQL LIMIT 窗口外），
    # SQL LIMIT = limit + len(hidden) = 3 全取到非隐藏行，break 必须截到 limit=2。
    # 去掉 break 会返回 3 条 → 红。（经 activate 测会被 take 的 cap 遮住，故直测。）
    hidden = eng.remember("空调自动沉淀", tags="type:auto_sink", scope_key=SA)["memory_id"]
    for i in range(5):
        eng.remember("经历%d" % i, scope_key=SA)
    out = eng._fresh_items(SA, 2, {hidden})                                            # 314
    assert len(out) == 2


def test_engine_activate_cap_break(eng):
    for i in range(4):
        eng.remember("空调设定%d" % i, scope_key=SA)
    r = eng.activate("空调", scope_key=SA, slots=1, dry_run=True)                      # 721
    assert len(r["items"]) == 1


def test_engine_auto_sink_hidden(eng):
    eng.remember("空调自动沉淀", tags="type:auto_sink", scope_key=SA)
    assert eng._auto_sink_ids()                                                       # 322
    r = eng.activate("空调", scope_key=SA, slots=3, dry_run=True)                      # 724 hidden
    assert r["items"] == []


def test_engine_activate_cooldown_skip(eng):
    eng.remember("空调温度", scope_key=SA)
    r1 = eng.activate("空调", scope_key=SA, slots=3, cooldown_min=25.0)
    assert r1["items"]
    r2 = eng.activate("空调", scope_key=SA, slots=3, cooldown_min=25.0)                # 724 cooldown
    assert r2["items"] == []


def test_engine_activate_fallback(eng):
    assert eng.activate("zzzz", scope_key=SA, dry_run=True)["route"] == "fallback_blocked"  # 741-743
    eng.remember("空调温度", scope_key=SA)
    r = eng.activate("zzzz", scope_key=SA, dry_run=True)                               # 741-742
    assert r["route"] == "fallback" and r["items"]


# == NewCoreEngine：自检 =====================================================

def test_engine_health_ok_and_export_fail(eng, tmp_path):
    h = eng.health_check()
    assert h["ok"] and h["problems"] == []
    d = tmp_path / "adir"
    d.mkdir()
    h2 = eng.health_check(export_path=str(d))                                         # 829-830
    assert not h2["ok"] and any("导出失败" in p for p in h2["problems"])


def test_engine_health_fk_violation(eng):
    eng.cx.execute("PRAGMA foreign_keys=OFF")
    eng.cx.execute("INSERT INTO mc_item_source(item_id,raw_id) VALUES('ghost_item','ghost_raw')")
    h = eng.health_check()                                                            # 823
    assert any("外键悬空" in p for p in h["problems"])


def test_engine_health_integrity_fail(eng):
    real = eng.cx

    class _BadIntegrity:
        def execute(self, sql, *a):
            if sql.strip().upper().startswith("PRAGMA INTEGRITY_CHECK"):
                class _R:
                    def fetchone(self):
                        return ("corrupt page 5",)
                return _R()
            return real.execute(sql, *a)

        def __getattr__(self, n):
            return getattr(real, n)

    eng.cx = _BadIntegrity()
    h = eng.health_check()                                                            # 820
    assert any("完整性校验失败" in p for p in h["problems"])
