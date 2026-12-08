import pytest

from memory_core import storage, sources, items, retrieval, pool, injection
from memory_core.testing import isolated_db

SA, SB, U = "sA", "sB", "u1"


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


def _item(cx, content, scope=SA, tags=""):
    return items.create_item(cx, "experience", content, [], U, scope, tags=tags)


def test_lexical_rank_limit_scope(cx):
    for i in range(12):
        _item(cx, "空调温度设定 %d" % i)
    _item(cx, "空调温度设定 99", scope=SB)
    hits = retrieval.lexical_search(cx, "空调", SA)
    assert 0 < len(hits) <= retrieval.LEXICAL_CANDIDATES == 9
    assert all(h["scope"] == SA for h in hits)
    assert [h["score"] for h in hits] == sorted((h["score"] for h in hits), reverse=True)
    assert retrieval.lexical_search(cx, "", SA) == []
    assert all(h["scope"] == SB for h in retrieval.lexical_search(cx, "空调", SB))


def test_pool_session_scope_isolation():
    p = pool.CandidatePool()
    p.put("s1", SA, [{"id": "a"}])
    p.put("s2", SA, [{"id": "b"}])
    p.put("s1", SB, [{"id": "c"}])
    assert [c["id"] for c in p.get("s1", SA)] == ["a"]
    assert [c["id"] for c in p.get("s2", SA)] == ["b"]
    assert [c["id"] for c in p.get("s1", SB)] == ["c"]
    assert p.get("s3", SA) == []


def test_pool_ttl_cleanup():
    t = [0.0]
    p = pool.CandidatePool(ttl=10.0, clock=lambda: t[0])
    p.put("s1", SA, [{"id": "a"}])
    t[0] = 5.0
    assert p.get("s1", SA) == [{"id": "a"}]
    t[0] = 11.0
    assert p.get("s1", SA) == []          # 到期即清
    p.put("s1", SA, [{"id": "b"}])
    t[0] = 30.0
    p.cleanup()
    assert p.get("s1", SA) == []


def test_pool_capacity_decoupled_from_lexical():
    assert retrieval.LEXICAL_CANDIDATES == 9 and pool.AGENT_POOL_BUDGET == 30
    p = pool.CandidatePool()
    p.put("s1", SA, [{"id": str(i)} for i in range(40)])
    assert len(p.get("s1", SA)) == 30      # 池容量 30，不被词法 9 绑死


def _cand(i, n=300, **kw):
    d = {"id": "it%d" % i, "content": "x" * n, "score": 1.0}
    d.update(kw)
    return d


def test_injection_chat_limits(cx):
    cands = [_cand(i) for i in range(5)]
    cands[0]["reason"] = "r" * 50  # 超长理由必须被截到 30
    res = injection.select(cx, cands, SA, mode="chat")
    assert len(res["entries"]) == injection.CHAT_SLOTS == 3
    assert res["used_chars"] <= injection.CHAT_BUDGET == 1016
    for e in res["entries"]:
        assert len(e["text"]) <= injection.ITEM_CHAR_LIMIT == 240
        assert len(e["reason"]) <= injection.REASON_CHAR_LIMIT == 30
    assert len(res["rejected"]) == 2


def test_injection_task_limits(cx):
    cands = [_cand(i) for i in range(7)]
    res = injection.select(cx, cands, SA, mode="task")
    assert len(res["entries"]) == injection.TASK_SLOTS == 5
    assert res["used_chars"] <= injection.TASK_BUDGET == 2033


def test_expand_returns_full(cx):
    iid = _item(cx, "y" * 500)
    c = items.get_item(cx, iid, SA)
    c["score"] = 1.0
    res = injection.select(cx, [c], SA)
    assert len(res["entries"][0]["text"]) == 240
    assert res["entries"][0]["full_len"] == 500
    assert injection.expand(cx, iid, SA) == "y" * 500


def test_conflict_preserved_not_merged(cx):
    cands = [_cand(1, n=100, conflict_group="g1"), _cand(2, n=100, conflict_group="g1")]
    cands[0]["content"] = "甲方说法"
    cands[1]["content"] = "乙方说法"
    res = injection.select(cx, cands, SA)
    assert len(res["entries"]) == 2
    assert all(e["conflict"] for e in res["entries"])
    assert {e["text"] for e in res["entries"]} == {"甲方说法", "乙方说法"}  # 不合并


def test_rejected_only_id_and_reason(cx):
    res = injection.select(cx, [_cand(i) for i in range(6)], SA, mode="chat")
    assert res["rejected"]
    for r in res["rejected"]:
        assert set(r.keys()) == {"id", "reason"}   # 绝不带正文
        assert r["reason"] == "slots_full"


def test_conflict_group_exceeding_slots_rejected_as_unit(cx):
    # 冲突组是原子单位：装不下就整组拒绝，绝不只塞一半造成静默合并
    cands = [_cand(i, n=100, conflict_group="big") for i in range(4)]
    res = injection.select(cx, cands, SA, mode="chat")
    assert res["entries"] == []
    assert len(res["rejected"]) == 4
    assert all(r["reason"] == "slots_full" for r in res["rejected"])
