"""生命周期与删除：6 种操作语义 + 用户删除优先 + 墓碑化 + 有界一跳依赖。

6 语义：downgrade 降级 / archive 归档 / compress 压缩 / forget 普通遗忘 /
user_delete_source 用户主动删除 / invalidate_source 来源失效。
普通遗忘只删认知对象，绝不自动删用户原文。
用户主动删除最高优先：清热数据与索引，派生认知标记 src_deleted=1，
修订快照/审计链里含被删原文负载一律擦成 [REDACTED_BY_USER]，仅留骨架。
依赖检查只做一跳：派生对象还有对外关系（更深层）即挂起确认，不全图递归。
"""
import json

from . import storage, sources, items, relations, revision, workflow
from .errors import NotFoundError
from .models import ProposalResult, EXECUTED

REDACTED = "[REDACTED_BY_USER]"


def downgrade(cx, item_id, scope):
    with storage.tx(cx):
        cur = cx.execute("UPDATE mc_item SET verified='downgraded', updated_at=? "
                         "WHERE id=? AND scope=?", (storage.now(), item_id, scope))
    return cur.rowcount > 0


def archive(cx, item_id, scope):
    return items.archive_item(cx, item_id, scope)


def compress(cx, item_id, summary, reason, scope):
    """压缩认知正文为摘要，原文来源不动。"""
    return revision.revise_item(cx, item_id, summary, reason, scope)


def forget(cx, item_id, scope, reason=""):
    """普通遗忘：删认知对象，保留用户原文（不得自动删原文）。"""
    return items.delete_item(cx, item_id, scope)


def invalidate_source(cx, raw_id, scope):
    """来源失效：标记原文 invalid（不删），派生认知降为 disputed。"""
    sources.get_raw_source(cx, raw_id, scope)
    with storage.tx(cx):
        cx.execute("UPDATE mc_raw_source SET status='invalid' WHERE id=? AND scope=?",
                   (raw_id, scope))
        for r in cx.execute("SELECT item_id FROM mc_item_source WHERE raw_id=?", (raw_id,)):
            cx.execute("UPDATE mc_item SET verified='disputed', updated_at=? WHERE id=? AND scope=?",
                       (storage.now(), r["item_id"], scope))
    return True


def _derived(cx, raw_id):
    return [r["item_id"] for r in cx.execute(
        "SELECT item_id FROM mc_item_source WHERE raw_id=?", (raw_id,))]


def _redact_payload(cx, raw_content):
    """墓碑化：擦掉修订快照/审计链里的原文负载，仅留序号/类型/ID/时间骨架。"""
    cx.execute("UPDATE mc_revision SET content=? WHERE instr(content, ?) > 0",
               (REDACTED, raw_content))
    cx.execute("UPDATE mc_proposal SET payload_json=? WHERE instr(payload_json, ?) > 0",
               (json.dumps({"redacted": True}), raw_content))


def execute_user_delete(cx, raw_id, scope):
    """用户主动删除落地：派生标记 -> 墓碑化 -> 清热数据（级联清索引链接）。"""
    raw = sources.get_raw_source(cx, raw_id, scope)
    with storage.tx(cx):
        for iid in _derived(cx, raw_id):
            cx.execute("UPDATE mc_item SET src_deleted=1, updated_at=? WHERE id=? AND scope=?",
                       (storage.now(), iid, scope))
        _redact_payload(cx, raw["content"])
        cx.execute("DELETE FROM mc_raw_source WHERE id=? AND scope=?", (raw_id, scope))
    return True


def user_delete_source(cx, raw_id, scope, operator="", reason=""):
    raw = sources.get_raw_source(cx, raw_id, scope)
    derived = _derived(cx, raw_id)
    # 有界一跳：派生对象若还有对外关系，说明存在更深层依赖，无法判断 -> 挂起确认
    deeper = any(relations.list_relations(cx, d) for d in derived)
    if deeper:
        return workflow.propose(cx, "delete_raw_source", {"raw_id": raw_id}, scope,
                                subject_id=raw["subject_id"], operator=operator, reason=reason,
                                summary="用户删除来源（存在更深层依赖，需确认）")
    execute_user_delete(cx, raw_id, scope)
    return ProposalResult(status=EXECUTED, item_id=raw_id, summary="用户删除来源")
