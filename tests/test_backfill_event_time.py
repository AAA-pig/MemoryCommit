# -*- coding: utf-8 -*-
"""backups/backfill_event_time.py 无损回填：临时副本测通 dry-run / 回填 / 幂等 / 不删记录。

脚本本身不入库（backups/ 已 gitignore），这里用 importlib 加载本地副本，全程 tmp 库，
绝不碰线上真身与正式 .db。
"""
import importlib.util
import pathlib
import sqlite3
import pytest

from memory_core import storage, items, migration, revision
from memory_core.testing import isolated_db

ROOT = pathlib.Path(__file__).resolve().parent.parent


def _load():
    spec = importlib.util.spec_from_file_location(
        "backfill_event_time", ROOT / "backups" / "backfill_event_time.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


_OLD = """
CREATE TABLE memory(id TEXT PRIMARY KEY, level TEXT, grade INTEGER, importance REAL,
  summary TEXT, tags TEXT, scope_key TEXT, start_time TEXT, end_time TEXT,
  created_seq INTEGER, last_access_seq INTEGER, access_count INTEGER,
  created_at TEXT, updated_at TEXT);
"""


@pytest.fixture
def dbs(tmp_path):
    """旧库 1 条 memory；新库迁移后模拟「created_at 被 now 覆盖、event_time 空」+ 1 条上线后新写。"""
    old_p = tmp_path / "old.db"
    ocx = sqlite3.connect(str(old_p))
    ocx.row_factory = sqlite3.Row
    ocx.executescript(_OLD)
    ocx.execute("INSERT INTO memory VALUES('m1','day',1,0.5,'旧经历','','sA',"
                "'2026-11-01T19:00:00',NULL,1,0,0,'2026-11-02T08:00:00','2026-11-02T08:00:00')")
    ocx.commit()
    new_p = tmp_path / "new.db"
    with isolated_db(new_p) as ncx:
        migration.migrate(ocx, ncx)
        mapped = revision.lookup_new(ncx, "m1", "memory")
        ncx.execute("UPDATE mc_item SET created_at='2026-12-08T00:00:00+00:00', event_time=''")
        ncx.commit()
        fresh = items.create_item(ncx, "experience", "上线后新写", [], "", "sA")
        ncx.execute("UPDATE mc_item SET event_time='' WHERE id=?", (fresh,))
        ncx.commit()
    ocx.close()
    return old_p, new_p, mapped, fresh


def test_backfill_dry_run_no_write(dbs):
    old_p, new_p, mapped, fresh = dbs
    bf = _load()
    rep = bf.backfill(new_p, old_p, dry_run=True)
    assert rep["mapped"] == 1 and rep["unmapped"] == 1 and rep["skipped"] == 0
    assert rep["dry_run"] is True and rep["backup"] is None
    assert not pathlib.Path(str(new_p) + ".bak-eventtime").exists()   # dry-run 不备份
    with isolated_db(new_p) as cx:
        row = items.get_item(cx, mapped, "sA")
        assert row["created_at"] == "2026-12-08T00:00:00+00:00" and row["event_time"] == ""  # 未写


def test_backfill_restores_and_preserves(dbs):
    old_p, new_p, mapped, fresh = dbs
    bf = _load()
    rep = bf.backfill(new_p, old_p)
    assert rep["mapped"] == 1 and rep["unmapped"] == 1
    assert pathlib.Path(rep["backup"]).exists()                       # 一致性备份已落
    bcx = sqlite3.connect(rep["backup"])
    bcx.row_factory = sqlite3.Row
    brow = bcx.execute("SELECT created_at FROM mc_item WHERE id=?", (mapped,)).fetchone()
    assert brow["created_at"] == "2026-12-08T00:00:00+00:00"          # 备份是回填前快照
    bcx.close()
    with isolated_db(new_p) as cx:
        row = items.get_item(cx, mapped, "sA")
        assert row["created_at"] == "2026-11-02T08:00:00"             # 旧 created_at 还原
        assert row["event_time"] == "2026-11-01T19:00:00"             # start_time 回填
        nr = items.get_item(cx, fresh, "sA")
        assert nr["content"] == "上线后新写"                          # 新记忆不丢
        assert nr["event_time"] == nr["created_at"]                   # 无映射用自身 created_at 补
        assert cx.execute("SELECT COUNT(*) FROM mc_item").fetchone()[0] == 2   # 不删记录


def test_backfill_idempotent(dbs):
    old_p, new_p, mapped, fresh = dbs
    bf = _load()
    bf.backfill(new_p, old_p)
    rep2 = bf.backfill(new_p, old_p)
    assert rep2["mapped"] == 0 and rep2["unmapped"] == 0 and rep2["skipped"] == 2   # 第二次全跳过


def test_backfill_old_readonly(dbs):
    old_p, new_p, mapped, fresh = dbs
    bf = _load()
    cx = bf._connect(old_p, ro=True)
    with pytest.raises(sqlite3.OperationalError):                     # mode=ro 真只读，写必拒
        cx.execute("UPDATE memory SET created_at='x' WHERE id='m1'")
    cx.close()


def test_backfill_cli_dry_run(dbs, capsys):
    old_p, new_p, mapped, fresh = dbs
    bf = _load()
    rc = bf.main([str(new_p), str(old_p), "--dry-run"])
    assert rc == 0 and '"dry_run": true' in capsys.readouterr().out
