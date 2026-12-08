"""分类型预算统计（阶段2先做可观测性，阈值后续按运行数据补定）。"""


def stats(cx, scope=None):
    q = "SELECT type, status, COUNT(*) AS n, SUM(LENGTH(content)) AS chars FROM mc_item"
    args = []
    if scope is not None:
        q += " WHERE scope=?"
        args.append(scope)
    q += " GROUP BY type, status"
    out = {}
    for r in cx.execute(q, args):
        t = out.setdefault(r["type"], {"active_n": 0, "active_chars": 0,
                                       "archived_n": 0, "archived_chars": 0})
        key = "active" if r["status"] == "active" else "archived"
        t[key + "_n"] += r["n"]
        t[key + "_chars"] += r["chars"] or 0
    return out
