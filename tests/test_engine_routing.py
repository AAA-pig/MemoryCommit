# -*- coding: utf-8 -*-
"""显式引擎路由验收（「新 Core 生产路由接线」）。

两条硬线各自咬住：
  - 开关关闭（默认）→ self.ledger 是旧 Ledger，6 工具/14 指令/2 钩子走 ledger.db，
    新 Core 认知表一条都不写（绝不双写）；
  - 开关开启 → self.ledger 是 NewCoreEngine，同一批入口真实读写检索 memory_core.db
    （mc_item / mc_raw_source / mc_mcommit / mc_meta），且根本不打开旧 ledger.db。

每条断言都直接查 mc_ 表或 ledger.db 落地行，不靠「看起来没报错」。每条都做过
回退实验（把被测路由逻辑改坏必须变红）。数据边界：JJ_MEMORY_DIR 落 tmp，不碰线上库。
"""
import asyncio
import os
import sqlite3
import sys

import pytest

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PLUGIN_DIR)
UMO = "123:FriendMessage:1"


def _make_mod(tmp_path, monkeypatch, on):
    monkeypatch.setenv("JJ_MEMORY_DIR", str(tmp_path))
    monkeypatch.setenv("JJ_MEMORY_OWNERS", UMO)
    monkeypatch.setenv("JJ_MEMORY_MAINTAIN_EVERY", "20")
    if on:
        monkeypatch.setenv("JJ_MEMORY_USE_NEW_CORE", "1")
    else:
        monkeypatch.delenv("JJ_MEMORY_USE_NEW_CORE", raising=False)
    sys.modules.pop("main", None)
    import main
    return main


@pytest.fixture()
def on_mod(tmp_path, monkeypatch):
    main = _make_mod(tmp_path, monkeypatch, True)
    yield main
    sys.modules.pop("main", None)


@pytest.fixture()
def off_mod(tmp_path, monkeypatch):
    main = _make_mod(tmp_path, monkeypatch, False)
    yield main
    sys.modules.pop("main", None)


@pytest.fixture()
def on_plugin(on_mod):
    return on_mod.MemoryCommitPlugin(None)


@pytest.fixture()
def off_plugin(off_mod):
    return off_mod.MemoryCommitPlugin(None)


class _Event:
    def __init__(self, text="", umo=UMO):
        self._text = text
        self.unified_msg_origin = umo
        self.sender_id = "2070859779"
        self.sender_name = "测试用户"

    def get_message_str(self):
        return self._text

    def plain_result(self, text):
        return text


class _Req:
    def __init__(self, prompt="", system_prompt=""):
        self.prompt = prompt
        self.system_prompt = system_prompt


class _Resp:
    def __init__(self, text):
        self.completion_text = text


def _run(agen):
    async def go():
        return [x async for x in agen]
    return asyncio.run(go())


def _cmd(plugin, name, text=""):
    return "\n".join(str(x) for x in _run(getattr(plugin, name)(_Event(text))))


def _call(fn, *a, **kw):
    return asyncio.run(fn(_Event(), *a, **kw))


def _mc(plugin, sql, args=()):
    return plugin.core.cx.execute(sql, args).fetchall()


def _write(plugin, content, tags="空调"):
    return _call(plugin.memory_write, content, tags=tags)


# -- 开关路由本身 ----------------------------------------------------------

def test_off_switch_routes_to_ledger(off_mod, off_plugin, tmp_path):
    assert off_plugin.use_new_core is False
    assert isinstance(off_plugin.ledger, off_mod.Ledger)
    assert not isinstance(off_plugin.ledger, off_mod.NewCoreEngine)
    assert (tmp_path / "ledger.db").exists()


def test_on_switch_routes_to_new_core(on_mod, on_plugin, tmp_path):
    assert on_plugin.use_new_core is True
    assert isinstance(on_plugin.ledger, on_mod.NewCoreEngine)
    assert not isinstance(on_plugin.ledger, on_mod.Ledger)
    # 门面与插件共用同一条 memory_core.db 连接
    assert on_plugin.ledger.cx is on_plugin._core_cx
    # 单向切换：开启时根本不打开旧 ledger.db（绝不双写）
    assert not (tmp_path / "ledger.db").exists()
    assert (tmp_path / "memory_core.db").exists()


