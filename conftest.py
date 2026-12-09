# -*- coding: utf-8 -*-
"""脱离 AstrBot 运行时跑测试时，补一层最小 astrbot 外壳。

test_owners.py 验的是 owners 兜底逻辑（纯标准库，不含 astrbot 依赖），
但 main.py 顶层要 import astrbot.api，缺这个包整个文件就被 importorskip
跳过了 —— 等于 2026-11-11 那次断链的防线在本地从来没真跑过。

只有真实 astrbot 装不出来时才注入假模块，插件跑在 AstrBot 里时零影响。
"""
import importlib.util
import os
import shutil
import sys
import tempfile
import types
from pathlib import Path

import pytest


class _Anything:
    """吃任意属性、任意调用；单参数单可调用对象时当成装饰器透传。"""

    def __init__(self, *a, **kw):
        pass

    def __getattr__(self, name):
        return _Anything()

    def __call__(self, *a, **kw):
        if len(a) == 1 and not kw and callable(a[0]):
            return a[0]
        return _Anything()


class _Filter(_Anything):
    def command(self, *a, **kw):
        return _Anything()

    def event_message_type(self, *a, **kw):
        return _Anything()

    def llm_tool(self, *a, **kw):
        return _Anything()


class _Star:
    """真 Star 的 __init__ 会吃 context；测试里得让它能被实例化。"""

    def __init__(self, *a, **kw):
        pass


class _Context:
    def __init__(self, *a, **kw):
        pass


def _install_stub():
    if importlib.util.find_spec("astrbot") is not None:
        return

    astrbot = types.ModuleType("astrbot")
    api = types.ModuleType("astrbot.api")
    api.logger = _Anything()

    event = types.ModuleType("astrbot.api.event")
    event.AstrMessageEvent = type("AstrMessageEvent", (), {})
    event.filter = _Filter()

    star = types.ModuleType("astrbot.api.star")
    star.Context = _Context
    star.Star = _Star
    star.register = _Anything()

    api.event = event
    api.star = star
    astrbot.api = api

    for name, mod in (
        ("astrbot", astrbot),
        ("astrbot.api", api),
        ("astrbot.api.event", event),
        ("astrbot.api.star", star),
    ):
        sys.modules[name] = mod


_install_stub()


@pytest.fixture(scope="session", autouse=True)
def _sandbox_session_env():
    """会话级测试环境归位：tempfile 目录钉仓内 .temp/tmp + 引擎开关回默认。

    治：沙盒禁写真实 TEMP（AppData\\Local\\Temp），tempfile.gettempdir() 探测失败
    回退 cwd＝仓根；旧 unittest 测试 setUp 调 mkdtemp() 而 tearDown 不删 → 每跑
    全量在仓根漏数百个 tmp*。这里显式指定仓内目录，所有 mkdtemp 落进 .temp/tmp，
    收尾一并 rmtree，仓根零残留（不动任何旧测试文件）。

    Windows 细节：① 用基于本文件的绝对路径，防测试中途 chdir 跑偏；
    ② 收尾 ignore_errors=True 吞掉偶发文件句柄锁，并还原 tempfile.tempdir 原值。

    引擎开关：线上 shell 可能 export JJ_MEMORY_USE_NEW_CORE=1，旧测试 mod fixture
    不覆盖它 → 继承后 plugin.ledger 变 NewCoreEngine 报错。会话开始 pop 回默认
    （旧 Ledger），结束按原值还原；test_engine_routing 仍用自己的 monkeypatch 逐条开关。
    """
    tmp_dir = Path(__file__).resolve().parent / ".temp" / "tmp"
    tmp_dir.mkdir(parents=True, exist_ok=True)
    orig_tempdir = tempfile.tempdir
    orig_engine = os.environ.pop("JJ_MEMORY_USE_NEW_CORE", None)
    tempfile.tempdir = str(tmp_dir)
    try:
        yield
    finally:
        tempfile.tempdir = orig_tempdir
        shutil.rmtree(tmp_dir, ignore_errors=True)
        if orig_engine is None:
            os.environ.pop("JJ_MEMORY_USE_NEW_CORE", None)
        else:
            os.environ["JJ_MEMORY_USE_NEW_CORE"] = orig_engine
