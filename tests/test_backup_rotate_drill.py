import datetime
import importlib.util
import pathlib
import sqlite3

import pytest

ROOT = pathlib.Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("backup_rotate", ROOT / "backups" / "backup_rotate.py")
br = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(br)

MONDAY = datetime.date(2026, 12, 7)  # 周一，触发 weekly


def _src(tmp_path, name="src.db", rows=3):
    p = tmp_path / name
    cx = sqlite3.connect(str(p))
    cx.execute("CREATE TABLE t(x INTEGER)")
    cx.executemany("INSERT INTO t VALUES(?)", [(i,) for i in range(rows)])
    cx.commit()
    cx.close()
    return str(p)


def _count(path):
    cx = sqlite3.connect("file:%s?mode=ro&immutable=1" % path.replace("\\", "/"), uri=True)
    try:
        return cx.execute("SELECT COUNT(*) FROM t").fetchone()[0]
    finally:
        cx.close()


def test_snapshot_verify_restore_roundtrip(tmp_path):
    src = _src(tmp_path)
    snap = str(tmp_path / "snap.db")
    br.snapshot(snap, src)
    assert br.verify(snap)
    restored = str(tmp_path / "restored.db")
    assert br.restore(snap, restored)
    assert _count(restored) == 3
    assert not pathlib.Path(snap + "-wal").exists()  # DELETE 模式，无附属


def test_restore_rejects_corrupt_snapshot(tmp_path):
    bad = tmp_path / "bad.db"
    bad.write_bytes(b"this is not a sqlite database")
    assert not br.restore(str(bad), str(tmp_path / "out.db"))


def test_corrupt_daily_rebuilt(tmp_path):
    src = _src(tmp_path)
    target = str(tmp_path / "ledger-20261207.db")
    pathlib.Path(target).write_bytes(b"corrupt residue")
    rc = br.ensure_daily(target, False, src)
    assert rc == 0 and br.verify(target) and _count(target) == 3


def test_weekly_from_bad_daily_is_independent(tmp_path):
    src = _src(tmp_path)
    daily = str(tmp_path / "daily.db")
    pathlib.Path(daily).write_bytes(b"bad daily")
    wk = str(tmp_path / "weekly.db")
    rc = br.ensure_weekly(wk, daily, False, src)
    assert rc == 0 and br.verify(wk) and _count(wk) == 3  # 不硬链接坏文件


def test_sweep_orphans_and_part(tmp_path):
    folder = tmp_path / "bk"
    folder.mkdir()
    (folder / "ledger-x.db-wal").write_bytes(b"orphan")
    (folder / "ledger-x.db-shm").write_bytes(b"orphan")
    (folder / "ledger-y.db.part").write_bytes(b"residue")
    (folder / "ledger-live.db").write_bytes(b"")
    (folder / "ledger-live.db-wal").write_bytes(b"has base")  # 有主库，不该清
    gone = br.sweep_orphans(str(folder), False)
    assert set(gone) == {"ledger-x.db-wal", "ledger-x.db-shm", "ledger-y.db.part"}
    assert (folder / "ledger-live.db-wal").exists()


def test_prune_keeps_recent(tmp_path):
    folder = tmp_path / "daily"
    folder.mkdir()
    for i in range(20):
        (folder / ("ledger-%03d.db" % i)).write_bytes(b"")
    br.prune(str(folder), 14, "daily", False)
    left = sorted(f.name for f in folder.iterdir())
    assert len(left) == 14
    assert left[0] == "ledger-006.db"  # 最旧 6 份被清


def test_rotate_idempotent_same_day(tmp_path, capsys):
    src = _src(tmp_path)
    bk = str(tmp_path / "backup")
    assert br.rotate(src, bk, today=MONDAY) == 0
    daily = list((pathlib.Path(bk) / "daily").glob("*.db"))
    weekly = list((pathlib.Path(bk) / "weekly").glob("*.db"))
    assert len(daily) == 1 and len(weekly) == 1
    capsys.readouterr()
    assert br.rotate(src, bk, today=MONDAY) == 0  # 同日再跑
    out = capsys.readouterr().out
    assert "今天的快照已存在且完好，跳过" in out      # daily 必须走跳过分支，而非重建
    assert len(list((pathlib.Path(bk) / "daily").glob("*.db"))) == 1


def test_rotate_missing_db(tmp_path):
    assert br.rotate(str(tmp_path / "nope.db"), str(tmp_path / "bk"), today=MONDAY) == 1


def test_rotate_dry_run_writes_nothing(tmp_path):
    src = _src(tmp_path)
    bk = tmp_path / "backup"
    assert br.rotate(src, str(bk), today=MONDAY, dry_run=True) == 0
    assert not bk.exists()  # 演练不建目录不写文件
