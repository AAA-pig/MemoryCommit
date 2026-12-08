import pytest

from memory_core import storage, sources, items, relations, workflow, permissions
from memory_core.api import CoreAPI
from memory_core.errors import MemoryCoreError, NotFoundError
from memory_core.models import EXECUTED, PENDING_CONFIRMATION, REJECTED
from memory_core.testing import isolated_db

SA, SB, U = "sA", "sB", "u1"


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


def _fact(cx, scope=SA, content="有来源事实"):
    rid = sources.save_raw_source(cx, "原文", "chat", U, scope)
    return items.create_item(cx, "fact", content, [rid], U, scope)


def test_low_risk_executes_directly(cx):
    r = workflow.propose(cx, "create_item",
                         {"type": "experience", "content": "经历", "source_refs": [], "subject_id": U},
                         SA, subject_id=U, operator="agent", summary="新建经历")
    assert r.status == EXECUTED and r.item_id
    assert items.get_item(cx, r.item_id, SA)["content"] == "经历"
    assert workflow.get_proposal(cx, r.proposal_id)["status"] == "executed"


def test_high_risk_delete_pending_then_commit(cx):
    iid = _fact(cx)
    r = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U,
                         operator="agent", reason="用户要求", summary="删事实")
    assert r.status == PENDING_CONFIRMATION and r.proposal_id
    assert items.get_item(cx, iid, SA)["content"] == "有来源事实"  # 未确认不落地
    done = workflow.commit_proposal(cx, r.proposal_id, operator="user")
    assert done.status == EXECUTED
    with pytest.raises(NotFoundError):
        items.get_item(cx, iid, SA)


def test_proposal_survives_restart(tmp_path):
    path = tmp_path / "persist.db"
    cx = storage.connect(path)
    storage.init_schema(cx)
    iid = _fact(cx)
    r = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U, summary="删")
    pid = r.proposal_id
    cx.close()
    cx2 = storage.connect(path)  # 重启：新连接，进程内存清空
    p = workflow.get_proposal(cx2, pid)
    assert p["status"] == "pending" and p["payload"]["item_id"] == iid
    workflow.commit_proposal(cx2, pid, operator="user")
    with pytest.raises(NotFoundError):
        items.get_item(cx2, iid, SA)
    cx2.close()


def test_cancel_links_rejection_escalation(cx):
    iid = _fact(cx)
    r1 = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U)
    workflow.cancel_proposal(cx, r1.proposal_id, operator="user", reason="不许删")
    assert not permissions.is_escalated(cx, U, "delete_item")
    r2 = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U)
    workflow.cancel_proposal(cx, r2.proposal_id, operator="user")
    assert permissions.is_escalated(cx, U, "delete_item")  # 连续两次拒绝升级
    assert items.get_item(cx, iid, SA)  # 取消不删数据


def test_commit_resets_rejection(cx):
    iid = _fact(cx)
    r1 = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U)
    workflow.cancel_proposal(cx, r1.proposal_id)
    r2 = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U)
    workflow.cancel_proposal(cx, r2.proposal_id)
    assert permissions.is_escalated(cx, U, "delete_item")  # 先升到升级态
    r3 = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U)
    workflow.commit_proposal(cx, r3.proposal_id, operator="user")
    assert not permissions.is_escalated(cx, U, "delete_item")  # 获批必须清零


def test_double_decide_rejected(cx):
    iid = _fact(cx)
    r = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U)
    workflow.commit_proposal(cx, r.proposal_id)
    with pytest.raises(MemoryCoreError):
        workflow.commit_proposal(cx, r.proposal_id)


def test_audit_fields_and_impact(cx):
    a = items.create_item(cx, "experience", "A", [], U, SA)
    b = _fact(cx)
    relations.add_relation(cx, a, b, "support", SA)
    r = workflow.propose(cx, "delete_item", {"item_id": b}, SA, subject_id=U,
                         operator="agent", reason="清理")
    p = workflow.get_proposal(cx, r.proposal_id)
    assert p["operator"] == "agent" and p["reason"] == "清理" and p["created_at"]
    assert r.impact  # 一跳依赖被列进影响面
    workflow.commit_proposal(cx, r.proposal_id, operator="user")
    p2 = workflow.get_proposal(cx, r.proposal_id)
    assert p2["operator"] == "user" and p2["decided_at"]


def test_proposal_scope_isolation(cx):
    iid = _fact(cx, scope=SA)
    r = workflow.propose(cx, "delete_item", {"item_id": iid}, SA, subject_id=U)
    assert workflow.list_proposals(cx, SB) == []
    assert len(workflow.list_proposals(cx, SA, status="pending")) == 1


def test_unknown_op_rejected(cx):
    with pytest.raises(MemoryCoreError):
        workflow.propose(cx, "drop_table", {}, SA)


def test_api_facade_roundtrip(cx):
    api = CoreAPI(cx)
    rid = api.save_raw_source("原文", "chat", U, SA)
    r = api.propose("create_item",
                    {"type": "fact", "content": "门面事实", "source_refs": [rid], "subject_id": U},
                    SA, subject_id=U)
    assert r.status == EXECUTED
    assert api.get_item(r.item_id, SA)["source_refs"] == [rid]
    d = api.propose("delete_item", {"item_id": r.item_id}, SA, subject_id=U)
    assert d.status == PENDING_CONFIRMATION
    api.commit_proposal(d.proposal_id, operator="user")
    assert api.list_items(SA) == []


def test_adapter_over_legacy_ledger(tmp_path):
    import ledger as L
    from adapter import ToolAdapter
    led = L.Ledger(str(tmp_path / "old.db"))
    ad = ToolAdapter(led)
    w = ad.memory_write("空调喜欢开 26 度", tags="空调,温度")
    assert w.startswith("已写入")
    assert "26" in ad.memory_search("空调")
    assert ad.memory_search("") .startswith("检索词是空的")
    mid = w.split("已写入 ")[1].split("（")[0]
    assert ad.memory_forget(mid, "记错了").startswith("已遗忘")
    assert ad.memory_profile("用户怕冷", category="preference", visibility="public",
                             is_group=False).endswith("（私聊画像一律私密）")
    assert ad.memory_persona("add", content="我是助手").startswith("已新增自我设定")
    assert "我是助手" in ad.memory_persona("list")
    led.close()
