import pytest

from memory_core import storage, sources, items, relations, revision, workflow, lifecycle
from memory_core.errors import NotFoundError
from memory_core.models import EXECUTED, PENDING_CONFIRMATION
from memory_core.testing import isolated_db

SA, U = "sA", "u1"


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


def _raw(cx, content="用户原文"):
    return sources.save_raw_source(cx, content, "chat", U, SA)


def test_six_semantics_distinct(cx):
    rid = _raw(cx)
    a = items.create_item(cx, "fact", "降级对象", [rid], U, SA)
    assert lifecycle.downgrade(cx, a, SA)
    assert items.get_item(cx, a, SA)["verified"] == "downgraded"
    assert items.get_item(cx, a, SA)["status"] == "active"

    b = items.create_item(cx, "experience", "归档对象", [], U, SA)
    lifecycle.archive(cx, b, SA)
    assert items.get_item(cx, b, SA)["status"] == "archived"

    c = items.create_item(cx, "experience", "很长很长需要压缩的正文", [], U, SA)
    assert lifecycle.compress(cx, c, "摘要", "压缩", SA) == 2
    assert items.get_item(cx, c, SA)["content"] == "摘要"

    d = items.create_item(cx, "experience", "遗忘对象", [], U, SA)
    lifecycle.forget(cx, d, SA)
    with pytest.raises(NotFoundError):
        items.get_item(cx, d, SA)

    r2 = _raw(cx, "失效来源")
    lifecycle.invalidate_source(cx, r2, SA)
    assert sources.get_raw_source(cx, r2, SA)["status"] == "invalid"
    assert sources.get_raw_source(cx, r2, SA)["content"] == "失效来源"  # 失效不擦原文

    assert sources.get_raw_source(cx, rid, SA)["content"] == "用户原文"  # 前面各操作都不动原文


def test_forget_keeps_raw(cx):
    rid = _raw(cx, "不可被遗忘删掉的原文")
    iid = items.create_item(cx, "fact", "认知", [rid], U, SA)
    lifecycle.forget(cx, iid, SA)
    assert sources.get_raw_source(cx, rid, SA)["content"] == "不可被遗忘删掉的原文"


def test_user_delete_cleans_hot_and_marks_derived(cx):
    rid = _raw(cx, "待删原文")
    iid = items.create_item(cx, "fact", "派生认知", [rid], U, SA)
    r = lifecycle.user_delete_source(cx, rid, SA, operator="user")
    assert r.status == EXECUTED
    with pytest.raises(NotFoundError):
        sources.get_raw_source(cx, rid, SA)          # 热数据清掉，不转冷规避
    assert sources.list_raw_sources(cx, SA) == []
    assert items.get_item(cx, iid, SA)["src_deleted"] == 1  # 派生标记
    assert items.get_item(cx, iid, SA)["source_refs"] == []  # 索引链接级联清


def test_tombstone_revision_and_audit(cx):
    rid = _raw(cx, "秘密原文负载")
    iid = items.create_item(cx, "fact", "秘密原文负载", [rid], U, SA)
    revision.revise_item(cx, iid, "新内容", "修订", SA)  # 快照里含原文负载
    p = workflow.propose(cx, "create_item",
                         {"type": "experience", "content": "秘密原文负载", "source_refs": [], "subject_id": U},
                         SA, subject_id=U)            # 审计 payload 含原文负载
    lifecycle.user_delete_source(cx, rid, SA, operator="user")
    rev = revision.list_revisions(cx, iid)[0]
    assert rev["content"] == lifecycle.REDACTED
    assert rev["item_id"] == iid and rev["rev_no"] and rev["created_at"]  # 骨架保留
    prop = workflow.get_proposal(cx, p.proposal_id)
    assert prop["payload"] == {"redacted": True}
    assert prop["op_kind"] and prop["created_at"] and prop["id"]          # 骨架保留


def test_one_hop_deeper_pending_then_commit(cx):
    rid = _raw(cx, "深层原文")
    a = items.create_item(cx, "fact", "派生A", [rid], U, SA)
    b = items.create_item(cx, "experience", "旁支B", [], U, SA)
    relations.add_relation(cx, a, b, "support", SA)   # 派生A还有对外关系=更深层
    r = lifecycle.user_delete_source(cx, rid, SA, operator="user")
    assert r.status == PENDING_CONFIRMATION           # 一跳发现更深 -> 挂起，不全图递归
    assert sources.get_raw_source(cx, rid, SA)["content"] == "深层原文"  # 未确认不删
    workflow.commit_proposal(cx, r.proposal_id, operator="user")
    with pytest.raises(NotFoundError):
        sources.get_raw_source(cx, rid, SA)


def test_invalidate_marks_derived_disputed(cx):
    rid = _raw(cx, "失效原文")
    iid = items.create_item(cx, "fact", "派生", [rid], U, SA)
    lifecycle.invalidate_source(cx, rid, SA)
    assert items.get_item(cx, iid, SA)["verified"] == "disputed"
    assert sources.get_raw_source(cx, rid, SA)["content"] == "失效原文"
