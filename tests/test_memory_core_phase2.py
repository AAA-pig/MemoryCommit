import pytest

from memory_core import storage, sources, items, relations, revision, permissions, budget
from memory_core.errors import NotFoundError, SourceRequiredError
from memory_core.models import ProposalResult, PENDING_CONFIRMATION
from memory_core.testing import isolated_db

SA, SB, U = "sA", "sB", "u1"


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


def _src(cx, scope=SA, content="原文"):
    return sources.save_raw_source(cx, content, "chat", U, scope)


def test_raw_save_get_list_locate(cx):
    rid = _src(cx, content="打烊前擦杯子")
    assert sources.get_raw_source(cx, rid)["content"] == "打烊前擦杯子"
    assert sources.locate_raw_source(cx, rid)["content"] == "打烊前擦杯子"
    assert len(sources.list_raw_sources(cx, SA)) == 1
    assert sources.list_raw_sources(cx, SB) == []  # 未分类原文也按 scope 隔离可检索


def test_fact_requires_source(cx):
    with pytest.raises(SourceRequiredError):
        items.create_item(cx, "fact", "无来源事实", [], U, SA)
    rid = _src(cx)
    iid = items.create_item(cx, "fact", "有来源事实", [rid], U, SA, verified="unverified")
    assert items.get_item(cx, iid, SA)["source_refs"] == [rid]


def test_scope_isolation(cx):
    iid = items.create_item(cx, "experience", "私聊经历", [], U, SA)
    with pytest.raises(NotFoundError):
        items.get_item(cx, iid, SB)
    assert items.list_items(cx, SB) == []


def test_revision_and_legacy_map(cx):
    iid = items.create_item(cx, "opinion", "旧观点", [], U, SA)
    assert revision.revise_item(cx, iid, "新观点", "用户修正", SA) == 2
    assert revision.list_revisions(cx, iid)[0]["content"] == "旧观点"
    assert items.get_item(cx, iid, SA)["revision"] == 2
    revision.map_legacy(cx, "m1", iid, "memory")
    assert revision.lookup_new(cx, "m1", "memory") == iid
    assert revision.lookup_legacy(cx, iid)[0]["legacy_id"] == "m1"


def test_relation_cascade_no_dangling(cx):
    a = items.create_item(cx, "experience", "A", [], U, SA)
    b = items.create_item(cx, "experience", "B", [], U, SA)
    relations.add_relation(cx, a, b, "support", SA)
    items.delete_item(cx, a, SA)  # 事务内删节点
    assert relations.list_relations(cx, b) == []
    assert relations.check_dependencies(cx, b)["relations"] == []


def test_archive_not_delete(cx):
    iid = items.create_item(cx, "experience", "可归档", [], U, SA)
    assert items.archive_item(cx, iid, SA)
    assert items.get_item(cx, iid, SA)["status"] == "archived"  # 仍可查询
    assert items.list_items(cx, SA, status="active") == []
    assert len(items.list_items(cx, SA, status="archived")) == 1
    items.delete_item(cx, iid, SA)
    with pytest.raises(NotFoundError):
        items.get_item(cx, iid, SA)


def test_budget_stats(cx):
    rid = _src(cx)
    items.create_item(cx, "fact", "abcd", [rid], U, SA)
    e = items.create_item(cx, "experience", "xy", [], U, SA)
    items.archive_item(cx, e, SA)
    st = budget.stats(cx, SA)
    assert st["fact"]["active_n"] == 1 and st["fact"]["active_chars"] == 4
    assert st["experience"]["archived_n"] == 1 and st["experience"]["active_n"] == 0


def test_rejection_escalation(cx):
    assert permissions.record_rejection(cx, U, "delete")["escalated"] is False
    assert permissions.record_rejection(cx, U, "delete")["escalated"] is True
    assert permissions.is_escalated(cx, U, "delete")
    permissions.reset_rejection(cx, U, "delete")
    assert not permissions.is_escalated(cx, U, "delete")


def test_proposal_result_pending_is_value():
    r = ProposalResult(status=PENDING_CONFIRMATION, proposal_id="p1", summary="删来源", impact=["it1"])
    assert r.status == "pending_confirmation" and r.proposal_id == "p1"
