# -*- coding: utf-8 -*-
"""时间字段透传/保留 + 日期检索 + 摘要上限：items / migration / adapter。

每条断言真实落地，且做过回退实验（改坏被测逻辑必红，还原 sha256 逐字一致）。
数据边界：全部 tmp 库，绝不碰线上库与正式 .db；不动 schema；不触包导入兼容块。
"""
import sqlite3
import pytest
from datetime import datetime, timezone

import adapter
from adapter import NewCoreEngine
from memory_core import storage, items, migration, revision
from memory_core.testing import isolated_db

SA, SB = "sA", "sB"
N = datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc)


def _ts(y, m, d, h=0):
    return datetime(y, m, d, h, tzinfo=timezone.utc).timestamp()


@pytest.fixture
def cx(tmp_path):
    with isolated_db(tmp_path / "mc.db") as c:
        storage.init_schema(c)
        yield c


@pytest.fixture
def eng(cx, tmp_path):
    return NewCoreEngine(cx, db_path=str(tmp_path / "mc.db"))


_OLD = """
CREATE TABLE memory(id TEXT PRIMARY KEY, level TEXT, grade INTEGER, importance REAL,
  summary TEXT, tags TEXT, scope_key TEXT, start_time TEXT, end_time TEXT,
  created_seq INTEGER, last_access_seq INTEGER, access_count INTEGER,
  created_at TEXT, updated_at TEXT);
CREATE TABLE profile(id TEXT PRIMARY KEY, user_id TEXT, fact TEXT, category TEXT,
  weight INTEGER, updated_at TEXT);
CREATE TABLE core_rule(id TEXT PRIMARY KEY, content TEXT, priority INTEGER,
  created_at TEXT, kind TEXT, source TEXT, updated_at TEXT);
"""


def _old(tmp_path):
    p = tmp_path / "old.db"
    c = sqlite3.connect(str(p))
    c.row_factory = sqlite3.Row
    c.executescript(_OLD)
    return p, c


# == 1. items.create_item 保留 created_at ==================================

def test_create_item_preserves_created_at(cx):
    old = "2020-01-01T00:00:00+00:00"
    iid = items.create_item(cx, "experience", "旧经历", [], "", SA,
                            created_at=old, event_time=old)
    row = items.get_item(cx, iid, SA)
    assert row["created_at"] == old and row["updated_at"] == old   # items.py:18
    fresh = items.create_item(cx, "experience", "新经历", [], "", SA)
    assert items.get_item(cx, fresh, SA)["created_at"] != old      # 为空才取 now


# == 2. migration 原样保留旧时间 ===========================================

