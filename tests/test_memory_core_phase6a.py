import hashlib
import sqlite3

import pytest

from memory_core import storage, migration, revision, items
from memory_core.testing import isolated_db

OLD_SCHEMA = """
CREATE TABLE memory(id TEXT PRIMARY KEY, level TEXT, grade INTEGER, importance REAL,
  summary TEXT, tags TEXT, scope_key TEXT, start_time TEXT, end_time TEXT,
  created_seq INTEGER, last_access_seq INTEGER, access_count INTEGER,
  created_at TEXT, updated_at TEXT);
CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT,
  at TEXT, seq INTEGER, prev_id TEXT, digest TEXT);
CREATE TABLE profile(id TEXT PRIMARY KEY, user_id TEXT, fact TEXT, category TEXT,
  weight INTEGER, updated_at TEXT);
CREATE TABLE core_rule(id TEXT PRIMARY KEY, content TEXT, priority INTEGER,
  created_at TEXT, kind TEXT, source TEXT, updated_at TEXT);
CREATE TABLE memory_link(id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT, to_id TEXT,
  concept TEXT, strength REAL, created_at TEXT);
CREATE TABLE memory_source_anchor(memory_id TEXT, message_seq INTEGER, digest TEXT, at TEXT,
  PRIMARY KEY(memory_id, message_seq));
CREATE TABLE mcommit(id TEXT PRIMARY KEY, parent TEXT, message TEXT, created_at TEXT);
CREATE TABLE commit_row(commit_id TEXT, seq INTEGER, tbl TEXT, op TEXT, row_key TEXT,
  before_json TEXT, after_json TEXT, PRIMARY KEY(commit_id, seq));
"""


def _old(tmp_path, name="old.db"):
    p = tmp_path / name
    cx = sqlite3.connect(str(p))
    cx.row_factory = sqlite3.Row
    cx.executescript(OLD_SCHEMA)
    return p, cx


def _mem(cx, mid, summary, tags="", scope="sA", seq=1):
    cx.execute("INSERT INTO memory VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
               (mid, "day", 1, 0.5, summary, tags, scope, None, None, seq, 0, 0, "t", "t"))


def test_inventory_and_scope_missing(tmp_path):
    p, old = _old(tmp_path)
    _mem(old, "m1", "甲", scope="sA", seq=1)
    _mem(old, "m2", "乙", scope="", seq=2)
    _mem(old, "m3", "丙", scope="  ", seq=3)
    old.execute("INSERT INTO message VALUES('msg1','s','user','原文','t',1,'','d')")
    old.execute("INSERT INTO profile VALUES('p1','u','事实','event',1,'t')")
    old.commit()
    inv = migration.inventory(old)
    assert inv["memory"] == 3 and inv["message"] == 1 and inv["profile"] == 1
    assert inv["scope_missing"] == 2  # '' 与 '  ' 都算缺失
    old.close()


def test_auto_sink_exclusion_exact_not_substring(tmp_path):
    p, old = _old(tmp_path)
    _mem(old, "a", "沉淀A", tags="type:auto_sink", seq=1)
    _mem(old, "b", "沉淀B", tags="自动沉淀", seq=2)
    _mem(old, "c", "前缀撞车", tags="type:auto_sink_x", seq=3)   # 不该命中
    _mem(old, "d", "子串撞车", tags="自动沉淀碎片,普通", seq=4)    # 不该命中
    _mem(old, "e", "普通", tags="空调", seq=5)
    old.commit()
    assert migration.auto_sink_exclusion(old) == {"a", "b"}
    old.close()


