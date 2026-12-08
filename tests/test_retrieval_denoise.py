# -*- coding: utf-8 -*-
"""检索降噪 + 图谱召回：停用词过滤 / min_score 门槛 / 纯虚词不注入 / 时间衰减 / mc_relation 一跳。

每条断言真实落地，且做过回退实验（改坏被测逻辑必红，还原 sha256 逐字一致）。
数据边界：全部 tmp 库，绝不碰线上库与正式 .db；不动 schema；不触包导入兼容逻辑。
"""
import pytest
from datetime import datetime, timezone, timedelta

import adapter
from adapter import NewCoreEngine
from memory_core import storage, relations
from memory_core.testing import isolated_db

SA, SB = "sA", "sB"


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


@pytest.fixture
def eng(cx, tmp_path):
    return NewCoreEngine(cx, db_path=str(tmp_path / "mc.db"))


def _ago(days):
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()


def _ahead(days):
    return (datetime.now(timezone.utc) + timedelta(days=days)).isoformat()


# == 1. tokenize 停用词过滤（retrieval.py）==================================

def test_tokenize_single_stopwords_dropped():
    assert adapter.retrieval.tokenize("在吗") == []          # 23 单字虚词
    assert adapter.retrieval.tokenize("嗯嗯") == []
    assert adapter.retrieval.tokenize("你我他的") == []


def test_tokenize_both_stopword_bigram_dropped():
    assert adapter.retrieval.tokenize("的我") == []          # 24-25 两字皆虚词
    toks = adapter.retrieval.tokenize("空调在吗")
    assert "在吗" not in toks and "空调" in toks and "调在" in toks


def test_tokenize_one_stopword_bigram_kept():
    toks = adapter.retrieval.tokenize("我的空调")
    assert "的空" in toks and "我的" not in toks and "空调" in toks   # 25 AND 语义
    assert "26" in adapter.retrieval.tokenize("空调26")               # 21 ASCII 不受影响


# == 2. min_score 门槛（adapter._search_items / recall）=====================

def test_search_min_score_blocks_weak(eng):
    for i in range(50):
        eng.remember("空调设定%d" % i, scope_key=SA)          # 词面撞分 ~0.03 < 0.15
    assert eng._search_items("空调", SA, 10) == []            # 347 默认门槛拦截
    assert len(eng._search_items("空调", SA, 10, min_score=0.0)) == 10


def test_search_strong_hit_passes(eng):
    eng.remember("空调维修手册", scope_key=SA)
    hits = eng._search_items("空调", SA, 10)
    assert len(hits) == 1 and hits[0]["score"] >= 0.15        # 347 实词高分放行


def test_recall_min_score_default(eng):
    for i in range(50):
        eng.remember("空调设定%d" % i, scope_key=SA)
    assert eng.recall("空调", scope_key=SA, touch=False) == []        # 449 默认 0.15
    assert eng.recall("空调", scope_key=SA, min_score=0.0, touch=False)


# == 3. activate 纯虚词不注入 / 空串 fresh 兼容 =============================

def test_activate_pure_stopword_no_inject(eng):
    for i in range(3):
        eng.remember("经历%d" % i, scope_key=SA)
    for q in ("在吗", "嗯嗯"):
        r = eng.activate(q, scope_key=SA, slots=3, dry_run=True)
        assert r["route"] == "none" and r["items"] == []      # 803-804 绝不 fallback


def test_activate_empty_query_fresh(eng):
    for i in range(3):
        eng.remember("经历%d" % i, scope_key=SA)
    r = eng.activate("", scope_key=SA, slots=2, dry_run=True)
    assert r["route"] == "activate" and r["items"]            # 803 query and 守卫


def test_activate_real_query_search(eng):
    eng.remember("空调维修手册", scope_key=SA)
    r = eng.activate("空调", scope_key=SA, slots=3, dry_run=True)
    assert r["route"] == "search" and r["items"]              # 803 实词正常检索


# == 4. _parse_iso / _time_decay  helpers ===================================

def test_parse_iso_bad_inputs():
    assert adapter._parse_iso("") is None                     # 45-46
    assert adapter._parse_iso(None) is None
    assert adapter._parse_iso("不是日期") is None              # 49-50


def test_parse_iso_naive_as_utc():
    assert adapter._parse_iso("2026-01-01T00:00:00") == \
        adapter._parse_iso("2026-01-01T00:00:00+00:00")        # 51-52 朴素串按 UTC


def test_time_decay_fresh_and_unparsable():
    assert adapter._time_decay(storage.now()) > 0.999         # 68 新鲜≈1
    assert adapter._time_decay("") == 1.0                     # 59-60
    assert adapter._time_decay("xyz") == 1.0


def test_time_decay_old_and_future():
    assert 0.24 < adapter._time_decay(_ago(60)) < 0.26        # 68 60天≈0.25
    assert adapter._time_decay(_ahead(10)) == 1.0             # 67 未来 age 钳到 0


def test_time_decay_access_boost_and_cap():
    old = _ago(60)
    d0 = adapter._time_decay(old, access_count=0)
    d1 = adapter._time_decay(old, access_count=1000)
    assert d1 > d0                                            # 66 常想起忘得慢
    assert 0.74 < d1 < 0.77                                   # 66 上限 5 倍 → 0.5^0.4


