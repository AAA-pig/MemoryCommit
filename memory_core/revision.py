"""版本/修订记录 + 旧 ID 双向映射。"""
from . import storage
from .errors import NotFoundError


def revise_item(cx, item_id, content, reason, scope) -> int:
    with storage.tx(cx):
        row = cx.execute("SELECT content, revision FROM mc_item WHERE id=? AND scope=?",
                         (item_id, scope)).fetchone()
        if row is None:
            raise NotFoundError(item_id)
        old_rev = row["revision"]
        rid = storage.next_id(cx, "rev")
        cx.execute("INSERT INTO mc_revision(id,item_id,rev_no,content,reason,created_at) "
                   "VALUES(?,?,?,?,?,?)", (rid, item_id, old_rev, row["content"], reason, storage.now()))
        cx.execute("UPDATE mc_item SET content=?, revision=?, updated_at=? WHERE id=? AND scope=?",
                   (content, old_rev + 1, storage.now(), item_id, scope))
    return old_rev + 1


def list_revisions(cx, item_id):
    return [dict(r) for r in cx.execute(
        "SELECT * FROM mc_revision WHERE item_id=? ORDER BY rev_no", (item_id,))]


def map_legacy(cx, legacy_id, new_id, kind) -> None:
    with storage.tx(cx):
        cx.execute("INSERT OR REPLACE INTO mc_legacy_map(legacy_id,new_id,kind) VALUES(?,?,?)",
                   (legacy_id, new_id, kind))


def lookup_new(cx, legacy_id, kind):
    row = cx.execute("SELECT new_id FROM mc_legacy_map WHERE legacy_id=? AND kind=?",
                     (legacy_id, kind)).fetchone()
    return row[0] if row else None


def lookup_legacy(cx, new_id):
    return [dict(r) for r in cx.execute(
        "SELECT legacy_id, kind FROM mc_legacy_map WHERE new_id=?", (new_id,))]
