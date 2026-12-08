"""认知对象：统一模型 + 类型约束 + 来源引用 + scope 隔离 + archived 状态。"""
from . import storage
from .errors import NotFoundError, SourceRequiredError
from .models import ITEM_TYPES


def create_item(cx, type, content, source_refs, subject_id, scope,
                tags="", event_time=None, verified=None, created_at=None) -> str:
    if type not in ITEM_TYPES:
        raise ValueError("unknown item type: %s" % type)
    if type == "fact" and not source_refs:
        raise SourceRequiredError("fact 必须有来源")
    with storage.tx(cx):
        for rid in source_refs or []:
            if cx.execute("SELECT 1 FROM mc_raw_source WHERE id=?", (rid,)).fetchone() is None:
                raise NotFoundError("source %s" % rid)
        iid = storage.next_id(cx, "it")
        ts = created_at or storage.now()   # 迁移/回填原样保留旧时间，新写入才取 now
        cx.execute(
            "INSERT INTO mc_item(id,type,content,status,verified,subject_id,scope,tags,"
            "event_time,revision,src_deleted,created_at,updated_at) "
            "VALUES(?,?,?,'active',?,?,?,?,?,1,0,?,?)",
            (iid, type, content, verified, subject_id, scope, tags, event_time, ts, ts))
        for rid in source_refs or []:
            cx.execute("INSERT INTO mc_item_source(item_id,raw_id) VALUES(?,?)", (iid, rid))
    return iid


def _refs(cx, iid):
    return [r[0] for r in cx.execute(
        "SELECT raw_id FROM mc_item_source WHERE item_id=? ORDER BY raw_id", (iid,))]


def get_item(cx, item_id, scope):
    row = cx.execute("SELECT * FROM mc_item WHERE id=? AND scope=?", (item_id, scope)).fetchone()
    if row is None:
        raise NotFoundError(item_id)
    d = dict(row)
    d["source_refs"] = _refs(cx, item_id)
    return d


def list_items(cx, scope, type=None, status=None, subject_id=None, limit=100):
    q = "SELECT * FROM mc_item WHERE scope=?"
    args = [scope]
    if type is not None:
        q += " AND type=?"
        args.append(type)
    if status is not None:
        q += " AND status=?"
        args.append(status)
    if subject_id is not None:
        q += " AND subject_id=?"
        args.append(subject_id)
    q += " ORDER BY created_at DESC LIMIT ?"
    args.append(limit)
    out = []
    for r in cx.execute(q, args):
        d = dict(r)
        d["source_refs"] = _refs(cx, d["id"])
        out.append(d)
    return out


def archive_item(cx, item_id, scope) -> bool:
    """归档 != 删除：仍可查询/恢复。"""
    with storage.tx(cx):
        cur = cx.execute("UPDATE mc_item SET status='archived', updated_at=? "
                         "WHERE id=? AND scope=?", (storage.now(), item_id, scope))
    return cur.rowcount > 0


def set_src_deleted(cx, item_id, scope) -> bool:
    with storage.tx(cx):
        cur = cx.execute("UPDATE mc_item SET src_deleted=1, updated_at=? "
                         "WHERE id=? AND scope=?", (storage.now(), item_id, scope))
    return cur.rowcount > 0


def delete_item(cx, item_id, scope) -> bool:
    """事务内删除节点，外键级联清关系/来源链接/修订，不留悬空边。"""
    with storage.tx(cx):
        cur = cx.execute("DELETE FROM mc_item WHERE id=? AND scope=?", (item_id, scope))
    return cur.rowcount > 0