def test_migrate_maps_and_legacy_bidirectional(tmp_path):
    p, old = _old(tmp_path)
    _mem(old, "m1", "认知甲", tags="空调", scope="sA", seq=1)
    old.execute("INSERT INTO message VALUES('msg1','s','user','原文甲','t',1,'','d')")
    old.execute("INSERT INTO memory_source_anchor VALUES('m1',1,'d','t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert rep["memory"] == 1 and rep["raw"] == 1 and rep["anchors"] == 1
        iid = revision.lookup_new(new, "m1", "memory")
        rid = revision.lookup_new(new, "msg1", "raw_source")
        assert revision.lookup_legacy(new, iid)[0]["legacy_id"] == "m1"
        assert items.get_item(new, iid, "sA")["source_refs"] == [rid]
    old.close()


def test_scope_backfill_flag(tmp_path):
    p, old = _old(tmp_path)
    _mem(old, "m1", "有scope", scope="sA", seq=1)
    _mem(old, "m2", "无scope", scope="", seq=2)
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        migration.migrate(old, new)
        i1 = revision.lookup_new(new, "m1", "memory")
        i2 = revision.lookup_new(new, "m2", "memory")
        assert items.get_item(new, i1, "sA")["scope_backfilled"] == 0
        i2row = items.get_item(new, i2, migration.BACKFILL_SCOPE)
        assert i2row["scope_backfilled"] == 1
        assert i2row["scope"] == migration.BACKFILL_SCOPE != ""  # 不留空串
    old.close()


def test_idempotent_rerun(tmp_path):
    p, old = _old(tmp_path)
    _mem(old, "m1", "甲", seq=1)
    old.execute("INSERT INTO message VALUES('msg1','s','user','原文','t',1,'','d')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        r1 = migration.migrate(old, new)
        r2 = migration.migrate(old, new)
        assert r1["memory"] == 1 and r2["memory"] == 0 and r2["raw"] == 0
        assert new.execute("SELECT COUNT(*) FROM mc_item").fetchone()[0] == 1
        assert new.execute("SELECT COUNT(*) FROM mc_raw_source").fetchone()[0] == 1
    old.close()


def test_drill_ok_and_original_untouched(tmp_path):
    p, old = _old(tmp_path)
    _mem(old, "m1", "甲", seq=1)
    _mem(old, "m2", "沉淀", tags="自动沉淀", seq=2)
    old.execute("INSERT INTO message VALUES('msg1','s','user','原文','t',1,'','d')")
    old.commit()
    old.close()
    h0 = hashlib.sha256(p.read_bytes()).hexdigest()
    res = migration.drill(p, tmp_path / "drill")
    assert res["ok"] and res["got_memory"] == 1 and res["got_raw"] == 1  # 沉淀不入 item
    assert res["inventory"]["auto_sink_excluded"] == 1
    assert res["report"]["auto_sink_skipped"] == 1
    assert hashlib.sha256(p.read_bytes()).hexdigest() == h0  # 原库只读，逐字不变


def test_auto_sink_excluded_not_item_located_seq(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO message VALUES('msg1','s','user','原文内容','t',1,'','d')")
    _mem(old, "m1", "原文内容摘录", tags="自动沉淀", scope="sA", seq=1)
    old.execute("INSERT INTO memory_source_anchor VALUES('m1',1,'d','t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert new.execute("SELECT COUNT(*) FROM mc_item").fetchone()[0] == 0  # 严格不入 item
        assert rep["raw"] == 1 and rep["auto_sink_skipped"] == 1
        loc = rep["auto_sink_located"][0]
        assert loc["legacy_id"] == "m1" and loc["method"] == "seq" and loc["seq_range"] == [1, 1]
        assert loc["raw_ids"] == [revision.lookup_new(new, "msg1", "raw_source")]
    old.close()


def test_auto_sink_fragment_and_manual(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO message VALUES('msg1','s','user','空调温度26度原文','t',1,'','d')")
    _mem(old, "a", "空调温度26度", tags="type:auto_sink", seq=1)   # 片段命中
    _mem(old, "b", "完全无关片段", tags="自动沉淀", seq=2)          # 匹配不到 -> 人工
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert {l["legacy_id"] for l in rep["auto_sink_located"]} == {"a"}
        assert rep["auto_sink_located"][0]["method"] == "fragment"
        assert [m["legacy_id"] for m in rep["auto_sink_manual"]] == ["b"]
    old.close()


def test_auto_sink_fragment_from_quote(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO message VALUES('msg1','s','user','空调温度26度原文很长','t',1,'','d')")
    _mem(old, "a", "自动沉淀：折叠 2 条原文。开头是「空调温度26度」关键词：空调",
         tags="type:auto_sink", seq=1)
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert rep["auto_sink_located"][0]["method"] == "fragment"
        assert rep["auto_sink_located"][0]["seq_range"] == [1, 1]
        assert rep["auto_sink_manual"] == []
    old.close()


def test_core_rule_migrated(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO core_rule VALUES('p1','我是助手',0,'t','self','self','t')")
    old.execute("INSERT INTO core_rule VALUES('p2','基础设定',0,'t','core','seed','t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        rep = migration.migrate(old, new)
        assert rep["core_rule"] == 2
        assert new.execute("SELECT COUNT(*) FROM mc_item WHERE type='opinion'").fetchone()[0] == 2
        assert revision.lookup_new(new, "p1", "core_rule")
    old.close()


def test_commit_chain_migrated_idempotent(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO mcommit VALUES('c1',NULL,'写入','t')")
    old.execute("INSERT INTO commit_row VALUES('c1',1,'memory','insert','m1',NULL,'{}')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        r1 = migration.migrate(old, new)
        r2 = migration.migrate(old, new)
        assert r1["mcommit"] == 1 and r1["commit_row"] == 1
        assert r2["mcommit"] == 0 and r2["commit_row"] == 0
        assert new.execute("SELECT COUNT(*) FROM mc_mcommit").fetchone()[0] == 1
        assert new.execute("SELECT COUNT(*) FROM mc_commit_row").fetchone()[0] == 1
    old.close()


def test_links_anchors_idempotent(tmp_path):
    p, old = _old(tmp_path)
    _mem(old, "m1", "甲", tags="空调", scope="sA", seq=1)
    _mem(old, "m2", "乙", tags="空调", scope="sA", seq=2)
    old.execute("INSERT INTO memory_link(from_id,to_id,concept,strength,created_at) VALUES('m1','m2','空调',1.0,'t')")
    old.execute("INSERT INTO message VALUES('msg1','s','user','原文','t',1,'','d')")
    old.execute("INSERT INTO memory_source_anchor VALUES('m1',1,'d','t')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        r1 = migration.migrate(old, new)
        r2 = migration.migrate(old, new)
        assert r1["links"] == 1 and r1["anchors"] == 1
        assert r2["links"] == 0 and r2["anchors"] == 0   # 重跑不计新增
        assert new.execute("SELECT COUNT(*) FROM mc_relation").fetchone()[0] == 1
        assert new.execute("SELECT COUNT(*) FROM mc_item_source").fetchone()[0] == 1
    old.close()


def test_single_transaction_commit_count(tmp_path):
    p, old = _old(tmp_path)
    for i in range(30):
        _mem(old, "m%d" % i, "认知%d" % i, scope="sA", seq=i + 1)
        old.execute("INSERT INTO message VALUES('msg%d','s','user','原文%d','t',%d,'','d')" % (i, i, i + 1))
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        trace = []
        new.set_trace_callback(trace.append)
        migration.migrate(old, new)
        commits = [s for s in trace if s.strip().upper() == "COMMIT"]
        assert len(commits) == 1   # 60 行只同步一次磁盘
    old.close()