# -- 6 工具真实读写检索 mc_ 表 --------------------------------------------

def test_on_write_lands_in_mc_item(on_plugin):
    out = _write(on_plugin, "空调喜欢开26度")
    assert "已写入" in out
    rows = _mc(on_plugin, "SELECT id, content, type FROM mc_item")
    assert len(rows) == 1 and rows[0]["content"] == "空调喜欢开26度"
    assert rows[0]["type"] == "experience"
    # 写入生成新 Core 提交链
    assert _mc(on_plugin, "SELECT COUNT(*) AS n FROM mc_mcommit")[0]["n"] == 1


def test_off_write_lands_in_ledger_not_mc(off_plugin, tmp_path):
    out = _write(off_plugin, "空调喜欢开26度")
    assert "已写入" in out
    # 旧引擎：认知落 ledger.db，新 Core 认知表一条都不写
    assert _mc(off_plugin, "SELECT COUNT(*) AS n FROM mc_item")[0]["n"] == 0
    cx = sqlite3.connect(str(tmp_path / "ledger.db"))
    try:
        assert cx.execute("SELECT COUNT(*) FROM memory").fetchone()[0] == 1
    finally:
        cx.close()


def test_on_search_reads_mc_item(on_plugin):
    _write(on_plugin, "空调喜欢开26度", tags="空调,温度")
    out = _call(on_plugin.memory_search, "空调", 5)
    assert "空调喜欢开26度" in out
    # 检索词为空入口拦下（与旧工具同口径）
    assert "检索词是空的" in _call(on_plugin.memory_search, "", 5)


def test_on_forget_deletes_item(on_plugin):
    _write(on_plugin, "空调喜欢开26度")
    iid = _mc(on_plugin, "SELECT id FROM mc_item")[0]["id"]
    out = _call(on_plugin.memory_forget, iid, "记错了")
    assert "已遗忘" in out
    assert _mc(on_plugin, "SELECT COUNT(*) AS n FROM mc_item")[0]["n"] == 0
    assert _mc(on_plugin, "SELECT COUNT(*) AS n FROM mc_mcommit")[0]["n"] == 2


def test_on_deny_marks_downgraded(on_plugin):
    _write(on_plugin, "空调喜欢开26度")
    iid = _mc(on_plugin, "SELECT id FROM mc_item")[0]["id"]
    out = _call(on_plugin.memory_deny, iid, "没这回事")
    assert "已标记" in out and "有争议" in out
    assert _mc(on_plugin, "SELECT verified FROM mc_item WHERE id=?", (iid,))[0]["verified"] == "downgraded"
    # 显式检索仍找得到，但标 disputed
    hits = on_plugin.ledger.recall("空调", limit=5)
    assert hits and hits[0]["disputed"] is True


def test_on_profile_creates_profile_item(on_plugin):
    out = _call(on_plugin.memory_profile, "用户怕冷", "preference", "private")
    assert "画像已更新" in out
    rows = _mc(on_plugin, "SELECT type, content, subject_id FROM mc_item WHERE type='profile'")
    assert len(rows) == 1 and rows[0]["content"] == "用户怕冷"
    assert rows[0]["subject_id"] == "master"


def test_on_persona_crud(on_plugin):
    add = _call(on_plugin.memory_persona, "add", "", "我是温柔的助手", 5)
    assert "已新增自我设定" in add
    rows = _mc(on_plugin, "SELECT id, content, tags FROM mc_item WHERE type='opinion'")
    assert len(rows) == 1 and "persona:self" in rows[0]["tags"]
    pid = rows[0]["id"]
    listed = _call(on_plugin.memory_persona, "list")
    assert "我是温柔的助手" in listed and "权重 5" in listed
    assert "已更新" in _call(on_plugin.memory_persona, "update", pid, "我是冷静的助手", None)
    assert _mc(on_plugin, "SELECT content FROM mc_item WHERE id=?", (pid,))[0]["content"] == "我是冷静的助手"
    assert "已删除" in _call(on_plugin.memory_persona, "remove", pid)
    assert _mc(on_plugin, "SELECT COUNT(*) AS n FROM mc_item WHERE type='opinion'")[0]["n"] == 0


