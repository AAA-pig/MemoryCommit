"""原始材料：保存 / 读取 / 定位 / 列举（未分类原文也可检索）。"""
from . import storage
from .errors import NotFoundError


def save_raw_source(cx, content, source_type, subject_id, scope,
                    session_id="", source_time=None, received_at=None) -> str:
    with storage.tx(cx):
        rid = storage.next_id(cx, "rs")
        ts = storage.now()
        cx.execute(
            "INSERT INTO mc_raw_source(id,content,source_type,subject_id,session_id,"
            "scope,source_time,received_at,status,created_at) "
            "VALUES(?,?,?,?,?,?,?,?, 'active', ?)",
            (rid, content, source_type, subject_id, session_id, scope,
             source_time, received_at or ts, ts))
    return rid


def get_raw_source(cx, raw_id, scope=None):
    q = "SELECT * FROM mc_raw_source WHERE id=?"
    args = [raw_id]
    if scope is not None:
        q += " AND scope=?"
        args.append(scope)
    row = cx.execute(q, args).fetchone()
    if row is None:
        raise NotFoundError(raw_id)
    return dict(row)


def locate_raw_source(cx, raw_id, scope=None):
    """回到原文：内容 + 来源/时间定位信息。"""
    return get_raw_source(cx, raw_id, scope)


def list_raw_sources(cx, scope, subject_id=None, status=None, limit=100):
    q = "SELECT * FROM mc_raw_source WHERE scope=?"
    args = [scope]
    if subject_id is not None:
        q += " AND subject_id=?"
        args.append(subject_id)
    if status is not None:
        q += " AND status=?"
        args.append(status)
    q += " ORDER BY created_at DESC LIMIT ?"
    args.append(limit)
    return [dict(r) for r in cx.execute(q, args)]
