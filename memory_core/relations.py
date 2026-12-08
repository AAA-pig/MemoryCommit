"""关系 CRUD + 一跳关键依赖检查（不做全图递归）。"""
from . import storage
from .errors import NotFoundError


def add_relation(cx, src_id, dst_id, kind, scope) -> str:
    with storage.tx(cx):
        for iid in (src_id, dst_id):
            if cx.execute("SELECT 1 FROM mc_item WHERE id=? AND scope=?", (iid, scope)).fetchone() is None:
                raise NotFoundError(iid)
        rel = storage.next_id(cx, "rel")
        cx.execute("INSERT INTO mc_relation(id,src_id,dst_id,kind,created_at) VALUES(?,?,?,?,?)",
                   (rel, src_id, dst_id, kind, storage.now()))
    return rel


def remove_relation(cx, rel_id) -> bool:
    with storage.tx(cx):
        cur = cx.execute("DELETE FROM mc_relation WHERE id=?", (rel_id,))
    return cur.rowcount > 0


def list_relations(cx, item_id):
    return [dict(r) for r in cx.execute(
        "SELECT * FROM mc_relation WHERE src_id=? OR dst_id=? ORDER BY created_at", (item_id, item_id))]


def check_dependencies(cx, item_id):
    """一跳：直接引用该对象的关系对端 + 引用该对象作为来源的派生对象。"""
    rel = [dict(r) for r in cx.execute(
        "SELECT * FROM mc_relation WHERE src_id=? OR dst_id=?", (item_id, item_id))]
    derived = [r[0] for r in cx.execute(
        "SELECT item_id FROM mc_item_source WHERE raw_id=?", (item_id,))]
    return {"relations": rel, "derived_items": derived}
