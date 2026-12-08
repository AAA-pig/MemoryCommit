"""新 Core 存储层：mc_ 前缀独立 schema，不动旧 SCHEMA_VERSION/提交链。"""
import contextlib
import sqlite3
from datetime import datetime, timezone

from .config import Config

MC_SCHEMA_VERSION = 1  # 新 Core 独立 schema 版本（与旧 SCHEMA_VERSION=8 解耦）

SCHEMA = """
CREATE TABLE IF NOT EXISTS mc_meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS mc_raw_source(
  id TEXT PRIMARY KEY, content TEXT NOT NULL, source_type TEXT,
  subject_id TEXT, session_id TEXT, scope TEXT NOT NULL DEFAULT '',
  source_time TEXT, received_at TEXT, status TEXT NOT NULL DEFAULT 'active',
  scope_backfilled INTEGER NOT NULL DEFAULT 0, created_at TEXT);
CREATE TABLE IF NOT EXISTS mc_item(
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('fact','experience','lesson','opinion','profile')),
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  verified TEXT, subject_id TEXT, scope TEXT NOT NULL DEFAULT '',
  tags TEXT DEFAULT '', event_time TEXT,
  revision INTEGER NOT NULL DEFAULT 1, src_deleted INTEGER NOT NULL DEFAULT 0,
  scope_backfilled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS mc_item_source(
  item_id TEXT NOT NULL REFERENCES mc_item(id) ON DELETE CASCADE,
  raw_id TEXT NOT NULL REFERENCES mc_raw_source(id) ON DELETE CASCADE,
  PRIMARY KEY(item_id, raw_id));
CREATE TABLE IF NOT EXISTS mc_relation(
  id TEXT PRIMARY KEY,
  src_id TEXT NOT NULL REFERENCES mc_item(id) ON DELETE CASCADE,
  dst_id TEXT NOT NULL REFERENCES mc_item(id) ON DELETE CASCADE,
  kind TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS mc_revision(
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL REFERENCES mc_item(id) ON DELETE CASCADE,
  rev_no INTEGER, content TEXT, reason TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS mc_legacy_map(
  legacy_id TEXT, new_id TEXT, kind TEXT, PRIMARY KEY(legacy_id, kind));
CREATE TABLE IF NOT EXISTS mc_rejection(
  subject_id TEXT, op_kind TEXT, count INTEGER NOT NULL DEFAULT 0,
  escalated INTEGER NOT NULL DEFAULT 0, updated_at TEXT,
  PRIMARY KEY(subject_id, op_kind));
CREATE TABLE IF NOT EXISTS mc_proposal(
  id TEXT PRIMARY KEY, op_kind TEXT NOT NULL, payload_json TEXT NOT NULL,
  subject_id TEXT, scope TEXT NOT NULL DEFAULT '', summary TEXT, impact_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','executed','cancelled','rejected')),
  operator TEXT, reason TEXT, created_at TEXT, decided_at TEXT);
CREATE TABLE IF NOT EXISTS mc_mcommit(
  id TEXT PRIMARY KEY, parent TEXT, message TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS mc_commit_row(
  commit_id TEXT NOT NULL, seq INTEGER NOT NULL, tbl TEXT, op TEXT,
  row_key TEXT, before_json TEXT, after_json TEXT,
  PRIMARY KEY(commit_id, seq));
CREATE INDEX IF NOT EXISTS idx_item_scope ON mc_item(scope, type, status);
CREATE INDEX IF NOT EXISTS idx_raw_scope ON mc_raw_source(scope);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def connect(path, cfg: Config = None) -> sqlite3.Connection:
    cfg = cfg or Config()
    cx = sqlite3.connect(str(path), isolation_level=None)  # autocommit，事务由 tx 显式管
    cx.row_factory = sqlite3.Row
    cx.execute("PRAGMA foreign_keys = %s" % ("ON" if cfg.foreign_keys else "OFF"))
    cx.execute("PRAGMA synchronous = %s" % cfg.durability)
    return cx


def init_schema(cx) -> None:
    cx.executescript(SCHEMA)


@contextlib.contextmanager
def tx(cx):
    # 可重入：已在外层事务里就复用，不再 BEGIN/COMMIT。
    # 批量迁移用一个外层事务包住成千上万条服务调用，只在末尾同步一次磁盘。
    if cx.in_transaction:
        yield cx
        return
    cx.execute("BEGIN IMMEDIATE")
    try:
        yield cx
        cx.execute("COMMIT")
    except BaseException:
        cx.execute("ROLLBACK")
        raise


def next_id(cx, prefix: str) -> str:
    cx.execute(
        "INSERT INTO mc_meta(k, v) VALUES(?, '0') "
        "ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1", (prefix,))
    n = cx.execute("SELECT v FROM mc_meta WHERE k=?", (prefix,)).fetchone()[0]
    return "%s%s" % (prefix, n)
