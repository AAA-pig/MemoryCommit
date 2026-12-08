"""独立测试数据库工厂：禁止连接线上正式库。"""
import contextlib
import sqlite3


@contextlib.contextmanager
def isolated_db(path):
    """在给定路径新建一个全新空 SQLite 库并 yield 连接，退出时关闭。

    每次调用都是独立文件库，不触碰任何线上库或旧系统库。
    """
    cx = sqlite3.connect(str(path), isolation_level=None)
    cx.row_factory = sqlite3.Row
    cx.execute("PRAGMA foreign_keys = ON")
    try:
        yield cx
    finally:
        cx.close()
