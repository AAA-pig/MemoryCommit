import ast
import pathlib

import memory_core
from memory_core.testing import isolated_db


def test_isolated_db_is_fresh_and_empty(tmp_path):
    p = tmp_path / "mc_fresh.db"
    with isolated_db(p) as cx:
        assert cx.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        names = [r[0] for r in cx.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")]
        assert names == []  # 全新空库，不含旧系统任何表
    assert p.exists()


def test_memory_core_has_no_astrbot_import():
    root = pathlib.Path(memory_core.__file__).parent
    for py in root.rglob("*.py"):
        tree = ast.parse(py.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                assert not any(a.name.split(".")[0] == "astrbot" for a in node.names), py
            elif isinstance(node, ast.ImportFrom):
                assert (node.module or "").split(".")[0] != "astrbot", py