# -- 2 钩子真实落链 + 注入 -------------------------------------------------

def test_on_inject_hook_reads_mc_and_appends_raw(on_plugin):
    _write(on_plugin, "空调喜欢开26度", tags="空调")
    req = _Req(prompt="空调", system_prompt="")
    ev = _Event("空调开几度", umo=UMO)
    asyncio.run(on_plugin.inject_memory(ev, req))
    # 用户原文真实落 mc_raw_source（source_type=user）
    raws = _mc(on_plugin, "SELECT source_type, content FROM mc_raw_source")
    assert any(r["source_type"] == "user" and r["content"] == "空调开几度" for r in raws)
    # 注入的系统提示来自 mc_item 检索（含账本边框与认知正文）
    assert "记忆账本" in req.system_prompt and "空调喜欢开26度" in req.system_prompt
    assert getattr(ev, "_mc_anchor_seq", 0) > 0


def test_on_record_reply_appends_assistant_raw(on_plugin):
    ev = _Event("空调开几度", umo=UMO)
    asyncio.run(on_plugin.record_reply(ev, _Resp("好的，空调26度")))
    raws = _mc(on_plugin, "SELECT source_type, content FROM mc_raw_source")
    assert any(r["source_type"] == "assistant" and r["content"] == "好的，空调26度" for r in raws)


# -- 核心指令真实读 mc_ 表 -------------------------------------------------

def test_on_commands_read_mc_tables(on_plugin, tmp_path):
    _write(on_plugin, "空调喜欢开26度", tags="空调")
    # /记忆唤起 走 mc_item 检索（dry_run，先于 inject，无冷却遮挡）
    act = _cmd(on_plugin, "cmd_activate", "/记忆唤起 空调")
    assert "空调喜欢开26度" in act
    asyncio.run(on_plugin.inject_memory(_Event("空调开几度"), _Req(prompt="空调")))
    asyncio.run(on_plugin.record_reply(_Event("空调开几度"), _Resp("好的")))
    # /记忆 概况来自 mc_item / mc_mcommit
    status = _cmd(on_plugin, "cmd_memory", "/记忆")
    assert "记忆账本" in status and "记忆 1 条" in status
    # /记忆链 来自 mc_mcommit
    hist = _cmd(on_plugin, "cmd_history", "/记忆链")
    assert "最近提交" in hist
    # /记忆原话 来自 mc_raw_source
    raw = _cmd(on_plugin, "cmd_raw", "/记忆原话 空调")
    assert "空调开几度" in raw
    # /记忆自检 完整性 + 原文链计数
    health = _cmd(on_plugin, "cmd_health", "/记忆自检")
    assert "自检" in health and "通过" in health
    # /坏感度 设与查走 mc_meta
    setout = _cmd(on_plugin, "cmd_attitude", "/坏感度 999 3 测试原因")
    assert "已把 999 坏感度设为 3" in setout
    assert on_plugin.ledger.get_attitude("999") == 3
    getout = _cmd(on_plugin, "cmd_attitude", "/坏感度 999")
    assert "坏感度 3" in getout and "测试原因" in getout


def test_on_backup_and_export_write_files(on_plugin, tmp_path):
    _write(on_plugin, "空调喜欢开26度")
    backup = _cmd(on_plugin, "cmd_backup", "/记忆备份 routing-test.jsonl")
    assert "备份好了" in backup
    assert (tmp_path / "backup" / "routing-test.jsonl").exists()
    _cmd(on_plugin, "cmd_export", "/记忆导出")
    assert (tmp_path / "记忆账本.md").exists()


# -- 门面正确性：seq 单调（删除不复用）+ scope 隔离 ------------------------