def test_time_decay_bad_access_count():
    old = _ago(60)
    assert adapter._time_decay(old, access_count="abc") == \
        adapter._time_decay(old, access_count=0)              # 63-64 异常→n=0


def test_time_decay_custom_half_life():
    assert 0.49 < adapter._time_decay(_ago(60), half_life_days=60) < 0.51   # 65


# == 5. _search_items 时间衰减接入 ==========================================

def test_search_items_decay_applied(eng, cx):
    old = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    eng.remember("空调安装指南", scope_key=SA)
    cx.execute("UPDATE mc_item SET created_at=? WHERE id=?", (_ago(60), old))
    cx.commit()
    hits = {h["id"]: h for h in eng._search_items("空调", SA, 10, min_score=0.0)}
    assert hits[old]["decay"] < 0.3                           # 337-341 旧记忆衰减
    assert abs(hits[old]["score"] - hits[old]["bm25"] * hits[old]["decay"]) < 0.01  # 339


def test_search_items_custom_half_life(eng, cx):
    mid = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    cx.execute("UPDATE mc_item SET created_at=? WHERE id=?", (_ago(60), mid))
    cx.commit()
    h = eng._search_items("空调", SA, 10, min_score=0.0, half_life_days=60)[0]
    assert 0.45 < h["decay"] < 0.55                           # 332 自定义半衰期


# == 6. _expand_graph 一跳邻接 ==============================================

def test_graph_expand_new_neighbor(eng, cx):
    a = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    b = eng.remember("冰箱除霜技巧", scope_key=SA)["memory_id"]   # 无「空调」词面
    relations.add_relation(cx, a, b, "support", SA)
    hits = {h["id"]: h for h in eng._search_items("空调", SA, 10, min_score=0.0)}
    assert hits[b]["match"] == "graph:support"                # 377-382 扩展召回
    assert hits[b]["clue_boost"] == 0.35 and hits[b]["bm25"] == 0.0


def test_graph_boost_existing_neighbor(eng, cx):
    a = eng.remember("空调" * 10, scope_key=SA)["memory_id"]      # 高分种子
    b = eng.remember("空调" + "无关填充" * 100, scope_key=SA)["memory_id"]  # 弱词面命中
    relations.add_relation(cx, a, b, "support", SA)
    hits = {h["id"]: h for h in eng._search_items("空调", SA, 10, min_score=0.0)}
    assert hits[b]["match"] == "direct+graph"                 # 372-376 邻接加分
    assert hits[b]["clue_boost"] == 0.35


def test_graph_skip_archived_neighbor(eng, cx):
    a = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    b = eng.remember("冰箱除霜技巧", scope_key=SA)["memory_id"]
    relations.add_relation(cx, a, b, "support", SA)
    cx.execute("UPDATE mc_item SET status='archived' WHERE id=?", (b,))
    cx.commit()
    ids = [h["id"] for h in eng._search_items("空调", SA, 10, min_score=0.0)]
    assert b not in ids                                       # 364-365 归档邻居跳过


def test_graph_skip_cross_scope_neighbor(eng, cx):
    a = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    b = eng.remember("空调冰箱一体机", scope_key=SB)["memory_id"]
    rel = storage.next_id(cx, "rel")                          # 绕过 add_relation 同 scope 闸
    cx.execute("INSERT INTO mc_relation(id,src_id,dst_id,kind,created_at) VALUES(?,?,?,?,?)",
               (rel, a, b, "support", storage.now()))
    cx.commit()
    ids = [h["id"] for h in eng._search_items("空调", SA, 10, min_score=0.0)]
    assert b not in ids                                       # 367-368 跨会话邻居跳过


def test_graph_expand_false(eng, cx):
    a = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    b = eng.remember("冰箱除霜技巧", scope_key=SA)["memory_id"]
    relations.add_relation(cx, a, b, "support", SA)
    ids = [h["id"] for h in eng._search_items("空调", SA, 10, min_score=0.0, expand=False)]
    assert b not in ids                                       # 344 expand 开关


def test_graph_bidirectional_edge(eng, cx):
    a = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    c = eng.remember("冰箱除霜技巧", scope_key=SA)["memory_id"]
    relations.add_relation(cx, c, a, "support", SA)           # src=c dst=a，种子 a 走 src 侧
    hits = {h["id"]: h for h in eng._search_items("空调", SA, 10, min_score=0.0)}
    assert hits[c]["match"] == "graph:support"                # 360 双向取邻居


def test_recall_expand_false(eng, cx):
    a = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    b = eng.remember("冰箱除霜技巧", scope_key=SA)["memory_id"]
    relations.add_relation(cx, a, b, "support", SA)
    ids = [h["id"] for h in eng.recall("空调", scope_key=SA, expand=False,
                                       min_score=0.0, touch=False)]
    assert b not in ids                                       # 452 recall 透传 expand


def test_recall_half_life_passthrough(eng, cx):
    mid = eng.remember("空调维修手册", scope_key=SA)["memory_id"]
    cx.execute("UPDATE mc_item SET created_at=? WHERE id=?", (_ago(60), mid))
    cx.commit()
    h = eng.recall("空调", scope_key=SA, min_score=0.0, half_life_days=60, touch=False)[0]
    assert 0.45 < h["decay"] < 0.55                           # 451 recall 透传半衰期
