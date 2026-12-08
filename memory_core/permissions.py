"""scope 隔离辅助 + 连续拒绝升级状态（同类操作两次被拒后升级确认模式）。"""
from . import storage


def record_rejection(cx, subject_id, op_kind) -> dict:
    with storage.tx(cx):
        cx.execute(
            "INSERT INTO mc_rejection(subject_id,op_kind,count,escalated,updated_at) "
            "VALUES(?,?,1,0,?) ON CONFLICT(subject_id,op_kind) DO UPDATE SET "
            "count=count+1, updated_at=excluded.updated_at",
            (subject_id, op_kind, storage.now()))
        row = cx.execute("SELECT count FROM mc_rejection WHERE subject_id=? AND op_kind=?",
                         (subject_id, op_kind)).fetchone()
        escalated = 1 if row["count"] >= 2 else 0
        cx.execute("UPDATE mc_rejection SET escalated=? WHERE subject_id=? AND op_kind=?",
                   (escalated, subject_id, op_kind))
    return {"count": row["count"], "escalated": bool(escalated)}


def is_escalated(cx, subject_id, op_kind) -> bool:
    row = cx.execute("SELECT escalated FROM mc_rejection WHERE subject_id=? AND op_kind=?",
                     (subject_id, op_kind)).fetchone()
    return bool(row and row["escalated"])


def reset_rejection(cx, subject_id, op_kind) -> None:
    """用户解除 / 提案获批后清零（与 cancel_proposal 联动，阶段3接线）。"""
    with storage.tx(cx):
        cx.execute("DELETE FROM mc_rejection WHERE subject_id=? AND op_kind=?",
                   (subject_id, op_kind))
