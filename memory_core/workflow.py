"""写入工作流：结构化提案 -> 风险分级 -> 直接执行或挂起确认。

挂起提案持久化到 mc_proposal（不存进程内存），重启后 proposal_id 仍有效。
不可逆操作（删除用户数据）必须经 commit_proposal 二次确认才落地；
取消/拒绝会累计拒绝次数，连续两次升级（permissions.record_rejection）。

注意：底层服务各自管理事务，本模块不在其外再套 tx，避免嵌套 BEGIN。
"""
import json

from . import storage, sources, items, relations, revision, permissions
from .errors import MemoryCoreError, NotFoundError
from .models import ProposalResult, EXECUTED, PENDING_CONFIRMATION, REJECTED

# 可逆/低风险：直接执行并报告；不可逆/高风险：挂起等确认。
LOW_RISK = {"save_raw_source", "create_item", "add_relation", "archive_item", "revise_item"}
HIGH_RISK = {"delete_item", "delete_raw_source"}
KNOWN_OPS = LOW_RISK | HIGH_RISK


def _execute(cx, op_kind, payload, scope):
    if op_kind == "save_raw_source":
        return {"item_id": sources.save_raw_source(cx, scope=scope, **payload)}
    if op_kind == "create_item":
        return {"item_id": items.create_item(cx, scope=scope, **payload)}
    if op_kind == "add_relation":
        return {"item_id": relations.add_relation(cx, scope=scope, **payload)}
    if op_kind == "archive_item":
        items.archive_item(cx, payload["item_id"], scope)
        return {"item_id": payload["item_id"]}
    if op_kind == "revise_item":
        rev = revision.revise_item(cx, payload["item_id"], payload["content"],
                                   payload.get("reason", ""), scope)
        return {"item_id": payload["item_id"], "revision": rev}
    if op_kind == "delete_item":
        items.delete_item(cx, payload["item_id"], scope)
        return {"item_id": payload["item_id"]}
    if op_kind == "delete_raw_source":
        from . import lifecycle  # 延迟导入避免环；用户删除走墓碑化+派生标记
        lifecycle.execute_user_delete(cx, payload["raw_id"], scope)
        return {"item_id": payload["raw_id"]}
    raise MemoryCoreError("unknown op_kind: %s" % op_kind)


def propose(cx, op_kind, payload, scope, subject_id=None, operator="",
            reason="", summary="", impact=None) -> ProposalResult:
    if op_kind not in KNOWN_OPS:
        raise MemoryCoreError("unknown op_kind: %s" % op_kind)
    if impact is None and op_kind == "delete_item":
        dep = relations.check_dependencies(cx, payload["item_id"])
        impact = [r["id"] for r in dep["relations"]] + dep.get("derived_items", [])
    with storage.tx(cx):
        pid = storage.next_id(cx, "pr")
        cx.execute(
            "INSERT INTO mc_proposal(id,op_kind,payload_json,subject_id,scope,summary,"
            "impact_json,status,operator,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (pid, op_kind, json.dumps(payload, ensure_ascii=False), subject_id, scope,
             summary, json.dumps(impact or [], ensure_ascii=False), "pending",
             operator, reason, storage.now()))
    if op_kind in LOW_RISK:
        res = _execute(cx, op_kind, payload, scope)
        with storage.tx(cx):
            cx.execute("UPDATE mc_proposal SET status='executed', decided_at=? WHERE id=?",
                       (storage.now(), pid))
        return ProposalResult(status=EXECUTED, proposal_id=pid, summary=summary,
                              impact=impact, item_id=res.get("item_id"))
    return ProposalResult(status=PENDING_CONFIRMATION, proposal_id=pid,
                          summary=summary, impact=impact)


def get_proposal(cx, proposal_id):
    row = cx.execute("SELECT * FROM mc_proposal WHERE id=?", (proposal_id,)).fetchone()
    if row is None:
        raise NotFoundError(proposal_id)
    d = dict(row)
    d["payload"] = json.loads(d.pop("payload_json"))
    d["impact"] = json.loads(d.pop("impact_json") or "[]")
    return d


def list_proposals(cx, scope, status=None):
    q = "SELECT id,op_kind,status,subject_id,summary,created_at FROM mc_proposal WHERE scope=?"
    args = [scope]
    if status is not None:
        q += " AND status=?"
        args.append(status)
    return [dict(r) for r in cx.execute(q + " ORDER BY created_at", args)]


def commit_proposal(cx, proposal_id, operator="") -> ProposalResult:
    p = get_proposal(cx, proposal_id)
    if p["status"] != "pending":
        raise MemoryCoreError("proposal %s already %s" % (proposal_id, p["status"]))
    res = _execute(cx, p["op_kind"], p["payload"], p["scope"])
    with storage.tx(cx):
        cx.execute("UPDATE mc_proposal SET status='executed', operator=?, decided_at=? WHERE id=?",
                   (operator, storage.now(), proposal_id))
    if p["subject_id"]:
        permissions.reset_rejection(cx, p["subject_id"], p["op_kind"])
    return ProposalResult(status=EXECUTED, proposal_id=proposal_id, summary=p["summary"],
                          impact=p["impact"], item_id=res.get("item_id"))


def cancel_proposal(cx, proposal_id, operator="", reason="") -> ProposalResult:
    p = get_proposal(cx, proposal_id)
    if p["status"] != "pending":
        raise MemoryCoreError("proposal %s already %s" % (proposal_id, p["status"]))
    with storage.tx(cx):
        cx.execute("UPDATE mc_proposal SET status='cancelled', operator=?, reason=?, "
                   "decided_at=? WHERE id=?", (operator, reason, storage.now(), proposal_id))
    if p["subject_id"]:
        permissions.record_rejection(cx, p["subject_id"], p["op_kind"])
    return ProposalResult(status=REJECTED, proposal_id=proposal_id, summary=p["summary"],
                          impact=p["impact"])