def test_migration_memory_preserves_time(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO memory VALUES('m1','day',1,0.5,'旧经历','','sA',"
                "'2026-11-01T19:00:00',NULL,1,0,0,'2026-11-02T08:00:00','2026-11-02T08:00:00')")
    old.execute("INSERT INTO memory VALUES('m2','day',1,0.5,'无起始','','sA',"
                "NULL,NULL,2,0,0,'2026-11-03T08:00:00','2026-11-03T08:00:00')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        migration.migrate(old, new)
        r1 = items.get_item(new, revision.lookup_new(new, "m1", "memory"), "sA")
        assert r1["created_at"] == "2026-11-02T08:00:00"           # migration.py created_at
        assert r1["event_time"] == "2026-11-01T19:00:00"           # start_time 优先
        r2 = items.get_item(new, revision.lookup_new(new, "m2", "memory"), "sA")
        assert r2["event_time"] == "2026-11-03T08:00:00"           # start_time 空退 created_at
    old.close()


def test_migration_profile_core_rule_preserve_created_at(tmp_path):
    p, old = _old(tmp_path)
    old.execute("INSERT INTO profile VALUES('p1','u1','怕冷','pref',1,'2026-10-01T00:00:00')")
    old.execute("INSERT INTO core_rule VALUES('c1','要诚实',0,'2026-09-01T00:00:00','self','self','x')")
    old.commit()
    with isolated_db(tmp_path / "new.db") as new:
        migration.migrate(old, new)
        pr = items.get_item(new, revision.lookup_new(new, "p1", "profile"), migration.BACKFILL_SCOPE)
        assert pr["created_at"] == "2026-10-01T00:00:00"           # profile 无 created_at → updated_at
        cr = items.get_item(new, revision.lookup_new(new, "c1", "core_rule"), migration.BACKFILL_SCOPE)
        assert cr["created_at"] == "2026-09-01T00:00:00"           # core_rule created_at 原样
    old.close()


# == 3. remember 真实写入 event_time =======================================

def test_remember_event_time_from_start_time(eng, cx):
    st = "2026-12-07T20:00:00+00:00"
    mid = eng.remember("空调维修手册", scope_key=SA, start_time=st)["memory_id"]
    row = items.get_item(cx, mid, SA)
    assert row["event_time"] == st                               # adapter.py remember
    assert row["created_at"] and row["created_at"] != st         # 新写入 created_at 取 now


def test_remember_event_time_fallback_created_at(eng, cx):
    mid = eng.remember("冰箱除霜技巧", scope_key=SA)["memory_id"]
    row = items.get_item(cx, mid, SA)
    assert row["event_time"] and row["event_time"] == row["created_at"]   # 空 start_time 退 created_at


# == 4. _parse_time_query 日期/时间识别 ====================================

def test_parse_time_ymd():
    assert adapter._parse_time_query("2024-03-05", now=N) == (_ts(2024, 3, 5), _ts(2024, 3, 5) + 86400, "")


def test_parse_time_md_and_cn():
    expect = (_ts(2026, 12, 7), _ts(2026, 12, 7) + 86400, "")
    assert adapter._parse_time_query("12-07", now=N) == expect
    assert adapter._parse_time_query("12月7日", now=N) == expect


def test_parse_time_relative_days():
    assert adapter._parse_time_query("今天", now=N)[0] == _ts(2026, 12, 8)
    assert adapter._parse_time_query("昨天", now=N)[0] == _ts(2026, 12, 7)
    assert adapter._parse_time_query("前天", now=N)[0] == _ts(2026, 12, 6)


def test_parse_time_evening_window():
    # 晚 = 当日 18:00 → 次日 00:00（绝不是 start+24h 跨到次日下午）
    assert adapter._parse_time_query("昨晚", now=N)[:2] == (_ts(2026, 12, 7, 18), _ts(2026, 12, 8))
    assert adapter._parse_time_query("今晚", now=N)[:2] == (_ts(2026, 12, 8, 18), _ts(2026, 12, 9))
    s, e, res = adapter._parse_time_query("2026-12-07 那晚", now=N)
    assert (s, e) == (_ts(2026, 12, 7, 18), _ts(2026, 12, 8)) and res == "那晚"


def test_parse_time_invalid_and_none():
    assert adapter._parse_time_query("2026-13-40", now=N) is None   # 非法日期
    assert adapter._parse_time_query("空调", now=N) is None         # 无时间表达
    assert adapter._parse_time_query("", now=N) is None             # 空串


# == 5. recall 日期检索 ====================================================

def test_recall_pure_date_time_desc(eng):
    a = eng.remember("上午事", scope_key=SA, start_time="2026-12-07T10:00:00+00:00")["memory_id"]
    b = eng.remember("晚上事", scope_key=SA, start_time="2026-12-07T20:00:00+00:00")["memory_id"]
    eng.remember("次日事", scope_key=SA, start_time="2026-12-08T10:00:00+00:00")
    hits = eng.recall("2026-12-07", scope_key=SA, touch=False)
    assert [h["id"] for h in hits] == [b, a]                       # 时间倒序，次日不在内
    assert all(h["match"] == "time" for h in hits)


def test_recall_date_plus_word_joint(eng):
    a = eng.remember("空调维修手册", scope_key=SA, start_time="2026-12-07T20:00:00+00:00")["memory_id"]
    eng.remember("冰箱除霜技巧", scope_key=SA, start_time="2026-12-07T10:00:00+00:00")
    hits = eng.recall("2026-12-07 空调", scope_key=SA, touch=False)
    assert [h["id"] for h in hits] == [a] and hits[0]["match"] == "time+word"   # 联合排序


def test_recall_date_noise_falls_back_time(eng):
    a = eng.remember("空调维修手册", scope_key=SA, start_time="2026-12-07T20:00:00+00:00")["memory_id"]
    hits = eng.recall("12-07 那晚有什么", scope_key=SA, touch=False)
    assert hits and hits[0]["id"] == a and hits[0]["match"] == "time"   # 虚词无词面命中→时间倒序，不空返


def test_recall_date_empty_range(eng):
    eng.remember("空调维修手册", scope_key=SA, start_time="2026-12-07T20:00:00+00:00")
    assert eng.recall("2026-12-01", scope_key=SA, touch=False) == []     # 那天真没有


def test_recall_summary_cap(eng):
    eng.remember("长" * 500, scope_key=SA, start_time="2026-12-07T20:00:00+00:00")
    eng.remember("短", scope_key=SA, start_time="2026-12-07T21:00:00+00:00")
    hits = eng.recall("2026-12-07", scope_key=SA, limit=10, touch=False)
    assert max(len(h["summary"]) for h in hits) == 200            # 长文本截到 200
    assert min(len(h["summary"]) for h in hits) == 1              # 短文本原样


def test_recall_time_importance_tiebreak(eng):
    a = eng.remember("低重要", scope_key=SA, importance=0.2,
                     start_time="2026-12-07T20:00:00+00:00")["memory_id"]
    b = eng.remember("高重要", scope_key=SA, importance=0.9,
                     start_time="2026-12-07T20:00:00+00:00")["memory_id"]
    hits = eng.recall("2026-12-07", scope_key=SA, touch=False)
    assert [h["id"] for h in hits] == [b, a]                      # 同时间按重要性倒序


def test_recall_time_scope_filter(eng):
    a = eng.remember("本会话", scope_key=SA, start_time="2026-12-07T20:00:00+00:00")["memory_id"]
    eng.remember("别的会话", scope_key=SB, start_time="2026-12-07T20:00:00+00:00")
    hits = eng.recall("2026-12-07", scope_key=SA, touch=False)
    assert [h["id"] for h in hits] == [a]                         # scope 贯穿时间检索