def test_seq_monotonic_after_delete(on_mod, tmp_path):
    from memory_core import storage
    cx = storage.connect(str(tmp_path / "eng.db"))
    storage.init_schema(cx)
    eng = on_mod.NewCoreEngine(cx, db_path=str(tmp_path / "eng.db"))
    s1 = eng.append_message("user", "第一条")["seq"]
    s2 = eng.append_message("assistant", "第二条")["seq"]
    assert s2 > s1
    # 删掉链尾原文（用户删除来源），再 append：seq 绝不复用已删的 rowid
    rid = _mc_row(cx, "SELECT id FROM mc_raw_source WHERE rowid=?", (s2,))
    from memory_core import lifecycle
    lifecycle.execute_user_delete(cx, rid, "")
    s3 = eng.append_message("user", "第三条")["seq"]
    assert s3 > s2
    assert eng.latest_message_seq() == s3
    cx.close()


def _mc_row(cx, sql, args=()):
    row = cx.execute(sql, args).fetchone()
    return row[0] if row else None


def test_recall_scope_isolation(on_mod, tmp_path):
    from memory_core import storage
    cx = storage.connect(str(tmp_path / "iso.db"))
    storage.init_schema(cx)
    eng = on_mod.NewCoreEngine(cx)
    eng.remember("空调喜欢开26度", scope_key="sA")
    eng.remember("空调喜欢开26度", scope_key="sB")
    a = eng.recall("空调", limit=10, scope_key="sA")
    assert a and all(h["scope_key"] in ("sA", "") for h in a)
    assert len(a) == 1                       # 不跨 scope 泄露 sB
    glob = eng.remember("空调全局设定", scope_key="")
    both = eng.recall("空调", limit=10, scope_key="sA")
    assert glob["memory_id"] in [h["id"] for h in both]   # 全局 scope='' 可见
    cx.close()


def test_package_import_astrbot_style():
    """AstrBot 以包路径 data.plugins.<name>.adapter 加载插件子模块时，adapter 必须走相对导入。

    真身进程 sys.path 不含插件目录，扁平 `from sink import ...` 会 ModuleNotFoundError。
    仅靠 spec_from_file_location 咬不住：本测试进程 sys.path 含 PLUGIN_DIR（见文件头），
    扁平 import 会巧合解析成功。故显式阻断裸顶层插件模块名 + 清掉其 sys.modules 缓存，
    真实复现包加载环境——把 adapter 改回扁平导入，本测试必须变红（已做回退实验）。
    """
    import importlib.util
    import types

    pkg_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    pkg_name = "_fake_pkg_astrbot_mc"

    # 插件目录下的顶层模块名 / 包名：真身包加载时这些裸名不在 sys.path 上，解析不到
    flat_names = set()
    for entry in os.listdir(pkg_root):
        full = os.path.join(pkg_root, entry)
        if entry.endswith(".py"):
            flat_names.add(entry[:-3])
        elif os.path.isdir(full) and os.path.isfile(os.path.join(full, "__init__.py")):
            flat_names.add(entry)

    class _BlockFlatImport:
        """模拟 AstrBot：插件目录不在 sys.path，裸顶层名一律解析失败（相对导入不受影响）。"""

        def find_spec(self, fullname, path=None, target=None):
            if "." not in fullname and fullname in flat_names:
                raise ModuleNotFoundError(
                    "blocked flat import %r (AstrBot package-load sim)" % fullname)
            return None

    # Python 先查 sys.modules 再问 finder；必须清掉已缓存的顶层插件模块，否则绕过阻断
    saved = {k: sys.modules.pop(k) for k in list(sys.modules)
             if k.split(".")[0] in flat_names}
    blocker = _BlockFlatImport()
    sys.meta_path.insert(0, blocker)
    pkg = types.ModuleType(pkg_name)
    pkg.__path__ = [pkg_root]
    sys.modules[pkg_name] = pkg
    try:
        spec = importlib.util.spec_from_file_location(
            f"{pkg_name}.adapter", os.path.join(pkg_root, "adapter.py"))
        mod = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = mod
        spec.loader.exec_module(mod)
        assert hasattr(mod, "NewCoreEngine")
    finally:
        sys.meta_path.remove(blocker)
        for k in list(sys.modules):
            if k == pkg_name or k.startswith(pkg_name + "."):
                sys.modules.pop(k, None)
        sys.modules.update(saved)
